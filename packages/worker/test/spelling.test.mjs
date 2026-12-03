import test from "node:test";
import assert from "node:assert/strict";

import { createSdkProxy } from "../dist/index.js";

test("sdk-proxy: errors it creates for the script carry the BTWIN_<what> code as it is", async () => {
  const sent = [];
  const proxy = createSdkProxy({ send: (m) => sent.push(m) });
  const rt = proxy.runtime;
  assert.throws(() => rt.useTaskSpace("x"), (e) => e.error_code === "BTWIN_INVALID_ARGUMENT");
  const rejected = rt.listTaskSpaces();
  proxy.handleMessage({ type: "sdkReject", callId: sent.at(-1).callId, message: "boom", error_code: "BTWIN_SNAPSHOT_FAILED" });
  assert.equal((await rejected.catch((e) => e)).error_code, "BTWIN_SNAPSHOT_FAILED");
  const codes = [];
  rt.onSendCDPMessageError = (_message, code) => codes.push(code);
  proxy.handleMessage({ type: "cdpSendError", message: "no", error_code: "BTWIN_TASK_SPACE_USER_IN_CONTROL" });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(codes, ["BTWIN_TASK_SPACE_USER_IN_CONTROL"]);
  const pending = rt.listTabs();
  proxy.failPending("gone", "BTWIN_TASK_HOST_DISCONNECTED");
  assert.equal((await pending.catch((e) => e)).error_code, "BTWIN_TASK_HOST_DISCONNECTED");
});

test("sdk-proxy: a raw CDP command is forwarded byte for byte", () => {
  const sent = [];
  const proxy = createSdkProxy({ send: (m) => sent.push(m) });
  const payload = JSON.stringify({ id: 3, method: "btwinAutomation.disable", params: {}, sessionId: "S" });
  proxy.runtime.sendCDPMessage(payload);
  assert.deepEqual(sent.at(-1), { type: "cdpSend", payload });
});
