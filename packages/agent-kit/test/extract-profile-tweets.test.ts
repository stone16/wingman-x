// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from "vitest";
import { extractProfileTweets } from "../src/extract-profile-tweets.js";

/** Trimmed from x.com profile markup captured 2026-12-25: no data-testid, no role="link". */
function article(o: {
  id: string;
  handle: string;
  tweetId: string;
  text: string;
  social?: string;
  quoted?: string;
}): string {
  return `<article role="none">
    ${o.social ? `<div id="${o.id}-social"><span>${o.social}</span></div>` : ""}
    <div id="${o.id}-author"><a href="/${o.handle}"><span dir="ltr">@${o.handle}</span></a></div>
    <a id="${o.id}-time" href="/${o.handle}/status/${o.tweetId}">1h</a>
    <div dir="auto" lang="zh"><span id="${o.id}-text"><span>${o.text}</span></span>
      <button lang="en" type="button">Show more</button></div>
    ${o.quoted ?? ""}
  </article>`;
}

describe("extractProfileTweets", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
  });

  it("reads own tweets from the 2026-12 markup and skips reposts and quoted authors", () => {
    document.body.innerHTML = [
      article({ id: "_R_1", handle: "Alice", tweetId: "11", text: "pinned", social: "Pinned" }),
      article({ id: "_R_2", handle: "bob", tweetId: "12", text: "not hers", social: "Alice reposted" }),
      article({
        id: "_R_3",
        handle: "Alice",
        tweetId: "13",
        text: "own words",
        quoted: article({ id: "_R_4", handle: "carol", tweetId: "14", text: "quoted" }),
      }),
    ].join("");

    const tweets = extractProfileTweets({ expectedHandle: "alice", limit: 5 });

    expect(tweets.map((t) => [t.tweet_id, t.author_handle, t.tweet_text])).toEqual([
      ["11", "@Alice", "pinned"],
      ["13", "@Alice", "own words"],
    ]);
    expect(tweets[1]!.tweet_url).toBe("https://x.com/Alice/status/13");
    expect(extractProfileTweets({ expectedHandle: "alice", limit: 1 })).toHaveLength(1);
  });

  it("still reads the older data-testid markup", () => {
    document.body.innerHTML = `<article>
      <a role="link" href="/alice/status/21">1h</a>
      <div data-testid="tweetText" lang="en">old markup</div></article>`;
    expect(extractProfileTweets({ expectedHandle: "alice", limit: 3 })).toMatchObject([
      { tweet_id: "21", tweet_text: "old markup" },
    ]);
  });
});
