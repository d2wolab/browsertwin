/**
 * SDK host: interceptor table on the real SdkHost over FakeMux.
 * Run: npm test -w @wwt/daemon -- --test-name-pattern="sdk-host"
 */
import test from "node:test";
import assert from "node:assert/strict";

import { cdp, connect, makeHost, sentSince, tick } from "./sdk-host-helpers.mjs";

async function setup(opts) {
  const env = await makeHost(opts);
  const sdk = connect(env.host, "icpt");
  const ref = await sdk.createTaskSpace("icpt");
  sdk.useTaskSpace(ref.id);
  const c = cdp(sdk);
  const tabs = (await sdk.listTabs()).tabs;
  const sid = (await c.send("Target.attachToTarget", { targetId: tabs[0].targetId, flatten: true })).result.sessionId;
  return { ...env, sdk, c, ref, targetId: tabs[0].targetId, sid };
}

test("sdk host interceptors: Target.activateTarget never reaches Chrome; logical + extension activation", async () => {
  const env = await setup();
  const t2 = (await env.sdk.createTab("https://example.test/2")).targetId;
  assert.equal(env.host.store.record(env.ref.id).activeTargetId, t2);
  const from = env.chrome.log.length;
  const r = await env.c.send("Target.activateTarget", { targetId: env.targetId });
  assert.deepEqual(r.result, {});
  assert.ok(!sentSince(env.chrome, from).some((m) => m.method === "Target.activateTarget"), "activateTarget must not reach Chrome");
  const space = env.host.store.record(env.ref.id);
  assert.equal(space.activeTargetId, env.targetId);
  assert.equal(space.realActiveTargetId, env.targetId);
  assert.equal(env.chrome.activeTab.get(space.windowId), env.targetId, "extension tabs.update switched the tab inside the window");
  const tabs = (await env.sdk.listTabs()).tabs;
  assert.deepEqual(tabs.filter((t) => t.active).map((t) => t.targetId), [env.targetId]);
  // other Space's tab → error
  const other = connect(env.host, "other");
  const o = await other.createTaskSpace("other");
  other.useTaskSpace(o.id);
  const ot = (await other.listTabs()).tabs[0].targetId;
  const bad = await env.c.send("Target.activateTarget", { targetId: ot });
  assert.equal(bad.error?.code, -32000);
  await env.host.dispose();
});

test("sdk host interceptors: Page.bringToFront is answered locally and activates logically", async () => {
  const env = await setup();
  await env.sdk.createTab("https://example.test/2");
  const from = env.chrome.log.length;
  const r = await env.c.send("Page.bringToFront", {}, env.sid);
  assert.deepEqual(r.result, {});
  assert.ok(!sentSince(env.chrome, from).some((m) => m.method === "Page.bringToFront"));
  assert.equal(env.host.store.record(env.ref.id).activeTargetId, env.targetId);
  await env.host.dispose();
});

test("sdk host interceptors: focus emulation on exactly one tab per Space window and it follows activation", async () => {
  const env = await setup();
  const focusCalls = () => env.chrome.log.filter((m) => m.method === "Emulation.setFocusEmulationEnabled");
  await tick(10);
  const t2 = (await env.sdk.createTab("https://example.test/2")).targetId;
  await tick(10);
  await env.c.send("Target.activateTarget", { targetId: env.targetId });
  await tick(10);
  const sessionsTarget = (sid) => env.chrome.recording.find((x) => x.response?.result?.sessionId === sid)?.command.params.targetId;
  // Replay enabled state per target from Chrome's log.
  const state = new Map();
  for (const m of focusCalls()) state.set(env.chrome.sessions.get(m.sessionId) ?? sessionsTarget(m.sessionId), m.params.enabled);
  const on = [...state].filter(([, v]) => v).map(([t]) => t);
  assert.deepEqual(on, [env.targetId], "only the operated tab is emulated");
  assert.equal(env.host.focus.target(env.ref.id), env.targetId);
  // hand off → emulation off
  await env.sdk.handOffTaskSpace();
  await tick(10);
  assert.equal(env.host.focus.target(env.ref.id), undefined);
  const last = focusCalls().pop();
  assert.equal(last.params.enabled, false);
  void t2;
  await env.host.dispose();
});

