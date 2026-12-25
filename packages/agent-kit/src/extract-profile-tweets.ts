/// <reference lib="dom" />

export interface RawTweet {
  tweet_id: string;
  tweet_url: string;
  author_handle: string;
  tweet_text: string;
  is_repost?: boolean;
}

/**
 * Read a rendered X profile page and return the handle's own tweets.
 *
 * Runs inside the page via `page.evaluate`, so it must stay self-contained:
 * no imports, no references to module scope. Selectors list X's 2026-12
 * markup (`id="<react-id>-time|-text|-social"`) first, then the older testids.
 */
export function extractProfileTweets({
  expectedHandle,
  limit,
}: {
  expectedHandle: string;
  limit: number;
}): RawTweet[] {
  const seen = new Set<string>();
  const out: RawTweet[] = [];
  const articles = Array.from(document.querySelectorAll("article"));
  for (const art of articles) {
    // Profile pages render the handle's own tweets AND reposts
    // (reposts show the originator, not the profile). Detect
    // reposts via the "reposted" / "转推" affordance.
    const repostBanner =
      art.querySelector(
        '[id$="-social"], [data-testid="socialContext"]',
      )?.textContent ??
      "";
    const isRepost =
      /repost/i.test(repostBanner) || /转推|转贴/i.test(repostBanner);
    const statusLink = art.querySelector<HTMLAnchorElement>(
      'a[id$="-time"][href*="/status/"], a[href*="/status/"][role="link"]',
    );
    const href = statusLink?.getAttribute("href") ?? "";
    const m = href.match(/^\/([^/]+)\/status\/(\d+)/);
    if (!m) continue;
    const tweetAuthor = m[1]!;
    const tweetId = m[2]!;
    // On a profile page, we only want ORIGINAL tweets from that
    // handle — skip reposts and any article that surfaces a
    // different author.
    if (isRepost) continue;
    if (tweetAuthor.toLowerCase() !== expectedHandle.toLowerCase())
      continue;
    if (seen.has(tweetId)) continue;
    seen.add(tweetId);
    const textEl = art.querySelector(
      '[id$="-text"], [data-testid="tweetText"]',
    );
    const fallbackText = art.querySelector("[lang]");
    const tweetText = (
      textEl?.textContent ??
      fallbackText?.textContent ??
      ""
    ).trim();
    if (!tweetText) continue;
    out.push({
      tweet_id: tweetId,
      tweet_url: `https://x.com${href.split(/[?#]/)[0]}`,
      author_handle: "@" + tweetAuthor,
      tweet_text: tweetText,
      is_repost: false,
    });
    if (out.length >= limit) break;
  }
  return out;
}
