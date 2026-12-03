// WindowRestore: a minimized Space window is set back to normal before the agent's screenshot / input.
import assert from "node:assert/strict";
import { test } from "node:test";

import { CHECK_EVERY_MS, restoreMinimizedEnabled, WindowRestore } from "../dist/ui/index.js";

function rig(state = "minimized") {
  const calls = [];
  let t = 1_000_000;
  let armed = 0;
  const mux = {
    tabTargetOf: () => "TAB",
    async browserCall(method, params) {
      calls.push([method, params]);
      if (method === "Browser.getWindowForTarget") return { windowId: 7, bounds: { windowState: state } };
      if (method === "Browser.setWindowBounds") state = params.bounds.windowState;
      return {};
    },
  };
  const r = new WindowRestore({ mux, beforeRestore: () => armed++, now: () => t });
  const ctx = (method) => ({ clientKind: "sdk", clientId: "c", targetId: "TAB", command: { id: 1, method, sessionId: "S", params: {} } });
  return { r, calls, ctx, armed: () => armed, advance: (ms) => (t += ms), state: () => state };
}

test("window-restore: a minimized window is restored (focus guard armed first) before a screenshot", async () => {
  const x = rig();
  assert.equal(await x.r.intercept(x.ctx("Page.captureScreenshot")), undefined, "the command then goes on");
  assert.equal(x.state(), "normal");
  assert.equal(x.armed(), 1);
  assert.deepEqual(x.calls.map((c) => c[0]), ["Browser.getWindowForTarget", "Browser.setWindowBounds"]);
});

test("window-restore: input checks at most once a second; a normal window is left alone", async () => {
  const x = rig("normal");
  await x.r.intercept(x.ctx("Input.dispatchMouseEvent"));
  await x.r.intercept(x.ctx("Input.dispatchMouseEvent"));
  assert.equal(x.calls.length, 1, "one check within the second");
  x.advance(CHECK_EVERY_MS + 1);
  await x.r.intercept(x.ctx("Input.dispatchKeyEvent"));
  assert.equal(x.calls.length, 2);
  assert.equal(x.armed(), 0, "nothing restored");
  assert.equal(restoreMinimizedEnabled({}), true);
  assert.equal(restoreMinimizedEnabled({ WWT_RESTORE_MINIMIZED: "0" }), false);
});