test("sdk host interceptors: cookie dump commands are blocked, Network.getCookies with urls passes", async () => {
  const env = await setup();
  for (const m of ["Storage.getCookies", "Network.getAllCookies"]) {
    const r = await env.c.send(m, {}, m.startsWith("Storage") ? undefined : env.sid);
    assert.equal(r.error?.code, -32601, m);
    assert.equal(r.error?.message, `'${m}' wasn't found`);
  }
  assert.equal((await env.c.send("Network.getCookies", {}, env.sid)).error?.code, -32601);
  assert.equal((await env.c.send("Network.getCookies", { urls: [] }, env.sid)).error?.code, -32601);
  const ok = await env.c.send("Network.getCookies", { urls: ["https://example.test/"] }, env.sid);
  assert.deepEqual(ok.result, { cookies: [] });
  assert.ok(!env.chrome.log.some((m) => m.method === "Network.getAllCookies" || m.method === "Storage.getCookies"));
  await env.host.dispose();
});

test("sdk host interceptors: denied methods, Extensions.*, browser-level setAutoAttach → -32601; session setAutoAttach passes", async () => {
  const env = await setup();
  for (const m of ["Target.createBrowserContext", "Target.disposeBrowserContext", "Target.exposeDevToolsProtocol", "Browser.close", "Browser.crash", "Browser.crashGpuProcess", "Extensions.loadUnpacked", "Target.setAutoAttach"]) {
    const r = await env.c.send(m, {});
    assert.equal(r.error?.code, -32601, m);
  }
  const s = await env.c.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, env.sid);
  assert.deepEqual(s.result, {});
  assert.equal((await env.c.send("Target.getTargets", {})).result.targetInfos.length >= 1, true, "getTargets passes unfiltered");
  await env.host.dispose();
});

test("sdk host interceptors: Space boundary for attach / close / session commands", async () => {
  const env = await setup();
  const other = connect(env.host, "other");
  const o = await other.createTaskSpace("other");
  other.useTaskSpace(o.id);
  const ot = (await other.listTabs()).tabs[0].targetId;
  const oc = cdp(other);
  const osid = (await oc.send("Target.attachToTarget", { targetId: ot, flatten: true })).result.sessionId;
  assert.equal((await env.c.send("Target.attachToTarget", { targetId: ot, flatten: true })).error?.message, "Target not in selected task space");
  assert.equal((await env.c.send("Target.closeTarget", { targetId: ot })).error?.code, -32000);
  // A session of the other Space used from this client (hijack) is refused.
  assert.equal((await env.c.send("Runtime.evaluate", { expression: "1" }, osid)).error?.message, "Target not in selected task space");
  assert.ok(env.chrome.targets.has(ot));
  await env.host.dispose();
});

test("sdk host interceptors: extension targets (service worker, extension pages) cannot be attached by agents", async () => {
  const env = await setup();
  const ext = "chrome-extension://hpbppljcldbnbjknpkkpjilkhekdkcgi/";
  env.chrome.targets.set("SW1", { targetId: "SW1", type: "service_worker", url: `${ext}sw.js`, title: "", windowId: 0, loaderId: "L0" });
  env.chrome.targets.set("XP1", { targetId: "XP1", type: "other", url: `${ext}popup.html`, title: "", windowId: 0, loaderId: "L0" });
  for (const targetId of ["SW1", "XP1"]) {
    assert.equal((await env.c.send("Target.attachToTarget", { targetId, flatten: true })).error?.message, "Target not in selected task space", targetId);
  }
  await env.host.dispose();
});

test("sdk host interceptors: closing the last tab keeps the Space window (about:blank first)", async () => {
  const env = await setup();
  const r = await env.c.send("Target.closeTarget", { targetId: env.targetId });
  assert.deepEqual(r.result, { success: true });
  await tick(20);
  await env.host.settle();
  const tabs = (await env.sdk.listTabs()).tabs;
  assert.equal(tabs.length, 1);
  assert.notEqual(tabs[0].targetId, env.targetId);
  assert.equal(tabs[0].active, true);
  assert.ok(env.host.store.record(env.ref.id), "Space still exists");
  await env.host.dispose();
});

