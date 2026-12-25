import { describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { scanInExistingXTab } from "../src/x-tab.js";

const REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const TSX_BIN = join(REPO_ROOT, "node_modules/.bin/tsx");
const X_TAB_MOD = join(REPO_ROOT, "packages/agent-kit/src/x-tab.ts");

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function writeExec(path: string, content: string): void {
  writeFileSync(path, content, "utf-8");
  chmodSync(path, 0o755);
}

describe("x-tab lock and signal handling", () => {
  it("releases lock when SIGTERM arrives twice under tsx (P1-1)", async () => {
    const dir = makeTempDir("wingman-x-tab-sig-");
    const lockFile = join(dir, "lock.holder");
    const startedFile = join(dir, "harness.started");
    const envFile = join(dir, "harness.env");
    const lockBin = join(dir, "fake-lock.sh");
    const harnessBin = join(dir, "fake-harness.sh");
    const runner = join(dir, "run.ts");

    writeExec(
      lockBin,
      `#!/usr/bin/env bash
set -euo pipefail
cmd="$1"; job="$2"
if [[ "$cmd" == "acquire" ]]; then
  echo "$job" > "${lockFile}"
  exit 0
elif [[ "$cmd" == "release" ]]; then
  rm -f "${lockFile}"
  exit 0
fi
exit 1
`,
    );
    writeExec(
      harnessBin,
      `#!/usr/bin/env bash
env | grep -E '^(BU_NAME|BH_REQUIRE_EXISTING_DAEMON|BH_OWNER|BH_TELEMETRY|BH_UPDATE_CHECK)=' > "${envFile}" || true
touch "${startedFile}"
trap 'sleep 0.1; exit 143' TERM
sleep 10
`,
    );
    writeFileSync(
      runner,
      `import { scanInExistingXTab } from ${JSON.stringify(X_TAB_MOD)};
scanInExistingXTab(
  {
    pages: [{ url: "https://x.com/alice", args: {} }],
    ready: "true",
    extract: () => [],
    pageMs: 1000,
  },
  {
    lockBin: ${JSON.stringify(lockBin)},
    harnessBin: ${JSON.stringify(harnessBin)},
    sessionId: "test-session",
  },
).then(
  () => process.exit(0),
  (err) => { process.stderr.write(String(err) + "\\n"); process.exit(1); },
);
`,
    );

    try {
      const child = spawn(TSX_BIN, [runner], { stdio: ["ignore", "pipe", "pipe"] });
      const deadline = Date.now() + 5_000;
      while (!existsSync(startedFile) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(existsSync(startedFile)).toBe(true);
      expect(existsSync(lockFile)).toBe(true);

      // Simulate tsx delivering SIGTERM twice.
      child.kill("SIGTERM");
      await new Promise((r) => setTimeout(r, 20));
      child.kill("SIGTERM");

      const exitCode = await new Promise<number | null>((resolve) => {
        child.once("close", (code) => resolve(code));
      });
      expect(exitCode).not.toBe(0);
      expect(existsSync(lockFile)).toBe(false);

      const envText = readFileSync(envFile, "utf-8");
      expect(envText).toContain("BU_NAME=default");
      expect(envText).toContain("BH_REQUIRE_EXISTING_DAEMON=1");
      expect(envText).toMatch(/^BH_OWNER=wingman-x-\d+@test-session$/m);
      expect(envText).toContain("BH_TELEMETRY=0");
      expect(envText).toContain("BH_UPDATE_CHECK=0");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);

  it("kills pending lock acquire on SIGTERM so no orphan grabs the lock later (P1-2)", async () => {
    const dir = makeTempDir("wingman-x-tab-acq-");
    const otherHeld = join(dir, "other.held");
    const lockHolder = join(dir, "lock.holder");
    const acquireStarted = join(dir, "acquire.started");
    const lockBin = join(dir, "fake-lock.sh");
    const harnessBin = join(dir, "fake-harness.sh");
    const runner = join(dir, "run.ts");

    writeFileSync(otherHeld, "other-job", "utf-8");
    writeExec(
      lockBin,
      `#!/usr/bin/env bash
set -euo pipefail
cmd="$1"; job="$2"
if [[ "$cmd" == "acquire" ]]; then
  touch "${acquireStarted}"
  while [[ -f "${otherHeld}" ]]; do
    sleep 0.05
  done
  echo "$job" > "${lockHolder}"
  exit 0
elif [[ "$cmd" == "release" ]]; then
  if [[ -f "${lockHolder}" && "$(cat "${lockHolder}")" == "$job" ]]; then
    rm -f "${lockHolder}"
  fi
  exit 0
fi
exit 1
`,
    );
    writeExec(harnessBin, "#!/usr/bin/env bash\necho should-not-run >&2\nexit 1\n");
    writeFileSync(
      runner,
      `import { scanInExistingXTab } from ${JSON.stringify(X_TAB_MOD)};
scanInExistingXTab(
  {
    pages: [{ url: "https://x.com/alice", args: {} }],
    ready: "true",
    extract: () => [],
    pageMs: 1000,
  },
  {
    lockBin: ${JSON.stringify(lockBin)},
    harnessBin: ${JSON.stringify(harnessBin)},
    sessionId: "test-session",
  },
).then(
  () => process.exit(0),
  (err) => { process.stderr.write(String(err) + "\\n"); process.exit(1); },
);
`,
    );

    try {
      const child = spawn(TSX_BIN, [runner], { stdio: ["ignore", "pipe", "pipe"] });
      const deadline = Date.now() + 5_000;
      while (!existsSync(acquireStarted) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(existsSync(acquireStarted)).toBe(true);

      child.kill("SIGTERM");
      const exitCode = await new Promise<number | null>((resolve) => {
        child.once("close", (code) => resolve(code));
      });
      expect(exitCode).not.toBe(0);

      // Now the other job releases; no orphan acquire should grab the lock.
      rmSync(otherHeld, { force: true });
      await new Promise((r) => setTimeout(r, 200));
      expect(existsSync(lockHolder)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);

  it("times out a hung harness process and releases the lock (P2-5)", async () => {
    const dir = makeTempDir("wingman-x-tab-to-");
    const lockHolder = join(dir, "lock.holder");
    const lockBin = join(dir, "fake-lock.sh");
    const harnessBin = join(dir, "fake-harness.sh");

    writeExec(
      lockBin,
      `#!/usr/bin/env bash
cmd="$1"; job="$2"
if [[ "$cmd" == "acquire" ]]; then echo "$job" > "${lockHolder}"; exit 0; fi
if [[ "$cmd" == "release" ]]; then rm -f "${lockHolder}"; exit 0; fi
exit 1
`,
    );
    writeExec(
      harnessBin,
      `#!/usr/bin/env bash
trap '' TERM
exec sleep 10
`,
    );

    try {
      await expect(
        scanInExistingXTab(
          {
            pages: [{ url: "https://x.com/alice", args: {} }],
            ready: "true",
            extract: () => [],
            pageMs: 100,
            budgetMs: -59_800, // timeoutMs = budgetMs + 60_000 = 200ms
          },
          {
            lockBin,
            harnessBin,
            killGraceMs: 150,
            sessionId: "test-session",
          },
        ),
      ).rejects.toThrow(/BROWSER_HARNESS_TIMEOUT/);
      expect(existsSync(lockHolder)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 10_000);

  it("does not release a sibling scrape's lock when acquire fails (P1-A)", async () => {
    const dir = makeTempDir("wingman-x-tab-sib-");
    const lockHolder = join(dir, "lock.holder");
    const lockBin = join(dir, "fake-lock.sh");
    const harnessBin = join(dir, "fake-harness.sh");

    // Seed an active lock owned by a sibling process in the same session.
    writeFileSync(lockHolder, "wingman-x-99999", "utf-8");
    writeExec(
      lockBin,
      `#!/usr/bin/env bash
set -euo pipefail
cmd="$1"; job="$2"
if [[ "$cmd" == "acquire" ]]; then
  if [[ -f "${lockHolder}" ]]; then
    echo "busy" >&2
    exit 1
  fi
  echo "$job" > "${lockHolder}"
  exit 0
elif [[ "$cmd" == "release" ]]; then
  if [[ -f "${lockHolder}" && "$(cat "${lockHolder}")" == "$job" ]]; then
    rm -f "${lockHolder}"
  fi
  exit 0
fi
exit 1
`,
    );
    writeExec(harnessBin, "#!/usr/bin/env bash\necho should-not-run >&2\nexit 1\n");

    try {
      await expect(
        scanInExistingXTab(
          {
            pages: [{ url: "https://x.com/alice", args: {} }],
            ready: "true",
            extract: () => [],
            pageMs: 100,
          },
          {
            lockBin,
            harnessBin,
            sessionId: "test-session",
          },
        ),
      ).rejects.toThrow(/CHROME_LOCK/);
      // Sibling lock must still be held after scrape 2 fails acquire.
      expect(readFileSync(lockHolder, "utf-8").trim()).toBe("wingman-x-99999");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 10_000);
});
