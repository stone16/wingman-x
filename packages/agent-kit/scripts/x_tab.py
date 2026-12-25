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

    def probe_state(sid):
        try:
            probe = evaluate(sid, PROBE)
            if not isinstance(probe, dict):
                return {"hidden": False, "draft": True}
            return probe
        except Exception:
            # Fail closed: treat probe failure as unsafe (draft/visible).
            return {"hidden": False, "draft": True}

    tid = sid = home = here = pending = None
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
            if not probe["hidden"]:
                log("skipping visible X tab to avoid disrupting active browsing")
                continue
            usable.append(t)
        if not usable:
            return {"error": "NO_X_TAB: no free background x.com tab without unsent text. Open x.com in Chrome, then request again."}
        tid = usable[0]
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
            probe = probe_state(sid)
            if probe.get("draft"):
                log("unsent text appeared in the tab; stopping without navigating")
                home = None
                break
            if not probe.get("hidden"):
                log("the tab is now visible; stopping to avoid disrupting active browsing")
                break
            # Record in-flight target before navigating so SIGTERM or mid-page
            # exceptions still restore the tab to the original page.
            pending = url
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
            pending = None
            results.append(value)
            time.sleep(job["pauseMs"] / 1000)
        return {"results": results}
    finally:
        # Ignore repeat signals once cleanup starts so restore cannot be cut short.
        for sig in (signal.SIGTERM, signal.SIGINT):
            try:
                signal.signal(sig, signal.SIG_IGN)
            except ValueError:
                pass
        try:
            if home and sid is not None and tid is not None:
                # Cancel any uncommitted navigation so url_of reflects what landed.
                try:
                    cdp("Page.stopLoading", session_id=sid)
                except Exception:
                    pass
                current = url_of(tid)
                ours = (
                    (here is not None and current == here)
                    or (pending is not None and page_key(current) == page_key(pending))
                )
                if ours and current != home["url"]:
                    if probe_state(sid).get("draft"):
                        log("unsent text found before restore; leaving the tab as is")
                    else:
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
    def _handle_signal(*_):
        raise SystemExit(143)

    signal.signal(signal.SIGTERM, _handle_signal)
    signal.signal(signal.SIGINT, _handle_signal)
    try:
        outcome = scan(cdp, list_tabs, release_tabs, json.loads(os.environ["WINGMAN_X_TAB_JOB"]),  # noqa: F821
                       lambda message: print(f"[x-tab] {message}", file=sys.stderr))
    except Exception as error:
        outcome = {"error": str(error) or type(error).__name__}
    print("WINGMAN-X-TAB " + json.dumps(outcome))
