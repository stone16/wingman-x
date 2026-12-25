#!/usr/bin/env tsx
/**
 * scrape-x-home.ts — walk the x.com home timeline in an X tab the user
 * already has open (see src/x-tab.ts; it never opens a browser or tab), and
 * emit a JSON array of raw tweet tuples to stdout. This is intentionally a
 * *pure scraper*: it does NOT touch the KB or the daemon. Drafting replies +
 * POSTing is the agent (LLM) side of the workflow.
 *
 * Env:
 *   MAX_TWEETS    — default 20 (hard cap per run)
 *   MAX_SCROLLS   — default 20; the walk also stops after 25 seconds
 *   SCROLL_DELAY  — default 900 (ms between scroll + extract)
 *
 * Exits non-zero when nothing was read, matching the failure-mode contract
 * in docs/agent-workflow.md.
 */
import "../../../scripts/load-env.mjs";
import { scanInExistingXTab } from "../src/x-tab.js";

const MAX_TWEETS = Number(process.env.MAX_TWEETS ?? "20");
const MAX_SCROLLS = Number(process.env.MAX_SCROLLS ?? "20");
const SCROLL_DELAY = Number(process.env.SCROLL_DELAY ?? "900");

interface RawTweet {
  tweet_id: string;
  tweet_url: string;
  author_handle: string;
  tweet_text: string;
}

function log(msg: string): void {
  process.stderr.write(`[scrape] ${msg}\n`);
}

/** Runs in the page: scroll, collect, stop at a cap or after 3 idle scrolls. */
async function collectTimeline(args: {
  maxTweets: number;
  maxScrolls: number;
  scrollDelay: number;
}): Promise<RawTweet[]> {
  const seen = new Map<string, RawTweet>();
  const deadline = Date.now() + 25_000; // browser-harness gives one call 30s
  let idleScrolls = 0;
  for (let step = 0; step < args.maxScrolls; step++) {
    const before = seen.size;
    const articles = Array.from(document.querySelectorAll("article"));
    for (const art of articles) {
      const statusLink = art.querySelector<HTMLAnchorElement>(
        'a[id$="-time"][href*="/status/"], a[href*="/status/"][role="link"]',
      );
      const href = statusLink?.getAttribute("href") ?? "";
      const m = href.match(/^\/([^/]+)\/status\/(\d+)/);
      if (!m) continue;
      const author_handle = "@" + m[1];
      const tweet_id = m[2];
      const tweet_url = `https://x.com${href.split(/[?#]/)[0]}`;
      const textEl = art.querySelector(
        '[id$="-text"], [data-testid="tweetText"]',
      );
      const fallbackText = art.querySelector('[lang]');
      const tweet_text = (
        textEl?.textContent ?? fallbackText?.textContent ?? ""
      ).trim();
      if (!tweet_text) continue;
      if (!seen.has(tweet_id)) {
        seen.set(tweet_id, { tweet_id, tweet_url, author_handle, tweet_text });
      }
    }
    idleScrolls = seen.size === before ? idleScrolls + 1 : 0;
    if (
      seen.size >= args.maxTweets ||
      idleScrolls >= 3 ||
      Date.now() > deadline
    ) {
      break;
    }
    window.scrollBy(0, 1800);
    await new Promise((r) => setTimeout(r, args.scrollDelay));
  }
  return [...seen.values()].slice(0, args.maxTweets);
}

async function main(): Promise<void> {
  const [tweets] = await scanInExistingXTab({
    pages: [
      {
        url: "https://x.com/home",
        args: {
          maxTweets: MAX_TWEETS,
          maxScrolls: MAX_SCROLLS,
          scrollDelay: SCROLL_DELAY,
        },
      },
    ],
    ready: "document.querySelector('article') !== null",
    extract: collectTimeline,
    pageMs: 15_000,
  });
  if (!tweets) {
    throw new Error(
      "LOGIN_GATE: the home timeline did not render — check that x.com is signed in, then re-run.",
    );
  }
  if (tweets.length === 0) {
    throw new Error(
      "DOM_CHURN: 0 tweets extracted from a rendered timeline — selectors likely changed.",
    );
  }
  log(`extracted ${tweets.length} unique tweets`);
  process.stdout.write(JSON.stringify(tweets, null, 2) + "\n");
}

main().catch((err: Error) => {
  process.stderr.write(`ERROR: ${err.message}\n`);
  process.exit(1);
});
