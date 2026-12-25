import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const X_TAB_PY = fileURLToPath(
  new URL("../scripts/x_tab.py", import.meta.url),
);

function runPyScenario(scenario: string): {
  outcome: { results?: unknown[]; error?: string };
  finalUrl: string;
  logs: string[];
  released: boolean;
  detached: boolean;
  historyCalls: number;
  replaceCalls: number;
} {
  const harness = `
import importlib.util, json, os, signal, sys

spec = importlib.util.spec_from_file_location("x_tab", ${JSON.stringify(X_TAB_PY)})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

scenario = ${JSON.stringify(scenario)}
state = {
    "url": "https://x.com/home",
    "history": [{"id": 1, "url": "https://x.com/home"}],
    "draft": False,
    "hidden": scenario != "visible_only",
    "released": False,
    "detached": False,
    "history_calls": 0,
    "replace_calls": 0,
    "eval_count": 0,
}
logs = []

def list_tabs():
    return [{"target_id": "t1", "url": state["url"], "owner": None}]

def release_tabs():
    state["released"] = True

def cdp(method, **kwargs):
    if method == "Target.attachToTarget":
        return {"sessionId": "s1"}
    if method == "Target.detachFromTarget":
        state["detached"] = True
        return {}
    if method == "Target.getTargetInfo":
        return {"targetInfo": {"url": state["url"]}}
    if method == "Page.getNavigationHistory":
        return {"entries": state["history"], "currentIndex": 0}
    if method == "Page.navigate":
        state["url"] = kwargs["url"]
        if scenario == "sigterm_page1":
            raise SystemExit(143)
        return {}
    if method == "Page.stopLoading":
        return {}
    if method == "Page.navigateToHistoryEntry":
        state["history_calls"] += 1
        if scenario == "repeat_sigterm_in_cleanup":
            os.kill(os.getpid(), signal.SIGTERM)
        entry = [e for e in state["history"] if e["id"] == kwargs["entryId"]][0]
        state["url"] = entry["url"]
        return {}
    if method == "Runtime.evaluate":
        expr = kwargs["expression"]
        if "document.hidden" in expr:
            return {"result": {"value": {"hidden": state["hidden"], "draft": state["draft"]}}}
        if expr.startswith("location.replace("):
            state["replace_calls"] += 1
            new_url = json.loads(expr[len("location.replace("):-1])
            state["url"] = new_url
            if scenario == "sigterm_page2":
                raise SystemExit(143)
            return {"result": {"value": None}}
        if "location.pathname.toLowerCase()" in expr:
            return {"result": {"value": True}}
        state["eval_count"] += 1
        if scenario == "extract_error":
            raise RuntimeError("boom during extract")
        if scenario == "draft_mid_scan" and state["eval_count"] == 1:
            state["draft"] = True
        return {"result": {"value": {"ok": state["url"]}}}
    raise AssertionError(f"unexpected cdp method {method}")

job = {
    "urls": ["https://x.com/alice", "https://x.com/bob"],
    "args": [{}, {}],
    "ready": "true",
    "fn": "() => ({})",
    "pageMs": 100,
    "pauseMs": 0,
    "budgetMs": 5000,
}

def _handle_sig(*_):
    raise SystemExit(143)

signal.signal(signal.SIGTERM, _handle_sig)
signal.signal(signal.SIGINT, _handle_sig)

try:
    outcome = mod.scan(cdp, list_tabs, release_tabs, job, logs.append)
except BaseException as exc:
    outcome = {"error": type(exc).__name__}

print(json.dumps({
    "outcome": outcome,
    "finalUrl": state["url"],
    "logs": logs,
    "released": state["released"],
    "detached": state["detached"],
    "historyCalls": state["history_calls"],
    "replaceCalls": state["replace_calls"],
}))
`;

  const res = spawnSync("python3", ["-c", harness], { encoding: "utf-8" });
  expect(res.status, res.stderr).toBe(0);
  return JSON.parse(res.stdout.trim());
}

describe("x_tab.py scan()", () => {
  it("returns tab to /home after a normal scan", () => {
    const r = runPyScenario("normal");
    expect(r.outcome.results).toHaveLength(2);
    expect(r.finalUrl).toBe("https://x.com/home");
    expect(r.historyCalls).toBe(1);
    expect(r.released).toBe(true);
    expect(r.detached).toBe(true);
  });

  it("returns tab to /home after SIGTERM mid-page 1 (P1-3)", () => {
    const r = runPyScenario("sigterm_page1");
    expect(r.finalUrl).toBe("https://x.com/home");
    expect(r.historyCalls).toBe(1);
    expect(r.released).toBe(true);
    expect(r.detached).toBe(true);
  });

  it("returns tab to /home after SIGTERM mid-page 2 (P1-3)", () => {
    const r = runPyScenario("sigterm_page2");
    expect(r.finalUrl).toBe("https://x.com/home");
    expect(r.historyCalls).toBe(1);
    expect(r.released).toBe(true);
    expect(r.detached).toBe(true);
  });

  it("returns tab to /home after an extraction exception (P1-3)", () => {
    const r = runPyScenario("extract_error");
    expect(r.finalUrl).toBe("https://x.com/home");
    expect(r.historyCalls).toBe(1);
    expect(r.released).toBe(true);
    expect(r.detached).toBe(true);
  });

  it("stops and skips restore when unsent text appears mid-scan (P2-1)", () => {
    const r = runPyScenario("draft_mid_scan");
    expect(r.replaceCalls).toBe(0);
    expect(r.historyCalls).toBe(0);
    expect(r.finalUrl).toBe("https://x.com/alice");
    expect(r.released).toBe(true);
  });

  it("skips visible X tabs and returns NO_X_TAB (P2-1)", () => {
    const r = runPyScenario("visible_only");
    expect(r.outcome.error).toMatch(/^NO_X_TAB:/);
    expect(r.historyCalls).toBe(0);
    expect(r.released).toBe(true);
  });

  it("ignores repeat SIGTERM during cleanup so restore completes (P2-4)", () => {
    const r = runPyScenario("repeat_sigterm_in_cleanup");
    expect(r.finalUrl).toBe("https://x.com/home");
    expect(r.historyCalls).toBe(1);
    expect(r.released).toBe(true);
    expect(r.detached).toBe(true);
  });
});
