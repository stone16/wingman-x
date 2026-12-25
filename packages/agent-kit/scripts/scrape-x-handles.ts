#!/usr/bin/env tsx
/**
 * scrape-x-handles.ts — load every-run handles from the WingmanX KB,
 * visit their profile pages in an X tab the user already has open (see
 * src/x-tab.ts; it never opens a browser or tab), extract latest N tweets
 * (excluding pinned/reposts/replies on a best-effort basis), and
 * emit a single JSON array of RawTweet tuples to stdout.
 *
 * Dynamic rotation: always scrapes all Tier 1 (core) handles, then
 * randomly samples ROTATION_SAMPLE handles from the evaluated pool
 * (handle-evaluation.json, top scorers). This prevents filter-bubble
 * effects by introducing fresh sources every run.
 *
 * Env:
 *   EVALUATION_FILE    — default ~/.twitter-helper/handle-evaluation.json
 *   PER_HANDLE         — how many tweets per handle, default 3
 *   PER_HANDLE_MS      — per-handle time budget, default 8000
 *   MAX_HANDLES        — hard cap on total handles per run, default 35
 *   ROTATION_SAMPLE    — how many from evaluated pool to sample, default 15
 *   ROTATION_POOL_SIZE — top N from evaluation to sample from, default 100
 *   MIN_EVAL_SCORE     — minimum evaluation score to be eligible, default 30
 */
import "../../../scripts/load-env.mjs";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { createKBLoader } from "../src/kb-loader.js";
import {
  extractProfileTweets,
  type RawTweet,
} from "../src/extract-profile-tweets.js";
import { selectScrapeHandles } from "../src/scrape-handles.js";
import { scanInExistingXTab } from "../src/x-tab.js";

const EVALUATION_FILE =
  process.env.EVALUATION_FILE ??
  resolve(homedir(), ".twitter-helper/handle-evaluation.json");
const PER_HANDLE = Number(process.env.PER_HANDLE ?? "3");
const PER_HANDLE_MS = Number(process.env.PER_HANDLE_MS ?? "8000");
const MAX_HANDLES = Number(process.env.MAX_HANDLES ?? "35");
const ROTATION_SAMPLE = Number(process.env.ROTATION_SAMPLE ?? "15");
const ROTATION_POOL_SIZE = Number(process.env.ROTATION_POOL_SIZE ?? "100");
const MIN_EVAL_SCORE = Number(process.env.MIN_EVAL_SCORE ?? "30");

function log(s: string) {
  process.stderr.write(`[handles] ${s}\n`);
}

interface EvaluationResult {
  handle: string;
  total: number;
}

interface EvaluationFile {
  results: EvaluationResult[];
}

function loadRotationPool(): string[] {
  if (!existsSync(EVALUATION_FILE)) {
    log("no evaluation file found — rotation pool empty");
    return [];
  }
  try {
    const data = JSON.parse(
      readFileSync(EVALUATION_FILE, "utf-8"),
    ) as EvaluationFile;
    return data.results
      .filter((r) => r.total >= MIN_EVAL_SCORE)
      .slice(0, ROTATION_POOL_SIZE)
      .map((r) => (r.handle.startsWith("@") ? r.handle.slice(1) : r.handle));
  } catch {
    log("failed to parse evaluation file — rotation pool empty");
    return [];
  }
}

function sampleWithoutReplacement(arr: string[], n: number): string[] {
  const copy = [...arr];
  const result: string[] = [];
  for (let i = 0; i < Math.min(n, copy.length); i++) {
    const idx = Math.floor(Math.random() * copy.length);
    const [picked] = copy.splice(idx, 1);
    if (picked !== undefined) result.push(picked);
  }
  return result;
}

async function loadHandles(): Promise<string[]> {
  const loader = createKBLoader({
    log: (event) => log(JSON.stringify(event)),
  });
  const everyRun = selectScrapeHandles(await loader.getHandles());
  const everyRunSet = new Set(everyRun.map((h) => h.toLowerCase()));

  const rotationPool = loadRotationPool().filter(
    (h) => !everyRunSet.has(h.toLowerCase()),
  );

  const sampled = sampleWithoutReplacement(rotationPool, ROTATION_SAMPLE);
  const combined = [...everyRun, ...sampled];

  log(
    `every_run=${everyRun.length} rotation_sampled=${sampled.length} total=${combined.length}`,
  );
  if (sampled.length > 0) {
    log(`rotation picks: ${sampled.map((h) => "@" + h).join(", ")}`);
  }

  return combined.slice(0, MAX_HANDLES);
}

(async () => {
  const handles = await loadHandles();
  log(`${handles.length} handles, ${PER_HANDLE}/handle`);

  const perHandle = await scanInExistingXTab({
    pages: handles.map((handle) => ({
      url: `https://x.com/${handle}`,
      args: { expectedHandle: handle, limit: PER_HANDLE },
    })),
    ready: "document.querySelector('article') !== null",
    extract: extractProfileTweets,
    pageMs: PER_HANDLE_MS,
  });
  perHandle.forEach((tweets, i) =>
    log(`${handles[i]}: ${tweets?.length ?? "no articles rendered"}`),
  );

  const all: RawTweet[] = perHandle.flatMap((tweets) => tweets ?? []);
  log(`total: ${all.length} tweets from ${perHandle.length}/${handles.length} handles`);
  if (all.length === 0 && handles.length > 0) {
    throw new Error(
      "DOM_CHURN: 0 tweets extracted — X selectors changed, or that tab is signed out.",
    );
  }
  process.stdout.write(JSON.stringify(all, null, 2) + "\n");
})().catch((err: Error) => {
  process.stderr.write(`ERROR: ${err.message}\n`);
  process.exit(1);
});
