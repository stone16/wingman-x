"""Runs inside browser-harness (stdin). Visits X pages in ONE tab the person already has open.

Never opens, closes or focuses a tab, and never sends input: it navigates, reads, then returns
the tab to the page it was on. Job comes from $WINGMAN_X_TAB_JOB, see src/x-tab.ts.
"""
import json, os, signal, sys, time
from urllib.parse import urlsplit

PRIVATE = ("/messages", "/i/chat", "/settings", "/compose", "/i/flow", "/login")
PROBE = """({hidden: document.hidden,
  draft: [...document.querySelectorAll('textarea, [contenteditable="true"]')]
    .some((el) => (el.value ?? el.textContent).trim() !== '')})"""


def is_x(url):
    return urlsplit(url).scheme == "https" and urlsplit(url).hostname in ("x.com", "twitter.com")


def page_key(url):
    return urlsplit(url).path.rstrip("/").lower()


def scan(cdp, list_tabs, release_tabs, job, log):
    sessions = {}

    def evaluate(sid, expression):
        reply = cdp("Runtime.evaluate", session_id=sid, expression=expression, returnByValue=True, awaitPromise=True)
        if reply.get("exceptionDetails"):
            raise RuntimeError(f"page script failed: {reply['exceptionDetails'].get('text')}")
        return reply["result"].get("value")

    def url_of(tid):
        return cdp("Target.getTargetInfo", targetId=tid)["targetInfo"].get("url", "")

    tid = sid = home = here = None
    try:
        usable = []
        for tab in list_tabs():
            url = tab["url"]
            if tab["owner"] is not None or not is_x(url) or page_key(url).startswith(PRIVATE):
                continue
            t = tab["target_id"]
            sessions[t] = cdp("Target.attachToTarget", targetId=t, flatten=True)["sessionId"]
            probe = evaluate(sessions[t], PROBE)
            if probe["draft"]:
                log("skipping an X tab that holds unsent text")
                continue
            usable.append((not probe["hidden"], t))
        if not usable:
            return {"error": "NO_X_TAB: no free x.com tab without unsent text. Open x.com in Chrome, then request again."}
        tid = min(usable)[1]  # a background tab before the one being looked at
        sid = sessions[tid]
        history = cdp("Page.getNavigationHistory", session_id=sid)
        home, here = history["entries"][history["currentIndex"]], url_of(tid)

        results, deadline = [], time.monotonic() + job["budgetMs"] / 1000
        for index, url in enumerate(job["urls"]):
            if time.monotonic() > deadline:
                log(f"time budget spent after {index}/{len(job['urls'])} pages")
                break
            if url_of(tid) != here:
                log("the tab was navigated by someone else; leaving it alone")
                home = None
                break
            # One extra history entry in total, so the person's own history survives.
            if index == 0:
                cdp("Page.navigate", session_id=sid, url=url)
            else:
                evaluate(sid, f"location.replace({json.dumps(url)})")
            ready = f"location.pathname.toLowerCase() === {json.dumps(page_key(url))} && ({job['ready']})"
            loaded, end = False, time.monotonic() + job["pageMs"] / 1000
            while not loaded and time.monotonic() < end:
                time.sleep(0.3)
                try:
                    loaded = evaluate(sid, ready)
                except RuntimeError as error:  # between documents
                    if str(error).startswith("tab-"):
                        raise
            value = None
            if loaded:
                time.sleep(0.7)
                value = evaluate(sid, f"((__name) => ({job['fn']})({json.dumps(job['args'][index])}))((f) => f)")
            here = url_of(tid)
            results.append(value)
            time.sleep(job["pauseMs"] / 1000)
        return {"results": results}
    finally:
        try:
            if home and here and url_of(tid) == here and here != home["url"]:
                cdp("Page.navigateToHistoryEntry", session_id=sid, entryId=home["id"])
                end = time.monotonic() + 5
                while url_of(tid) != home["url"] and time.monotonic() < end:
                    time.sleep(0.2)
                if url_of(tid) != home["url"]:
                    log(f"the tab did not return to {home['url']}")
        except Exception as error:
            log(f"could not return the tab to its page: {error}")
        for session in sessions.values():
            try:
                cdp("Target.detachFromTarget", sessionId=session)
            except Exception:
                pass
        release_tabs()


if "WINGMAN_X_TAB_JOB" in os.environ:
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(143))
    try:
        outcome = scan(cdp, list_tabs, release_tabs, json.loads(os.environ["WINGMAN_X_TAB_JOB"]),  # noqa: F821
                       lambda message: print(f"[x-tab] {message}", file=sys.stderr))
    except Exception as error:
        outcome = {"error": str(error) or type(error).__name__}
    print("WINGMAN-X-TAB " + json.dumps(outcome))
