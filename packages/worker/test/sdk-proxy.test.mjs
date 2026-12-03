import test from "node:test";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";

import { SDK_METHODS } from "@wwt/protocol";
import { createSdkProxy, installBuiltinGlobals, formatScriptError } from "../dist/index.js";

function setup() {
  const sent = [];
  const proxy = createSdkProxy({ send: (m) => sent.push(m) });
  return { proxy, sent, sdk: proxy.runtime };
}

test("sdk-proxy: own enumerable writable functions, not frozen", () => {
  const { sdk } = setup();
  for (const m of SDK_METHODS) {
    const d = Object.getOwnPropertyDescriptor(sdk, m);
    assert.equal(typeof d.value, "function", m);
    assert.ok(d.enumerable && d.writable && d.configurable, m);
  }
  assert.ok(!Object.isFrozen(sdk));
  sdk.helpers = {};
});

test("sdk-proxy: validation is synchronous and sends nothing", () => {
  const { sdk, sent } = setup();
  assert.throws(() => sdk.useTaskSpace("x"), (e) => e instanceof TypeError && e.error_code === "BTWIN_INVALID_ARGUMENT" && /expects a numeric task space ID/.test(e.message));
  assert.throws(() => sdk.listTaskSpaces(1), TypeError);
  assert.throws(() => sdk.sendCDPMessage(5), TypeError);
  assert.equal(sent.length, 0);
});

test("sdk-proxy: useTaskSpace is local and notifies; calls resolve via sdkResult and reject via sdkReject", async () => {
  const { sdk, sent, proxy } = setup();
  assert.equal(sdk.useTaskSpace(7), 7);
  assert.deepEqual(sent[0], { type: "selectSpace", spaceId: 7 });
  assert.equal(proxy.selectedSpace(), 7);
  const ok = sdk.listTabs();
  assert.equal(sent[1].type, "sdkCall");
  proxy.handleMessage({ type: "sdkResult", callId: sent[1].callId, value: { tabs: [] } });
  assert.deepEqual(await ok, { tabs: [] });
  const bad = sdk.snapshot();
  proxy.handleMessage({ type: "sdkReject", callId: sent[2].callId, message: "boom", error_code: "BTWIN_SNAPSHOT_FAILED" });
  const err = await bad.catch((e) => e);
  assert.equal(err.message, "boom");
  assert.equal(err.error_code, "BTWIN_SNAPSHOT_FAILED");
});

test("sdk-proxy: cdp messages reach callbacks on a later macrotask; non-function clears", async () => {
  const { sdk, proxy } = setup();
  const got = [];
  sdk.onCDPMessage = (p) => got.push(p);
  proxy.handleMessage({ type: "cdpMessage", payload: "{}" });
  assert.equal(got.length, 0, "not synchronous");
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(got, ["{}"]);
  sdk.onCDPMessage = undefined;
  proxy.handleMessage({ type: "cdpMessage", payload: "{}" });
  await new Promise((r) => setImmediate(r));
  assert.equal(got.length, 1);
});

test("sdk-proxy: failPending rejects outstanding calls", async () => {
  const { sdk, proxy } = setup();
  const p = sdk.listTabs();
  proxy.failPending("gone", "BTWIN_TASK_HOST_DISCONNECTED");
  assert.equal((await p.catch((e) => e)).error_code, "BTWIN_TASK_HOST_DISCONNECTED");
});

test("sdk-proxy: builtin globals are lazy and never shadow existing ones", () => {
  const target = { path: "mine" };
  const names = installBuiltinGlobals(target);
  assert.ok(names.includes("fs"));
  assert.equal(target.path, "mine");
  assert.equal(typeof target.fs.readFileSync, "function");
});

test("sdk-proxy: script errors hide the temp file and internal frames", () => {
  // A path native to this OS (pathToFileURL only turns a Windows path into file:///C:/… on Windows).
  const file = process.platform === "win32" ? "C:\\tmp\\run\\abc.mjs" : "/tmp/run/abc.mjs";
  const error = new Error("boom");
  error.stack = `Error: boom\n    at ${pathToFileURL(file).href}?run=1:3:7\n    at ModuleJob.run (node:internal/modules/esm/module_job:1:1)\n    at async execute (file:///x/packages/worker/dist/worker-main.js:1:1)`;
  const text = formatScriptError(error, file);
  assert.equal(text, "Error: boom\n    at [eval]:3:7");
});

test("sdk-proxy: a successful handOffTaskSpace prints what to do while the user has control", async () => {
  const sent = [];
  const notices = [];
  const proxy = createSdkProxy({ send: (m) => sent.push(m) }, { notice: (l) => notices.push(l) });
  const p = proxy.runtime.handOffTaskSpace();
  proxy.handleMessage({ type: "sdkResult", callId: sent[0].callId, value: "7 has been handed off to the user." });
  assert.equal(await p, "7 has been handed off to the user.", "the native result is unchanged");
  assert.equal(notices.length, 1);
  assert.match(notices[0], /user has control of task space 7\. Do not take control back\./);
  assert.match(notices[0], /Tell the user what they need to do \(task\.handOff\(\{ message \}\) shows it in the browser\)\..*btwin wait-control 7/s);
  assert.match(notices[0], /takeOverTaskSpace\(7\)/);
  assert.match(notices[0], /different goal may go on in a new task space/);
  assert.doesNotMatch(notices[0], /sdk/i);
  const q = proxy.runtime.listTaskSpaces();
  proxy.handleMessage({ type: "sdkResult", callId: sent[1].callId, value: [] });
  await q;
  assert.equal(notices.length, 1, "other calls print nothing");
});

test("formatScriptError: a wait-for-control timeout says not to take control back", () => {
  const text = formatScriptError(new Error("task.waitForControl timed out after 30000ms"), "/tmp/x.mjs", undefined, 3);
  assert.match(text, /task\.waitForControl timed out after 30000ms/);
  assert.match(text, /Do not take control back\..*takeOverTaskSpace\(3\)/s);
  assert.match(formatScriptError(new Error("waitForAgentControl timed out after 5s"), "/tmp/x.mjs"), /takeOverTaskSpace\(<id>\)/);
  assert.doesNotMatch(formatScriptError(new Error("page.goto timed out after 1ms"), "/tmp/x.mjs"), /takeOverTaskSpace/);
});

test("sdk-proxy: handOffTaskSpace() carries the message parked by task.handOff({ message })", async () => {
  const { setNextHandOffMessage } = await import("../dist/handoff-message.js");
  const { sdk, sent } = setup();
  setNextHandOffMessage("Sign in, please");
  void sdk.handOffTaskSpace();
  assert.deepEqual(sent.at(-1).args, ["Sign in, please"]);
  void sdk.handOffTaskSpace();
  assert.deepEqual(sent.at(-1).args ?? [], [], "the message is used once");
});
