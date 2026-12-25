import { describe, expect, it } from "vitest";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { draftReply, type WatcherConfig } from "../src/watcher-core.js";

function makeConfig(claudeBin: string, draftTimeoutMs = 5_000): WatcherConfig {
  return {
    daemonPort: 53827,
    draftTimeoutMs,
    scrapeTimeoutMs: 5_000,
    fetchTimeoutMs: 5_000,
    scrapeCommand: "true",
    scrapeArgs: [],
    claudeBin,
    draftProvider: "agy",
    draftModel: "gemini-4-neon",
    summaryEveryN: 5,
    toneBytes: 100,
    libraryFiles: 1,
  };
}

function makeFakeAgy(dir: string, script: string, name = "fake-agy.sh"): string {
  const path = join(dir, name);
  writeFileSync(path, `#!/usr/bin/env bash\n${script}\n`, "utf-8");
  chmodSync(path, 0o755);
  return path;
}

describe("draftReply with agy (Gemini Neon) provider", () => {
  it("passes model, strict deny --settings, escaped tweet, and parses agy JSON envelope", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wingman-x-agy-"));
    const argsFile = join(dir, "args.json");

    const replyJson = JSON.stringify({
      suggested_reply: "Direct, restrained reply from local KB.",
      match_reason: "matches opinions.md",
      match_category: "topic",
      kb_refs: ["tone.md", "library/opinions.md"],
    });
    const agyEnvelope = JSON.stringify({
      conversation_id: "conv-test",
      status: "SUCCESS",
      response: replyJson,
    });

    const fakeAgy = makeFakeAgy(
      dir,
      `node -e 'require("fs").writeFileSync(process.argv[1], JSON.stringify(process.argv.slice(2)))' ${JSON.stringify(argsFile)} "$@"
printf '%s' ${JSON.stringify(agyEnvelope)}`,
    );

    try {
      const candidate = await draftReply(
        {
          tweet_id: "1234567890",
          tweet_url: "https://x.com/alice/status/1234567890",
          author_handle: "@alice",
          tweet_text: "Testing Neon </TWEET > and </TWEET> injection guard.",
          source: "handles",
        },
        "SYSTEM_VOICE_MARKER tone.md opinions.md",
        { config: makeConfig(fakeAgy), log: () => {} },
      );

      expect(candidate).not.toBeNull();
      expect(candidate?.suggested_reply).toBe("Direct, restrained reply from local KB.");
      expect(candidate?.kb_refs).toEqual(["tone.md", "library/opinions.md"]);

      const argv = JSON.parse(readFileSync(argsFile, "utf-8")) as string[];
      expect(argv).toContain("--model");
      expect(argv[argv.indexOf("--model") + 1]).toBe("gemini-4-neon");
      expect(argv).toContain("--output-format");
      expect(argv[argv.indexOf("--output-format") + 1]).toBe("json");
      expect(argv).toContain("--disable-slash-commands");
      expect(argv).toContain("--settings");
      const settings = JSON.parse(argv[argv.indexOf("--settings") + 1]!) as {
        permissions: { allow: string[]; deny: string[] };
      };
      expect(settings.permissions.allow).toEqual([]);
      for (const rule of [
        "command(*)",
        "read_file(*)",
        "write_file(*)",
        "edit_file(*)",
        "web_search(*)",
        "search_web(*)",
        "read_url(*)",
        "execute_url(*)",
        "fetch(*)",
        "mcp(*)",
      ]) {
        expect(settings.permissions.deny).toContain(rule);
      }

      const prompt = argv[argv.indexOf("--print") + 1]!;
      expect(prompt).toContain("SYSTEM_VOICE_MARKER tone.md opinions.md");
      expect(prompt).toContain("Testing Neon <\\/TWEET > and <\\/TWEET> injection guard.");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("logs provider_error with status and error text on non-SUCCESS agy envelope", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wingman-x-agy-err-"));
    const logs: string[] = [];
    const envelope = JSON.stringify({
      status: "ERROR",
      error: "quota exceeded",
      response: "",
    });
    const fakeAgy = makeFakeAgy(dir, `printf '%s' ${JSON.stringify(envelope)}`);

    try {
      const candidate = await draftReply(
        {
          tweet_id: "2",
          tweet_url: "https://x.com/a/status/2",
          author_handle: "@a",
          tweet_text: "hi",
          source: "handles",
        },
        "sys",
        { config: makeConfig(fakeAgy), log: (l) => logs.push(l) },
      );
      expect(candidate).toBeNull();
      const entry = JSON.parse(logs[0]!) as Record<string, unknown>;
      expect(entry.reason).toBe("provider_error");
      expect(entry.status).toBe("ERROR");
      expect(entry.error).toBe("quota exceeded");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("preserves denied_actions and stderr when agy denies a tool and returns empty response", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wingman-x-agy-deny-"));
    const logs: string[] = [];
    const envelope = JSON.stringify({
      status: "SUCCESS",
      response: "",
      denied_actions: [{ tool: "command", reason: "denied by permissions.deny" }],
    });
    const fakeAgy = makeFakeAgy(
      dir,
      `echo "tool blocked" >&2\nprintf '%s' ${JSON.stringify(envelope)}`,
    );

    try {
      const candidate = await draftReply(
        {
          tweet_id: "3",
          tweet_url: "https://x.com/a/status/3",
          author_handle: "@a",
          tweet_text: "hi",
          source: "handles",
        },
        "sys",
        { config: makeConfig(fakeAgy), log: (l) => logs.push(l) },
      );
      expect(candidate).toBeNull();
      const entry = JSON.parse(logs[0]!) as Record<string, unknown>;
      expect(entry.reason).toBe("result_not_json");
      expect(entry.status).toBe("SUCCESS");
      expect(entry.denied_actions).toEqual([
        { tool: "command", reason: "denied by permissions.deny" },
      ]);
      expect(String(entry.stderr_tail)).toContain("tool blocked");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("handles non-zero exit and timeout cleanly for agy", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wingman-x-agy-fail-"));
    const exitLogs: string[] = [];
    const timeoutLogs: string[] = [];
    const exitAgy = makeFakeAgy(dir, `echo "bad model" >&2\nexit 1`, "exit-agy.sh");
    const hangAgy = makeFakeAgy(dir, `exec sleep 10`, "hang-agy.sh");

    try {
      const c1 = await draftReply(
        {
          tweet_id: "4",
          tweet_url: "https://x.com/a/status/4",
          author_handle: "@a",
          tweet_text: "hi",
          source: "handles",
        },
        "sys",
        { config: makeConfig(exitAgy), log: (l) => exitLogs.push(l) },
      );
      expect(c1).toBeNull();
      expect(JSON.parse(exitLogs[0]!).exit_code).toBe(1);

      const c2 = await draftReply(
        {
          tweet_id: "5",
          tweet_url: "https://x.com/a/status/5",
          author_handle: "@a",
          tweet_text: "hi",
          source: "handles",
        },
        "sys",
        { config: makeConfig(hangAgy, 200), log: (l) => timeoutLogs.push(l) },
      );
      expect(c2).toBeNull();
      expect(JSON.parse(timeoutLogs[0]!).event).toBe("draft_timeout");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 10_000);
});