test("sdk host interceptors: Target.createTarget goes into the Space window like createTab", async () => {
  const env = await setup();
  const r = await env.c.send("Target.createTarget", { url: "https://example.test/x" });
  const targetId = r.result.targetId;
  const space = env.host.store.record(env.ref.id);
  assert.equal(env.chrome.targets.get(targetId).windowId, space.windowId);
  assert.equal(space.activeTargetId, targetId);
  assert.ok(!env.chrome.log.some((m) => m.method === "Target.createTarget" && m.params.url === "https://example.test/x"), "not via CDP createTarget");
  await env.host.dispose();
});

test("sdk host interceptors: setDiscoverTargets is virtual per client", async () => {
  const env = await setup();
  const other = connect(env.host, "quiet");
  const o = await other.createTaskSpace("quiet");
  other.useTaskSpace(o.id);
  const oc = cdp(other);
  await oc.send("Target.getTargets", {}); // opens a CDP client without discovery
  assert.deepEqual((await env.c.send("Target.setDiscoverTargets", { discover: true })).result, {});
  await tick(10);
  assert.ok(env.c.messages.some((m) => m.method === "Target.targetCreated"), "existing targets announced");
  const before = env.c.messages.length;
  env.chrome.openWindow("https://example.test/user");
  await tick(20);
  assert.ok(env.c.messages.slice(before).some((m) => m.method === "Target.targetCreated" && m.params.targetInfo.url === "https://example.test/user"));
  assert.ok(!oc.messages.some((m) => m.method === "Target.targetCreated"), "client without the flag gets none");
  await env.c.send("Target.setDiscoverTargets", { discover: false });
  const n = env.c.messages.length;
  env.chrome.openWindow("https://example.test/user2");
  await tick(20);
  assert.ok(!env.c.messages.slice(n).some((m) => m.method === "Target.targetCreated"));
  await env.host.dispose();
});

test("sdk host interceptors: open JS dialog is re-issued after Page.enable on a new session", async () => {
  const env = await setup();
  await env.c.send("Page.enable", {}, env.sid);
  env.chrome.emit({ method: "Page.javascriptDialogOpening", params: { url: "about:blank", message: "hi", type: "alert", hasBrowserHandler: false, defaultPrompt: "" }, sessionId: env.sid });
  await tick(10);
  // second script process
  const sdk2 = connect(env.host, "second");
  sdk2.useTaskSpace(env.ref.id);
  const c2 = cdp(sdk2);
  const sid2 = (await c2.send("Target.attachToTarget", { targetId: env.targetId, flatten: true })).result.sessionId;
  const r = await c2.send("Page.enable", {}, sid2);
  assert.deepEqual(r.result, {});
  await tick(10);
  const idxReply = c2.messages.findIndex((m) => m.id === r.id && m.result);
  const idxEvent = c2.messages.findIndex((m) => m.method === "Page.javascriptDialogOpening" && m.sessionId === sid2);
  assert.ok(idxEvent > idxReply && idxReply >= 0, "synthetic event after the reply");
  assert.equal(c2.messages[idxEvent].params.message, "hi");
  // closed → no re-issue
  env.chrome.emit({ method: "Page.javascriptDialogClosed", params: { result: true, userInput: "" }, sessionId: env.sid });
  await tick(10);
  const sdk3 = connect(env.host, "third");
  sdk3.useTaskSpace(env.ref.id);
  const c3 = cdp(sdk3);
  const sid3 = (await c3.send("Target.attachToTarget", { targetId: env.targetId, flatten: true })).result.sessionId;
  await c3.send("Page.enable", {}, sid3);
  await tick(10);
  assert.ok(!c3.messages.some((m) => m.method === "Page.javascriptDialogOpening"));
  await env.host.dispose();
});

