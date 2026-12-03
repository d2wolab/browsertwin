// augment takeFallback: the daemon's fallback for a blocked action, its switches and its checks.
import assert from "node:assert/strict";
import { test } from "node:test";

import { BLOCKED_MARK, explainBlocked, fallbacksEnabled, takeFallback } from "../dist/augment/index.js";

const LABEL = { kind: "label", label: 'label[for="c2"]', labelText: "용역", input: "#c2", type: "checkbox", checked: false };
const failed = (fb) => {
  const e = new Error(`Runtime.evaluate failed: ${BLOCKED_MARK} 610 [wwt-fallback]${JSON.stringify(fb)}[/wwt-fallback] element has a zero-sized bounding box; element is a hidden check box`);
  explainBlocked(e, "click", "#c2", Date.now() - 700);
  return e;
};
function page(checkedAfter) {
  const calls = [];
  return {
    calls,
    async click(sel) { calls.push(["click", sel]); },
    async hover(sel) { calls.push(["hover", sel]); },
    async cdp(method) {
      if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "F" } } };
      if (method === "Page.createIsolatedWorld") return { executionContextId: 4 };
      if (method === "Runtime.evaluate") return { result: { value: checkedAfter } };
      return {};
    },
  };
}

test("fallbacks: label on and hover off by default; each has its own switch; WWT_BLOCKED=0 turns both off", () => {
  assert.deepEqual(fallbacksEnabled({}), { label: true, hover: false });
  assert.deepEqual(fallbacksEnabled({ WWT_FALLBACK_LABEL: "0", WWT_FALLBACK_HOVER: "1" }), { label: false, hover: true });
  assert.deepEqual(fallbacksEnabled({ WWT_BLOCKED: "0", WWT_FALLBACK_HOVER: "1" }), { label: false, hover: false });
});

test("fallbacks: the fallback data is taken out of the message", () => {
  const e = failed(LABEL);
  assert.match(e.message, /^page\.click failed after \d+ms: Selector #c2 cannot receive input; element has a zero-sized bounding box; element is a hidden check box$/);
  assert.ok(!e.message.includes("wwt-fallback"));
});

test("fallbacks: a hidden check box is clicked through its label and must end checked", async () => {
  const ok = page(true);
  assert.equal(await takeFallback(failed(LABEL), "click", ["#c2"], ok, async () => {}), true);
  assert.deepEqual(ok.calls, [["click", 'label[for="c2"]']]);
  const stuck = page(false);
  const e = failed(LABEL);
  assert.equal(await takeFallback(e, "click", ["#c2"], stuck, async () => {}), false, "the box did not change: the original error");
  assert.match(e.message, /clicked its label label\[for="c2"\] instead, but the check box is not checked \(wanted checked\)$/);
  const already = page(true);
  assert.equal(await takeFallback(failed({ ...LABEL, checked: true }), "check", ["#c2"], already, async () => {}), true, "check on a checked box: nothing to click");
  assert.deepEqual(already.calls, []);
  const prev = process.env.WWT_FALLBACK_LABEL;
  process.env.WWT_FALLBACK_LABEL = "0";
  try {
    assert.equal(await takeFallback(failed(LABEL), "click", ["#c2"], page(true), async () => {}), false, "switched off");
  } finally {
    if (prev === undefined) delete process.env.WWT_FALLBACK_LABEL;
    else process.env.WWT_FALLBACK_LABEL = prev;
  }
  assert.equal(await takeFallback(new Error("other"), "click", ["#c2"], page(true), async () => {}), false);
});

test("fallbacks: a closed hover menu is opened first only when WWT_FALLBACK_HOVER=1", async () => {
  const fb = { kind: "hover", owner: "ul.gnb > li:nth-of-type(1)", ownerText: "입찰" };
  const off = page(true);
  let again = 0;
  assert.equal(await takeFallback(failed(fb), "click", ["#mnuBidList"], off, async () => void again++), false);
  assert.equal(again, 0);
  process.env.WWT_FALLBACK_HOVER = "1";
  try {
    const on = page(true);
    assert.equal(await takeFallback(failed(fb), "click", ["#mnuBidList"], on, async () => void again++), true);
    assert.deepEqual(on.calls, [["hover", "ul.gnb > li:nth-of-type(1)"]]);
    assert.equal(again, 1, "the action ran once more");
  } finally {
    delete process.env.WWT_FALLBACK_HOVER;
  }
});

// A filter label that reloads the list. The old page's box stays unchecked; after the page settles
// the new page's box is checked (success, not "cannot receive input"), or is gone (success with a "may have been
// applied, read the page" line), or is still unchecked (the error, saying the page changed).
test("fallbacks: a label click that reloads the page is read again after the page settles", async () => {
  const { setReadProbeSource } = await import("../dist/augment/read-probe.js");
  const run = async (newPageBox) => {
    let url = "http://127.0.0.1/list";
    let doc = 1;
    let reads = 0;
    const lines = [];
    const write = process.stderr.write;
    process.stderr.write = (s) => (lines.push(String(s)), true);
    setReadProbeSource(async (_t, probe, args) => {
      if (probe === "quiet") return { value: { settled: true, waitedMs: 0, version: 1, url, doc } };
      if (probe === "ref" && args.op === "checked") return { value: reads++ === 0 ? false : newPageBox };
      return { value: undefined };
    });
    const p = {
      targetId: "T1",
      calls: [],
      async click(sel) {
        this.calls.push(sel);
        url = "http://127.0.0.1/list?free=1";
        doc = 2;
      },
    };
    const e = failed(LABEL);
    try {
      const ok = await takeFallback(e, "click", ["#c2"], p, async () => {});
      return { ok, e, lines, calls: p.calls };
    } finally {
      process.stderr.write = write;
      setReadProbeSource(undefined);
    }
  };
  const checked = await run(true);
  assert.equal(checked.ok, true, "the new page's box is checked: success");
  assert.deepEqual(checked.calls, ['label[for="c2"]'], "clicked once");
  assert.match(checked.lines.join(""), /clicked label "용역" .* then URL http:\/\/127\.0\.0\.1\/list → http:\/\/127\.0\.0\.1\/list\?free=1, and the check box is checked as wanted/);
  const gone = await run(undefined);
  assert.equal(gone.ok, true, "the box is gone on the new page: no error (an error makes the agent click again)");
  assert.match(gone.lines.join(""), /^\[btwin\] page\.click: .* the click may have been applied, read the page to check before clicking again/);
  const still = await run(false);
  assert.equal(still.ok, false, "still unchecked on the new page: the error stays");
  assert.match(still.e.message, /clicked its label label\[for="c2"\] instead \(then URL .* → .*\?free=1\), but the check box is not checked \(wanted checked\)$/);
});
