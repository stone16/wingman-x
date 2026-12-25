/**
 * Read X pages in a tab the user already has open, through browser-harness.
 *
 * Never launches Chrome, opens a window or tab, or starts the harness daemon:
 * when one of those is missing this throws, and a person fixes it. The Chrome
 * lock is held for the whole scan.
 *
 * `browser-guard` bypass (documented exception — pending rule-owner approval
 * or an "adopt existing tab" mode in browser-guard): `browser-guard check`
 * only accepts tabs it opened itself and closes a tab when a check fails. To
 * reuse a person's existing X tab safely without ever closing it, scripts/x_tab.py
 * checks ownership, URL allowlist, background state, and unsent drafts at
 * selection; re-checks unchanged URL, background state, and unsent drafts before
 * each navigation; and re-checks unchanged/pending URL and unsent drafts before
 * returning the tab to its original page.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// Per-process job name so a sibling scrape in the same Orca session that fails
// to acquire never releases another live scrape's lock.
const LOCK_JOB = `wingman-x-${process.pid}`;
const LOCK_WAIT_MINUTES = "3";
const RESULT_PREFIX = "WINGMAN-X-TAB ";
const HARNESS_TIMEOUT_MARGIN_MS = 60_000;
const MAX_HARNESS_RUNTIME_MS = 29 * 60_000; // stay under zdaily-lock 30m lease
const DEFAULT_KILL_GRACE_MS = 10_000;

export interface XTabScan<A, T> {
  pages: { url: string; args: A }[];
  /** JS expression that is true once the page can be read. */
  ready: string;
  /** Runs in the page, so it must be self-contained. */
  extract: (args: A) => T | Promise<T>;
  pageMs: number;
  pauseMs?: number;
  /** Stop visiting further pages after this long; default 5 minutes. */
  budgetMs?: number;
}

export interface XTabOptions {
  /** Override lock binary path (mainly for tests). */
  lockBin?: string;
  /** Override browser-harness binary path (mainly for tests). */
  harnessBin?: string;
  /** Override lock job name (mainly for tests). */
  lockJob?: string;
  /** Override lock wait minutes (mainly for tests). */
  lockWaitMinutes?: string;
  /** Grace period between SIGTERM and SIGKILL on harness timeout. */
  killGraceMs?: number;
  /** Override session identity (mainly for tests). */
  sessionId?: string;
  /** Additional env vars for lock/harness children (mainly for tests). */
  env?: NodeJS.ProcessEnv;
}

/** One entry per visited page; null where the page never became ready. */
export async function scanInExistingXTab<A, T>(
  scan: XTabScan<A, T>,
  options: XTabOptions = {},
): Promise<(T | null)[]> {
  const session =
    options.sessionId ??
    (process.env.ORCA_AGENT_SESSION_ID?.replace(/^orca_session_id:/, "") ||
      process.env.ORCA_TERMINAL_HANDLE);
  if (!session) {
    throw new Error(
      "NO_ORCA_SESSION: run this from an Orca terminal; the Chrome lock needs its identity.",
    );
  }
  const lockBin =
    options.lockBin ??
    join(
      process.env.ORCA_AUTOMATIONS_DIR ??
        join(homedir(), "dev/stone16/orca-automations"),
      "bin/zdaily-lock",
    );
  const lockJob = options.lockJob ?? LOCK_JOB;
  const lockWaitMinutes = options.lockWaitMinutes ?? LOCK_WAIT_MINUTES;
  const harnessBin = options.harnessBin ?? "browser-harness";
  const killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    ...options.env,
  };
  const budgetMs = scan.budgetMs ?? 300_000;

  let stopped = false;
  let activeChild: ChildProcess | null = null;
  let releaseAttempted = false;

  const stop = (): void => {
    if (stopped) {
      // tsx delivers SIGTERM twice; ignore repeats so finally still runs.
      return;
    }
    stopped = true;
    try {
      activeChild?.kill("SIGTERM");
    } catch {
      // already dead
    }
  };

  // Install with `on` (not `once`) before acquiring the lock so repeated
  // signals under tsx cannot hit Node's default termination before cleanup.
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);

  let acquireStarted = false;
  try {
    acquireStarted = true;
    const acquireResult = await runAcquire(
      lockBin,
      lockJob,
      lockWaitMinutes,
      childEnv,
      (child) => {
        activeChild = child;
        if (stopped) {
          try {
            child.kill("SIGTERM");
          } catch {
            // already dead
          }
        }
      },
    );
    activeChild = null;
    if (stopped) {
      throw new Error("SCAN_ABORTED: interrupted while acquiring Chrome lock");
    }
    if (acquireResult.code !== 0) {
      throw new Error(`CHROME_LOCK: ${acquireResult.detail}`);
    }

    return await runHarness<T>(
      harnessBin,
      `${lockJob}@${session}`,
      {
        urls: scan.pages.map((p) => p.url),
        args: scan.pages.map((p) => p.args),
        ready: scan.ready,
        fn: scan.extract.toString(),
        pageMs: scan.pageMs,
        pauseMs: scan.pauseMs ?? 0,
        budgetMs,
      },
      childEnv,
      Math.min(budgetMs + HARNESS_TIMEOUT_MARGIN_MS, MAX_HARNESS_RUNTIME_MS),
      killGraceMs,
      (child) => {
        activeChild = child;
        if (stopped) {
          try {
            child.kill("SIGTERM");
          } catch {
            // already dead
          }
        }
      },
    );
  } finally {
    activeChild = null;
    if (acquireStarted && !releaseAttempted) {
      releaseAttempted = true;
      const rel = spawnSync(lockBin, ["release", lockJob], {
        encoding: "utf-8",
        env: childEnv,
      });
      if (rel.status !== 0) {
        const msg =
          rel.error?.message ?? (rel.stderr || rel.stdout || "").trim();
        process.stderr.write(
          `[x-tab] zdaily-lock release exited ${rel.status ?? "null"}${msg ? `: ${msg}` : ""}\n`,
        );
      }
    }
    process.off("SIGTERM", stop);
    process.off("SIGINT", stop);
  }
}