test("sdk host interceptors: gate blocks every CDP command under user control and re-opens on take-over", async () => {
  const env = await setup();
  await env.host.ownership.takeOver(env.ref.id, "app");
  const from = env.chrome.log.length;
  const r = await env.c.try("Runtime.evaluate", { expression: "1" }, env.sid);
  assert.deepEqual(r.sendError, { message: "manual_takeover", code: "BTWIN_TASK_SPACE_USER_IN_CONTROL" });
  assert.ok(!sentSince(env.chrome, from).some((m) => m.method === "Runtime.evaluate"), "agent command did not reach Chrome");
  await env.host.ownership.giveBack(env.ref.id, "app");
  const ok = await env.c.try("Runtime.evaluate", { expression: "1" }, env.sid);
  assert.ok(ok.reply?.result);
  await env.host.dispose();
});

test("sdk host focus: an unanswered focus command times out instead of blocking the Space's queue", async () => {
  const { FocusEmulator } = await import("../dist/sdk-host/index.js");
  const sent = [];
  const sessions = {
    has: () => true,
    get: async (targetId) => ({
      send: (method, params) => {
        sent.push([targetId, params.enabled]);
        return targetId === "dead" ? new Promise(() => {}) : Promise.resolve({});
      },
    }),
  };
  const logs = [];
  const focus = new FocusEmulator(sessions, true, (m) => logs.push(m), 50);
  await focus.set(1, "dead");
  const t0 = Date.now();
  await focus.set(1, "alive");
  assert.ok(Date.now() - t0 < 1000);
  assert.deepEqual(sent, [["dead", true], ["dead", false], ["alive", true]]);
  assert.equal(focus.target(1), "alive");
  assert.ok(logs.some((m) => m.includes("dead")));
});

test("sdk host parity: listTabs reports the document title even when Chrome sent no targetInfoChanged", async () => {
  const env = await setup();
  const t = env.chrome.targets.get(env.targetId);
  t.url = "http://127.0.0.1:1/small?t=fastnav";
  t.title = "small fastnav"; // changed in Chrome, no event emitted
  const tabs = (await env.sdk.listTabs()).tabs;
  assert.equal(tabs[0].title, "small fastnav");
  assert.equal(tabs[0].url, "http://127.0.0.1:1/small?t=fastnav");
  await env.host.dispose();
});

test("sdk host parity: beforeunload is accepted by the daemon while the agent has control, left to Chrome under user control", async () => {
  const env = await setup();
  const handled = [];
  env.chrome.handle("Page.handleJavaScriptDialog", (params, ctx) => {
    handled.push({ ...params, sessionId: ctx.sessionId });
    return {};
  });
  await env.c.send("Page.enable", {}, env.sid);
  const dialog = { url: "about:blank", message: "", type: "beforeunload", hasBrowserHandler: false, defaultPrompt: "" };
  env.chrome.emit({ method: "Page.javascriptDialogOpening", params: dialog, sessionId: env.sid });
  env.chrome.emit({ method: "Page.javascriptDialogOpening", params: dialog, sessionId: env.sid }); // a second session's copy
  await tick(20);
  assert.deepEqual(handled, [{ accept: true, sessionId: env.sid }], "accepted once, on the reporting session");
  env.chrome.emit({ method: "Page.javascriptDialogClosed", params: { result: true, userInput: "" }, sessionId: env.sid });
  await tick(10);
  // alert is never answered by the daemon
  env.chrome.emit({ method: "Page.javascriptDialogOpening", params: { ...dialog, type: "alert", message: "hi" }, sessionId: env.sid });
  await tick(10);
  assert.equal(handled.length, 1);
  env.chrome.emit({ method: "Page.javascriptDialogClosed", params: { result: true, userInput: "" }, sessionId: env.sid });
  // user in control: Chrome's own dialog stays
  await env.host.ownership.takeOver(env.ref.id, "app");
  env.chrome.emit({ method: "Page.javascriptDialogOpening", params: dialog, sessionId: env.sid });
  await tick(20);
  assert.equal(handled.length, 1, "not answered under user control");
  await env.host.dispose();
});
