import { describe, expect, it } from "vitest";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { draftReply, type WatcherConfig } from "../src/watcher-core.js";

describe("draftReply with agy (Gemini Neon) provider", () => {
  it("passes model and combined KB prompt via --print and parses agy JSON envelope", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wingman-x-agy-"));
    const fakeAgy = join(dir, "fake-agy.sh");
    const argsFile = join(dir, "args.txt");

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

    writeFileSync(
      fakeAgy,
      `#!/usr/bin/env bash
printf '%s\\n' "$@" > ${JSON.stringify(argsFile)}
printf '%s' ${JSON.stringify(agyEnvelope)}
`,
      "utf-8",
    );
    chmodSync(fakeAgy, 0o755);

    const config: WatcherConfig = {
      daemonPort: 53827,
      draftTimeoutMs: 5_000,
      scrapeTimeoutMs: 5_000,
      fetchTimeoutMs: 5_000,
      scrapeCommand: "true",
      scrapeArgs: [],
      claudeBin: fakeAgy,
      draftProvider: "agy",
      draftModel: "gemini-4-neon",
      summaryEveryN: 5,
      toneBytes: 100,
      libraryFiles: 1,
    };

    try {
      const candidate = await draftReply(
        {
          tweet_id: "1234567890",
          tweet_url: "https://x.com/alice/status/1234567890",
          author_handle: "@alice",
          tweet_text: "Testing Neon drafting with local KB.",
          source: "handles",
        },
        "SYSTEM_VOICE_MARKER tone.md opinions.md",
        {
          config,
          log: () => {},
        },
      );

      expect(candidate).not.toBeNull();
      expect(candidate?.suggested_reply).toBe("Direct, restrained reply from local KB.");
      expect(candidate?.kb_refs).toEqual(["tone.md", "library/opinions.md"]);

      const captured = readFileSync(argsFile, "utf-8");
      expect(captured).toContain("--model\ngemini-4-neon");
      expect(captured).toContain("--output-format\njson");
      expect(captured).toContain("--disable-slash-commands");
      expect(captured).toContain("SYSTEM_VOICE_MARKER tone.md opinions.md");
      expect(captured).toContain("Testing Neon drafting with local KB.");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