function runAcquire(
  lockBin: string,
  lockJob: string,
  lockWaitMinutes: string,
  env: NodeJS.ProcessEnv,
  onSpawn: (child: ChildProcess) => void,
): Promise<{ code: number | null; detail: string }> {
  return new Promise((resolve) => {
    const child = spawn(lockBin, ["acquire", lockJob, lockWaitMinutes], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    onSpawn(child);
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (b: Buffer) => (stdout += String(b)));
    child.stderr?.on("data", (b: Buffer) => (stderr += String(b)));
    child.on("error", (err) => {
      resolve({ code: -1, detail: err.message });
    });
    child.on("close", (code) => {
      resolve({
        code,
        detail: (stderr || stdout).trim(),
      });
    });
  });
}

function runHarness<T>(
  harnessBin: string,
  owner: string,
  job: object,
  baseEnv: NodeJS.ProcessEnv,
  timeoutMs: number,
  killGraceMs: number,
  onSpawn: (child: ChildProcess) => void,
): Promise<(T | null)[]> {
  return new Promise((resolve, reject) => {
    const child = spawn(harnessBin, [], {
      env: {
        ...baseEnv,
        BU_NAME: "default",
        BH_REQUIRE_EXISTING_DAEMON: "1",
        BH_OWNER: owner,
        BH_TELEMETRY: "0",
        BH_UPDATE_CHECK: "0",
        WINGMAN_X_TAB_JOB: JSON.stringify(job),
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    onSpawn(child);

    let timedOut = false;
    let killTimer: NodeJS.Timeout | null = null;
    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGTERM");
      } catch {
        // already dead
      }
      killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // already dead
        }
      }, killGraceMs);
      killTimer.unref?.();
    }, timeoutMs);
    timeoutTimer.unref?.();

    const clearTimers = (): void => {
      clearTimeout(timeoutTimer);
      if (killTimer !== null) clearTimeout(killTimer);
    };

    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (b: Buffer) => (stdout += String(b)));
    child.stderr.on("data", (b: Buffer) => {
      stderr += String(b);
      process.stderr.write(b);
    });
    child.stdin.on("error", () => {}); // reported by "close"
    child.on("error", (err) => {
      clearTimers();
      reject(new Error(`BROWSER_HARNESS: ${err.message}`));
    });
    child.on("close", (code) => {
      clearTimers();
      if (timedOut) {
        reject(
          new Error(
            `BROWSER_HARNESS_TIMEOUT: exceeded ${timeoutMs}ms (exit ${code}). ${stderr.trim().slice(-300)}`,
          ),
        );
        return;
      }
      const line = stdout.split("\n").find((l) => l.startsWith(RESULT_PREFIX));
      if (line === undefined) {
        reject(
          new Error(
            `BROWSER_HARNESS: no result (exit ${code}). If its daemon is down, ask Sto to start it. ${stderr.trim().slice(-300)}`,
          ),
        );
        return;
      }
      const outcome = JSON.parse(line.slice(RESULT_PREFIX.length)) as {
        results?: (T | null)[];
        error?: string;
      };
      if (outcome.results === undefined) reject(new Error(outcome.error));
      else resolve(outcome.results);
    });
    child.stdin.end(
      readFileSync(
        fileURLToPath(new URL("../scripts/x_tab.py", import.meta.url)),
      ),
    );
  });
}
