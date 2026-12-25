/**
 * Read X pages in a tab the user already has open, through browser-harness.
 *
 * Never launches Chrome, opens a window or tab, or starts the harness daemon:
 * when one of those is missing this throws, and a person fixes it. The Chrome
 * lock is held for the whole scan. `browser-guard` is not used because it only
 * accepts tabs it opened itself and closes a tab when a check fails;
 * scripts/x_tab.py does the ownership and URL checks instead.
 */
import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const LOCK_JOB = "wingman-x";
const LOCK_WAIT_MINUTES = "3";
const RESULT_PREFIX = "WINGMAN-X-TAB ";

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

/** One entry per visited page; null where the page never became ready. */
export async function scanInExistingXTab<A, T>(
  scan: XTabScan<A, T>,
): Promise<(T | null)[]> {
  const session =
    process.env.ORCA_AGENT_SESSION_ID?.replace(/^orca_session_id:/, "") ||
    process.env.ORCA_TERMINAL_HANDLE;
  if (!session) {
    throw new Error(
      "NO_ORCA_SESSION: run this from an Orca terminal; the Chrome lock needs its identity.",
    );
  }
  const lockBin = join(
    process.env.ORCA_AUTOMATIONS_DIR ??
      join(homedir(), "dev/stone16/orca-automations"),
    "bin/zdaily-lock",
  );
  const lock = (...args: string[]) =>
    spawnSync(lockBin, args, { encoding: "utf-8" });

  const acquired = lock("acquire", LOCK_JOB, LOCK_WAIT_MINUTES);
  if (acquired.status !== 0) {
    throw new Error(
      `CHROME_LOCK: ${acquired.error?.message ?? (acquired.stderr || acquired.stdout).trim()}`,
    );
  }
  try {
    return await runHarness<T>(`${LOCK_JOB}@${session}`, {
      urls: scan.pages.map((p) => p.url),
      args: scan.pages.map((p) => p.args),
      ready: scan.ready,
      fn: scan.extract.toString(),
      pageMs: scan.pageMs,
      pauseMs: scan.pauseMs ?? 0,
      budgetMs: scan.budgetMs ?? 300_000,
    });
  } finally {
    lock("release", LOCK_JOB);
  }
}

function runHarness<T>(owner: string, job: object): Promise<(T | null)[]> {
  return new Promise((resolve, reject) => {
    const child = spawn("browser-harness", [], {
      env: {
        ...process.env,
        BU_NAME: "default",
        BH_REQUIRE_EXISTING_DAEMON: "1",
        BH_OWNER: owner,
        WINGMAN_X_TAB_JOB: JSON.stringify(job),
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    // On a stop request let the script put the tab back before we exit.
    const stop = (): void => void child.kill("SIGTERM");
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);

    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (b: Buffer) => (stdout += String(b)));
    child.stderr.on("data", (b: Buffer) => {
      stderr += String(b);
      process.stderr.write(b);
    });
    child.stdin.on("error", () => {}); // reported by "close"
    child.on("error", (err) =>
      reject(new Error(`BROWSER_HARNESS: ${err.message}`)),
    );
    child.on("close", (code) => {
      process.off("SIGTERM", stop);
      process.off("SIGINT", stop);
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
