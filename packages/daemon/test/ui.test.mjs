// `ui` module: input matching, watcher, bridge dispatch, attachUi.
// Run alone: npm test -w @wwt/daemon -- --test-name-pattern="ui"
import test from "node:test";
import assert from "node:assert/strict";
import { FakeAgentInputLog, FakeSdkHost } from "@wwt/protocol/testing";
import {
  classifyInput,
  findAgentMatch,
  DaemonInputWatcher,
  AgentActionLog,
  CdpExtensionBridge,
  IsolatedWorldPoller,
  attachUi,
  layerCanScript,
  observeAgentActions,
  badgeText,
} from "../dist/ui/index.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Records what the humanizer would log for one agent click at (x, y). */
function agentClick(log, targetId, x, y, t0) {
  let t = t0;
  // trajectory (mousemoves are not listened to, but they are logged)
  for (let i = 0; i < 20; i++) {
    const r = log.append({ targetId, kind: "mouse", type: "mouseMoved", x: x - 20 + i, y, sentAt: t, synthesized: true });
    log.ack(r, t + 2);
    t += 10;
  }
  const p = log.append({ targetId, kind: "mouse", type: "mousePressed", x, y, sentAt: t, synthesized: false });
  log.ack(p, t + 3);
  const page = { type: "pointerdown", at: t + 1, top: true, x, y, button: 0 };
  t += 80;
  const rel = log.append({ targetId, kind: "mouse", type: "mouseReleased", x, y, sentAt: t, synthesized: true });
  log.ack(rel, t + 3);
  return { page, end: t + 3 };
}

function agentKey(log, targetId, key, code, t0) {
  const d = log.append({ targetId, kind: "key", type: "keyDown", key, code, sentAt: t0, synthesized: false });
  log.ack(d, t0 + 2);
  const u = log.append({ targetId, kind: "key", type: "keyUp", key, code, sentAt: t0 + 50, synthesized: true });
  log.ack(u, t0 + 52);
  return { page: { type: "keydown", at: t0 + 1, top: true, key, code, mods: 0 }, end: t0 + 52 };
}

function fakeBridge(avail = true) {
  const input = new Set();
  const tab = new Set();
  return {
    available: () => avail,
    onPageInput: (l) => (input.add(l), () => input.delete(l)),
    onTabEvent: (l) => (tab.add(l), () => tab.delete(l)),
    input: (e) => input.forEach((l) => l(e)),
    tab: (e) => tab.forEach((l) => l(e)),
  };
}

test("ui: classifyInput follows the take-over table", () => {
  assert.deepEqual(classifyInput({ type: "pointerdown", button: 0 }), { kind: "pointer", takeover: true });
  assert.deepEqual(classifyInput({ type: "pointerdown", button: 2 }), { kind: "pointer", takeover: true });
  assert.equal(classifyInput({ type: "pointerdown", button: 3 }).kind, null);
  for (const key of ["Shift", "Control", "Alt", "Meta"]) assert.equal(classifyInput({ type: "keydown", key }).kind, null, key);
  assert.equal(classifyInput({ type: "keydown", key: "c", code: "KeyC", mods: 1 }).kind, null, "Ctrl+C");
  assert.equal(classifyInput({ type: "keydown", key: "c", code: "KeyC", mods: 8 }).kind, null, "Cmd+C");
  assert.equal(classifyInput({ type: "keydown", key: "v", code: "KeyV", mods: 1 }).kind, "key", "Ctrl+V");
  assert.equal(classifyInput({ type: "keydown", key: "c", code: "KeyC", mods: 0 }).kind, "key");
  assert.deepEqual(classifyInput({ type: "wheel" }), { kind: "wheel", takeover: false });
  assert.equal(classifyInput({ type: "paste" }).kind, "paste");
  assert.equal(classifyInput({ type: "drop" }).kind, "drop");
  assert.equal(classifyInput({ type: "dragstart" }).kind, "drag");
});

test("ui: findAgentMatch windows and tolerance", () => {
  const recs = [{ targetId: "T", kind: "mouse", type: "mousePressed", x: 100, y: 100, sentAt: 1000, ackAt: 1010, synthesized: false }];
  const pd = (at, x, y, top = true) => ({ type: "pointerdown", at, x, y, top, button: 0 });
  assert.ok(findAgentMatch(pd(1005, 101, 99), recs));
  assert.ok(findAgentMatch(pd(1160, 100, 100), recs), "150 ms grace");
  assert.equal(findAgentMatch(pd(1161, 100, 100), recs), undefined);
  assert.equal(findAgentMatch(pd(1005, 103, 100), recs), undefined, "> 2 px");
  assert.ok(findAgentMatch(pd(1005, 3, 4, false), recs), "subframe: coordinates not compared");
  assert.equal(findAgentMatch(pd(990, 100, 100), recs), undefined, "before sent");
  const pending = [{ ...recs[0], ackAt: undefined }];
  assert.ok(findAgentMatch(pd(2500, 100, 100), pending));
  assert.equal(findAgentMatch(pd(3500, 100, 100), pending), undefined);
  const keys = [{ targetId: "T", kind: "key", type: "rawKeyDown", key: "Process", code: "KeyG", sentAt: 1000, ackAt: 1001, synthesized: false }];
  assert.ok(findAgentMatch({ type: "keydown", at: 1000, top: true, key: "Process", code: "KeyG" }, keys));
  assert.ok(findAgentMatch({ type: "keydown", at: 1000, top: true, key: "a", code: "KeyA" }, keys), "name mismatch inside the strict window is still the agent");
  assert.equal(findAgentMatch({ type: "keydown", at: 1200, top: true, key: "a", code: "KeyA" }, keys), undefined);
  assert.ok(findAgentMatch({ type: "paste", at: 1100, top: true }, keys), "paste right after an agent key");
});

test("ui: 200 agent inputs → 0 false positives; every user click and key is reported", async () => {
  const log = new FakeAgentInputLog();
  const bridge = fakeBridge();
  const w = new DaemonInputWatcher({ agentLog: log, bridge, recheckMs: 0 });
  const got = [];
  w.on("userInput", (e) => got.push(e));
  await w.watch(1, "T");
  let t = Date.now() - 60_000;
  let agent = 0;
  for (let i = 0; i < 100; i++) {
    const c = agentClick(log, "T", 50 + (i % 30) * 20, 80 + (i % 17) * 25, t);
    bridge.input({ targetId: "T", windowId: 9, frameId: 0, rec: c.page });
    t = c.end + 40;
    const keyChar = String.fromCharCode(97 + (i % 26));
    const k = agentKey(log, "T", keyChar, "Key" + keyChar.toUpperCase(), t);
    bridge.input({ targetId: "T", windowId: 9, frameId: 0, rec: k.page });
    t = k.end + 60;
    agent += 2;
  }
  assert.equal(agent, 200);
  assert.equal(got.length, 0, JSON.stringify(got.slice(0, 3)));
  assert.equal(w.stats.matchedAgent, 200);
  // User input interleaved with agent activity: same position but outside the window, other positions, other keys.
  const users = [
    { type: "pointerdown", at: t + 500, top: true, x: 10, y: 10, button: 0 },
    { type: "pointerdown", at: t + 900, top: true, x: 600, y: 400, button: 2 },
    { type: "keydown", at: t + 1200, top: true, key: "Enter", code: "Enter", mods: 0 },
    { type: "keydown", at: t + 1300, top: true, key: "v", code: "KeyV", mods: 1 },
    { type: "pointerdown", at: t + 1400, top: false, x: 5, y: 5, button: 0 },
  ];
  // An agent click happening at the same time at another spot must not hide a user click.
  const c = agentClick(log, "T", 300, 300, t + 1500);
  users.push({ type: "pointerdown", at: c.page.at, top: true, x: 700, y: 50, button: 0 });
  for (const rec of users) bridge.input({ targetId: "T", windowId: 9, frameId: 0, rec });
  assert.equal(got.length, users.length);
  assert.deepEqual(got.map((e) => e.kind), ["pointer", "pointer", "key", "key", "pointer", "pointer"]);
  assert.ok(got.every((e) => e.spaceId === 1 && e.source === "content-script"));
});

test("ui: hover is never sent, wheel is reported but rate-limited, modifiers and copy are ignored", async () => {
  const log = new FakeAgentInputLog();
  const bridge = fakeBridge();
  const w = new DaemonInputWatcher({ agentLog: log, bridge, recheckMs: 0 });
  const got = [];
  w.on("userInput", (e) => got.push(e));
  await w.watch(1, "T");
  const t = Date.now();
  for (const rec of [
    { type: "keydown", at: t, top: true, key: "Shift", code: "ShiftLeft", mods: 2 },
    { type: "keydown", at: t, top: true, key: "Control", code: "ControlLeft", mods: 1 },
    { type: "keydown", at: t, top: true, key: "c", code: "KeyC", mods: 1 },
    { type: "wheel", at: t, top: true, x: 1, y: 1 },
    { type: "wheel", at: t + 200, top: true, x: 1, y: 1 },
    { type: "wheel", at: t + 1300, top: true, x: 1, y: 1 },
  ]) bridge.input({ targetId: "T", windowId: 9, frameId: 0, rec });
  assert.deepEqual(got.map((e) => e.kind), ["wheel", "wheel"]);
  // Unwatched tab: nothing.
  bridge.input({ targetId: "OTHER", windowId: 9, frameId: 0, rec: { type: "pointerdown", at: t, top: true, x: 1, y: 1, button: 0 } });
  assert.equal(got.length, 2);
});

test("ui: recheck covers an agent record appended slightly after the page event", async () => {
  const log = new FakeAgentInputLog();
  const bridge = fakeBridge();
  const w = new DaemonInputWatcher({ agentLog: log, bridge, recheckMs: 30 });
  const got = [];
  w.on("userInput", (e) => got.push(e));
  await w.watch(1, "T");
  const t = Date.now();
  bridge.input({ targetId: "T", windowId: 9, frameId: 0, rec: { type: "pointerdown", at: t + 1, top: true, x: 5, y: 5, button: 0 } });
  log.append({ targetId: "T", kind: "mouse", type: "mousePressed", x: 5, y: 5, sentAt: t, synthesized: false });
  await sleep(60);
  assert.equal(got.length, 0);
});

test("ui: viewer input (T1d) duplicate is dropped", async () => {
  const log = new FakeAgentInputLog();
  const bridge = fakeBridge();
  const w = new DaemonInputWatcher({ agentLog: log, bridge, recheckMs: 0 });
  const got = [];
  w.on("userInput", (e) => got.push(e));
  await w.watch(1, "T");
  const t = Date.now();
  w.noteViewerInput({ targetId: "T", kind: "mouse", type: "mousePressed", x: 9, y: 9, sentAt: t, ackAt: t + 2, synthesized: false });
  bridge.input({ targetId: "T", windowId: 9, frameId: 0, rec: { type: "pointerdown", at: t + 1, top: true, x: 9, y: 9, button: 0 } });
  assert.equal(got.length, 0);
});

test("ui: browser-UI tab actions vs agent actions", async () => {
  const log = new FakeAgentInputLog();
  const bridge = fakeBridge();
  const actions = new AgentActionLog();
  const w = new DaemonInputWatcher({ agentLog: log, bridge, actions, recheckMs: 0 });
  const got = [];
  w.on("userTabAction", (e) => got.push(e.kind + ":" + e.targetId));
  await w.watch(1, "T");
  w.noteWindow(9, 1);
  const at = Date.now();
  const ev = (kind, targetId, extra = {}) => bridge.tab({ kind, targetId, windowId: 9, at, ...extra });
  // agent navigates (Page.navigate is "typed") → not user
  actions.expect("navigate", "T");
  ev("committed", "T", { transitionType: "typed" });
  // user types in the address bar
  ev("committed", "T", { transitionType: "link", transitionQualifiers: ["from_address_bar"] });
  // link click → not a tab action
  ev("committed", "T", { transitionType: "link" });
  // user back button
  ev("committed", "T", { transitionType: "link", transitionQualifiers: ["forward_back"] });
  // agent creates a tab → created + its first commit are agent
  actions.expect("create", undefined, 9);
  ev("created", "N1");
  ev("committed", "N1", { transitionType: "typed" });
  // popup opened by the page
  ev("created", "P1", { openerTargetId: "T" });
  // user Ctrl+T
  await sleep(1);
  assert.deepEqual(got, ["navigated-typed:T", "back-forward:T"]);
  got.length = 0;
  w.dispose();
  const actions2 = new AgentActionLog();
  const w2 = new DaemonInputWatcher({ agentLog: log, bridge, actions: actions2, recheckMs: 0 });
  w2.on("userTabAction", (e) => got.push(e.kind + ":" + e.targetId));
  await w2.watch(1, "T");
  w2.noteWindow(9, 1);
  ev("created", "U1");
  ev("activated", "U1");
  actions2.expect("activate", "T");
  ev("activated", "T");
  actions2.expect("close", "U1");
  ev("removed", "U1");
  ev("removed", "T", { windowClosing: true });
  // Tab of an unknown window is not ours.
  bridge.tab({ kind: "created", targetId: "X", windowId: 77, at });
  assert.deepEqual(got, ["created:U1", "activated:U1"]);
  w2.dispose();
});

test("ui: observeAgentActions records SDK tab commands and always passes", async () => {
  const handlers = new Map();
  const mux = { registerInterceptor: (m, h) => (handlers.set(m, h), () => handlers.delete(m)) };
  const log = new AgentActionLog();
  const off = observeAgentActions(mux, log);
  const d = handlers.get("Page.navigate")({ command: { id: 1, method: "Page.navigate", params: { url: "x" } }, targetId: "T" });
  assert.equal(d, undefined);
  handlers.get("Target.closeTarget")({ command: { id: 2, method: "Target.closeTarget", params: { targetId: "Z" } } });
  assert.ok(log.take(["navigate"], "T"));
  assert.ok(log.take(["close"], "Z"));
  assert.equal(log.take(["close"], "Z"), undefined, "consumed");
  off();
  assert.equal(handlers.size, 0);
});

function fakeSession() {
  const listeners = new Set();
  const s = {
    log: [],
    sessionId: "S1",
    replies: {},
    async send(method, params) {
      s.log.push({ method, params });
      const r = s.replies[method];
      return typeof r === "function" ? r(params) : r ?? {};
    },
    onEvent: (l) => (listeners.add(l), () => listeners.delete(l)),
    emit: (ev) => listeners.forEach((l) => l(ev)),
    async detach() {},
  };
  return s;
}

test("ui: CdpExtensionBridge loads, attaches the worker, drains the queue and calls wwt.*", async () => {
  const s = fakeSession();
  const evals = [];
  s.replies["Runtime.evaluate"] = ({ expression }) => {
    evals.push(expression);
    if (expression === "wwt.flush()") return { result: { value: [{ ev: "toolbar", action: "toggle", via: "icon", windowId: 4, targetId: "T", at: 5 }] } };
    if (expression.startsWith("wwt.createTab")) return { result: { value: "NEW" } };
    if (expression.startsWith("wwt.queryTabs")) return { result: { value: [{ targetId: "A", index: 0, active: true, url: "u", title: "t", tabId: 3, windowId: 4 }] } };
    if (expression.startsWith("wwt.activateTab")) return { exceptionDetails: { exception: { description: "Error: wwt: no tab for target Q\n at x" } } };
    return { result: { value: true } };
  };
  const browserListeners = new Set();
  const calls = [];
  const mux = {
    async browserCall(method, params) {
      calls.push(method);
      if (method === "Extensions.loadUnpacked") return { id: "hpbppljcldbnbjknpkkpjilkhekdkcgi" };
      if (method === "Target.getTargets") return { targetInfos: [{ targetId: "SW", type: "service_worker", url: "chrome-extension://hpbppljcldbnbjknpkkpjilkhekdkcgi/sw.js" }] };
      return {};
    },
    internalSession: async (t) => (assert.equal(t, "SW"), s),
    onBrowserEvent: (l) => (browserListeners.add(l), () => browserListeners.delete(l)),
  };
  const actions = new AgentActionLog();
  const b = new CdpExtensionBridge(mux, { extensionPath: "/x/ext", actions });
  const toolbar = [];
  b.onToolbarAction((e) => toolbar.push(e));
  const r = await b.start();
  assert.deepEqual(r, { ok: true, extensionId: "hpbppljcldbnbjknpkkpjilkhekdkcgi" });
  assert.ok(b.available());
  assert.deepEqual(s.log.slice(0, 2).map((l) => l.method), ["Runtime.enable", "Runtime.addBinding"]);
  assert.equal(s.log[1].params.name, "__wwtEmit");
  assert.deepEqual(toolbar, [{ windowId: 4, action: "toggle", targetId: "T", at: 5 }]);
  assert.equal(await b.createTab(4, "https://a/'\"", true), "NEW");
  assert.ok(evals.includes(`wwt.createTab(4, "https://a/'\\"", true)`));
  assert.ok(actions.take(["create"], "NEW") && actions.take(["activate"], "NEW"));
  assert.deepEqual(await b.queryTabs(4), [{ targetId: "A", index: 0, active: true, url: "u", title: "t" }]);
  await assert.rejects(() => b.activateTab("Q"), /no tab for target Q/);
  // Events through the binding
  const inputs = [];
  b.onPageInput((e) => inputs.push(e));
  s.emit({ method: "Runtime.bindingCalled", params: { name: "__wwtEmit", payload: JSON.stringify({ ev: "input", targetId: "A", windowId: 4, frameId: 0, rec: { type: "keydown", at: 1, top: true, key: "a" } }) } });
  s.emit({ method: "Runtime.bindingCalled", params: { name: "other", payload: "{}" } });
  assert.equal(inputs.length, 1);
  // Worker destroyed → unavailable; recreated → reattached
  browserListeners.forEach((l) => l({ method: "Target.targetDestroyed", params: { targetId: "SW" } }));
  assert.equal(b.available(), false);
  browserListeners.forEach((l) => l({ method: "Target.targetCreated", params: { targetInfo: { targetId: "SW", type: "service_worker", url: "chrome-extension://hpbppljcldbnbjknpkkpjilkhekdkcgi/sw.js" } } }));
  await sleep(10);
  assert.ok(b.available());
  await b.stop();
  assert.equal(b.available(), false);
});

test("ui: CdpExtensionBridge skips unchanged toolbar repaints; a new worker or a failed call paints again", async () => {
  const s = fakeSession();
  const evals = [];
  let fail = false;
  s.replies["Runtime.evaluate"] = ({ expression }) => {
    if (expression === "wwt.flush()") return { result: { value: [] } };
    if (/^wwt\.set(Badge|IconState|Title)\(/.test(expression)) evals.push(expression);
    if (fail) return { exceptionDetails: { text: "boom" } };
    return { result: { value: true } };
  };
  const browserListeners = new Set();
  const sw = { targetId: "SW", type: "service_worker", url: "chrome-extension://hpbppljcldbnbjknpkkpjilkhekdkcgi/sw.js" };
  const mux = {
    async browserCall(method) {
      if (method === "Extensions.loadUnpacked") return { id: "hpbppljcldbnbjknpkkpjilkhekdkcgi" };
      if (method === "Target.getTargets") return { targetInfos: [sw] };
      return {};
    },
    internalSession: async () => s,
    onBrowserEvent: (l) => (browserListeners.add(l), () => browserListeners.delete(l)),
  };
  const b = new CdpExtensionBridge(mux, { extensionPath: "/x/ext" });
  await b.start();
  const paint = async () => {
    await b.setIconState(4, "agent");
    await b.setBadge(4, "AI", "#DC2626");
    await b.setTitle(4, "t");
  };
  await paint();
  await paint();
  await paint();
  assert.equal(evals.length, 3, "same values three times: sent once");
  await b.setIconState(4, "user");
  await b.setIconState(5, "user");
  assert.equal(evals.length, 5, "a change, or another window, is sent");
  fail = true;
  await assert.rejects(() => b.setTitle(4, "t2"));
  fail = false;
  await b.setTitle(4, "t2");
  assert.equal(evals.length, 7, "a failed paint is sent again");
  browserListeners.forEach((l) => l({ method: "Target.targetDestroyed", params: { targetId: "SW" } }));
  browserListeners.forEach((l) => l({ method: "Target.targetCreated", params: { targetInfo: sw } }));
  await sleep(10);
  await paint();
  assert.equal(evals.length, 10, "a restarted worker lost its state: everything is painted again");
  await b.stop();
});

test("ui: CdpExtensionBridge start reports failure instead of throwing", async () => {
  const mux = {
    async browserCall() {
      throw Object.assign(new Error("Method not available."), { code: -32000 });
    },
    internalSession: async () => assert.fail(),
    onBrowserEvent: () => () => {},
  };
  const b = new CdpExtensionBridge(mux, { extensionPath: "/x" });
  const r = await b.start();
  assert.equal(r.ok, false);
  assert.match(r.reason, /loadUnpacked failed/);
  assert.equal(b.available(), false);
});

test("ui: isolated-world poller installs in a named world and drains (no Runtime.enable)", async () => {
  const s = fakeSession();
  let queue = [{ type: "pointerdown", at: 1, top: true, x: 1, y: 1, button: 0 }];
  s.replies["Page.getFrameTree"] = { frameTree: { frame: { id: "F" } } };
  s.replies["Page.createIsolatedWorld"] = { executionContextId: 7 };
  s.replies["Page.addScriptToEvaluateOnNewDocument"] = { identifier: "1" };
  s.replies["Runtime.evaluate"] = (p) => (p.expression.startsWith("globalThis.__wwtIw ?") ? { result: { value: queue.splice(0) } } : { result: {} });
  const got = [];
  const p = new IsolatedWorldPoller(s, (r) => got.push(...r), 10_000);
  await p.start();
  await p.tick();
  assert.equal(got.length, 1);
  const methods = s.log.map((l) => l.method);
  assert.ok(!methods.includes("Runtime.enable"));
  const add = s.log.find((l) => l.method === "Page.addScriptToEvaluateOnNewDocument").params;
  assert.equal(add.worldName, "wwt-iw");
  assert.ok(s.log.filter((l) => l.method === "Runtime.evaluate").every((l) => l.params.contextId === 7));
  // navigation drops the context → recreated on next tick
  s.emit({ method: "Page.frameNavigated", params: { frame: { id: "F" } } });
  queue = [{ type: "keydown", at: 2, top: true, key: "x" }];
  await p.tick();
  assert.equal(got.length, 2);
  assert.equal(s.log.filter((l) => l.method === "Page.createIsolatedWorld").length, 2);
  await p.stop();
  assert.ok(s.log.some((l) => l.method === "Page.removeScriptToEvaluateOnNewDocument"));
});

test("ui: watcher without extension uses the poller", async () => {
  const s = fakeSession();
  s.replies["Page.getFrameTree"] = { frameTree: { frame: { id: "F" } } };
  s.replies["Page.createIsolatedWorld"] = { executionContextId: 7 };
  s.replies["Runtime.evaluate"] = { result: { value: [] } };
  const w = new DaemonInputWatcher({ agentLog: new FakeAgentInputLog(), bridge: fakeBridge(false), session: async () => s, recheckMs: 0 });
  assert.equal(w.mode(), "isolated-poll");
  await w.watch(1, "T");
  assert.ok(s.log.some((l) => l.method === "Page.addScriptToEvaluateOnNewDocument"));
  w.dispose();
  const forced = new DaemonInputWatcher({ agentLog: new FakeAgentInputLog(), bridge: fakeBridge(true), session: async () => s, mode: "isolated-poll" });
  assert.equal(forced.mode(), "isolated-poll");
});

test("ui: watcher — the extension going away mid-run switches watched tabs to polling, so a click still takes over", async () => {
  const s = fakeSession();
  s.replies["Page.getFrameTree"] = { frameTree: { frame: { id: "F" } } };
  s.replies["Page.createIsolatedWorld"] = { executionContextId: 7 };
  let queue = [];
  s.replies["Runtime.evaluate"] = (p) => (p.expression.startsWith("globalThis.__wwtIw ?") ? { result: { value: queue.splice(0) } } : { result: {} });
  let avail = true;
  const availL = new Set();
  const bridge = Object.assign(fakeBridge(true), { available: () => avail, onAvailability: (l) => (availL.add(l), () => availL.delete(l)) });
  const w = new DaemonInputWatcher({ agentLog: new FakeAgentInputLog(), bridge, session: async () => s, recheckMs: 0 });
  const got = [];
  w.on("userInput", (e) => got.push(e));
  await w.watch(1, "T");
  assert.equal(s.log.some((l) => l.method === "Page.addScriptToEvaluateOnNewDocument"), false, "content script mode: no poller yet");
  avail = false;
  availL.forEach((l) => l(false));
  await sleep(5);
  assert.ok(s.log.some((l) => l.method === "Page.addScriptToEvaluateOnNewDocument"), "the watched tab is polled now");
  queue = [{ type: "pointerdown", at: Date.now(), top: true, x: 10, y: 10, button: 0 }];
  await sleep(400);
  assert.equal(got.length, 1, "the person's click is seen without the extension");
  assert.equal(got[0].source, "isolated-poll");
  // back again: polling goes on (no gap), the content script is not counted twice
  avail = true;
  availL.forEach((l) => l(true));
  bridge.input({ targetId: "T", windowId: 9, frameId: 0, rec: { type: "pointerdown", at: Date.now(), top: true, x: 11, y: 11, button: 0 } });
  await sleep(5);
  assert.equal(got.length, 1);
  w.dispose();
  assert.equal(availL.size, 0, "listener removed on dispose");
});

test("ui: attachUi — toolbar toggles take/give back, user input takes over, wheel only notes scroll", async () => {
  const host = new FakeSdkHost();
  const sdk = (await import("@wwt/protocol/testing")).createFakeSdkRuntime(host, "c1");
  const sp = await sdk.createTaskSpace("demo");
  const space = host.get(sp.id);
  const targetId = space.targetIds[0];
  const log = new FakeAgentInputLog();
  const bridge = fakeBridge();
  const toolbar = new Set();
  bridge.onToolbarAction = (l) => (toolbar.add(l), () => toolbar.delete(l));
  bridge.onNotificationClick = () => () => {};
  const watcher = new DaemonInputWatcher({ agentLog: log, bridge, recheckMs: 0 });
  const states = [];
  const overlay = { setSpaceState: async (id, st, text) => void states.push([id, st, text]), forget() {} };
  const ui = attachUi({ registry: host, control: host, overlay, watcher, bridge });
  await sleep(5);
  assert.ok(watcher.isWatched(targetId));
  assert.deepEqual(states.at(-1).slice(0, 2), [sp.id, "agent"]);

  // wheel: no take-over
  bridge.input({ targetId, windowId: space.windowId, frameId: 0, rec: { type: "wheel", at: Date.now(), top: true } });
  await sleep(5);
  assert.equal(host.get(sp.id).ownership, "agent");

  // toolbar toggle → take over (window-button)
  toolbar.forEach((l) => l({ windowId: space.windowId, targetId, action: "toggle", at: Date.now() }));
  await sleep(5);
  assert.equal(host.get(sp.id).ownership, "agentDelegatedToUser");
  assert.equal(host.controlLog.at(-1).source, "window-button");
  assert.deepEqual(states.at(-1).slice(0, 2), [sp.id, "delegated"]);
  // toggle again → give back
  toolbar.forEach((l) => l({ windowId: space.windowId, action: "toggle", at: Date.now() }));
  await sleep(5);
  assert.equal(host.get(sp.id).ownership, "agent");
  assert.equal(host.controlLog.at(-1).source, "window-button");

  // user click → take over (window-input)
  bridge.input({ targetId, windowId: space.windowId, frameId: 0, rec: { type: "pointerdown", at: Date.now(), top: true, x: 3, y: 3, button: 0 } });
  await sleep(5);
  assert.equal(host.get(sp.id).ownership, "agentDelegatedToUser");
  assert.equal(host.controlLog.at(-1).source, "window-input");
  assert.ok(ui.lastUserInputAt(sp.id) > 0);
  ui.detach();
  assert.equal(badgeText().agent, "AI");
  assert.equal(badgeText().delegated, "나");
  assert.equal(badgeText("en").delegated, "You");
});

test("ui: guardScreenshots hides the overlay around SDK captures", async () => {
  const { guardScreenshots } = await import("../dist/ui/index.js");
  let h;
  const mux = { registerInterceptor: (m, fn) => ((h = [m, fn]), () => {}) };
  const order = [];
  const overlay = { suspend: async (t) => (order.push("hide:" + t), async () => order.push("show:" + t)) };
  guardScreenshots(mux, overlay);
  assert.equal(h[0], "Page.captureScreenshot");
  const ctx = { targetId: "T", command: { id: 1, method: "Page.captureScreenshot", params: { format: "png" }, sessionId: "S" }, forward: async (m, p, s) => (order.push(`fwd:${m}:${s}`), { data: "x" }) };
  assert.deepEqual(await h[1](ctx), { kind: "respond", result: { data: "x" } });
  assert.deepEqual(order, ["hide:T", "fwd:Page.captureScreenshot:S", "show:T"]);
  const bad = { ...ctx, forward: async () => { throw Object.assign(new Error("No target"), { code: -32000 }); } };
  assert.deepEqual(await h[1](bad), { kind: "error", code: -32000, message: "No target" });
  assert.equal(await h[1]({ ...ctx, targetId: undefined }), undefined);
});

test("ui: attachUi — standalone hand-off notification, click shows the window, agent tab actions ignored", async () => {
  const host = new FakeSdkHost();
  const sdk = (await import("@wwt/protocol/testing")).createFakeSdkRuntime(host, "c1");
  const sp = await sdk.createTaskSpace("demo");
  sdk.useTaskSpace(sp.id);
  const space = host.get(sp.id);
  const targetId = space.targetIds[0];
  const bridge = fakeBridge();
  const clicks = new Set();
  const calls = [];
  Object.assign(bridge, {
    onToolbarAction: () => () => {},
    onNotificationClick: (l) => (clicks.add(l), () => clicks.delete(l)),
    notify: async (id, title, msg) => void calls.push(["notify", id, title, msg]),
    clearNotification: async (id) => void calls.push(["clear", id]),
    showWindow: async (w, t) => void calls.push(["show", w, t]),
  });
  const watcher = new DaemonInputWatcher({ agentLog: new FakeAgentInputLog(), bridge, recheckMs: 0 });
  const overlay = { setSpaceState: async () => {}, forget() {} };
  let subscribed = false;
  const agentTabs = new Set();
  const ui = attachUi({ registry: host, control: host, overlay, watcher, bridge, hasHostSubscriber: () => subscribed, isAgentTabAction: (s, t) => agentTabs.has(t) });
  await sleep(5);
  await sdk.setAgentTaskState("로그인 필요: example.com");
  await sdk.handOffTaskSpace();
  await sleep(5);
  const n = calls.find((c) => c[0] === "notify");
  assert.ok(n, JSON.stringify(calls));
  assert.equal(n[1], sp.id);
  assert.match(n[3], /로그인 필요: example.com/);
  clicks.forEach((l) => l({ spaceId: sp.id, at: Date.now() }));
  await sleep(5);
  assert.deepEqual(calls.find((c) => c[0] === "show").slice(0, 2), ["show", space.windowId]);
  await host.giveBack(sp.id, "app");
  await sleep(5);
  assert.ok(calls.some((c) => c[0] === "clear" && c[1] === sp.id));
  // With an app subscribed, no OS notification.
  subscribed = true;
  calls.length = 0;
  await sdk.handOffTaskSpace();
  await sleep(5);
  assert.equal(calls.filter((c) => c[0] === "notify").length, 0);
  await host.giveBack(sp.id, "app");
  // The host marks its own tab action → no take-over.
  agentTabs.add(targetId);
  bridge.tab({ kind: "activated", targetId, windowId: space.windowId, at: Date.now() });
  await sleep(5);
  assert.equal(host.get(sp.id).ownership, "agent");
  agentTabs.clear();
  bridge.tab({ kind: "activated", targetId, windowId: space.windowId, at: Date.now() });
  await sleep(5);
  assert.equal(host.get(sp.id).ownership, "agentDelegatedToUser");
  ui.detach();
});

test("ui: guardScreenshots never bypasses the ownership gate or Space boundary", async () => {
  const { guardScreenshots } = await import("../dist/ui/index.js");
  let h;
  const mux = { registerInterceptor: (m, fn) => ((h = fn), () => {}) };
  const spaces = new Map([[1, { id: 1, ownership: "agent", targetIds: ["T"] }], [2, { id: 2, ownership: "agentDelegatedToUser", targetIds: ["U"] }]]);
  const registry = { get: (id) => spaces.get(id) };
  let fwd = 0;
  guardScreenshots(mux, { suspend: async () => async () => {} }, registry);
  const ctx = (spaceId, targetId) => ({ spaceId, targetId, command: { id: 1, method: "Page.captureScreenshot", params: {} }, forward: async () => (fwd++, { data: "x" }) });
  assert.equal(await h(ctx(2, "U")), undefined, "user in control → pass to gate");
  assert.equal(await h(ctx(1, "U")), undefined, "tab of another Space → pass to boundary");
  assert.equal(await h(ctx(undefined, "T")), undefined, "no Space selected → pass");
  assert.equal(fwd, 0);
  assert.equal((await h(ctx(1, "T"))).kind, "respond");
});

test("ui: filterRegistry limits list/get/events to one browser's Spaces", async () => {
  const { filterRegistry } = await import("../dist/ui/index.js");
  const host = new FakeSdkHost();
  const sdk = (await import("@wwt/protocol/testing")).createFakeSdkRuntime(host, "c1");
  const a = await sdk.createTaskSpace("a");
  const b = await sdk.createTaskSpace("b");
  const view = filterRegistry(host, (s) => s.id === a.id);
  assert.deepEqual(view.list().map((s) => s.id), [a.id]);
  assert.equal(view.get(b.id), undefined);
  const seen = [];
  view.events.on("control", (e) => seen.push(e.spaceId));
  await host.takeOver(b.id, "app");
  await host.takeOver(a.id, "app");
  assert.deepEqual(seen, [a.id]);
});

test("ui: attachUi meshes with the SdkHost (uiWiring external)", async () => {
  const { makeHost, connect } = await import("./sdk-host-helpers.mjs");
  const pageInput = fakeBridge();
  const watcher = new DaemonInputWatcher({ agentLog: new FakeAgentInputLog(), bridge: pageInput, recheckMs: 0 });
  const env = await makeHost({ host: { uiWiring: "external", inputWatcher: watcher, takeoverQuietMs: 50, takeoverMaxWaitMs: 200 } });
  const { host, bridge } = env;
  const states = [];
  const overlay = { setSpaceState: async (id, st, text) => void states.push([id, st, text]), forget() {} };
  const ui = attachUi({
    registry: host.store,
    control: host.ownership,
    overlay,
    watcher,
    bridge,
    isAgentTabAction: (s, t) => host.ownership.isAgentTabAction(s, t),
    hasHostSubscriber: () => false,
  });
  const sdk = connect(host, "agent");
  const ref = await sdk.createTaskSpace("mesh");
  sdk.useTaskSpace(ref.id);
  await sleep(10);
  const space = () => host.store.get(ref.id);
  const targetId = space().targetIds[0];
  assert.ok(watcher.isWatched(targetId), "attachUi watches the host's tabs");
  assert.deepEqual(states.at(-1).slice(0, 2), [ref.id, "agent"]);
  // user click → take-over through the host's SpaceControl
  pageInput.input({ targetId, windowId: space().windowId, frameId: 0, rec: { type: "pointerdown", at: Date.now(), top: true, x: 1, y: 1, button: 0 } });
  await sleep(10);
  assert.equal(space().ownership, "agentDelegatedToUser");
  assert.equal(states.at(-1)[1], "delegated");
  // toolbar toggle (FakeExtensionBridge) → give back, then take over; source window-button
  const controls = [];
  host.store.events.on("control", (e) => controls.push(e));
  bridge.pressToolbar({ windowId: space().windowId, action: "toggle", at: Date.now() });
  await sleep(10);
  assert.equal(space().ownership, "agent");
  bridge.pressToolbar({ windowId: space().windowId, action: "toggle", at: Date.now() });
  await sleep(10);
  assert.equal(space().ownership, "agentDelegatedToUser");
  assert.deepEqual(controls.map((e) => e.source), ["window-button", "window-button"]);
  await host.ownership.giveBack(ref.id, "app");
  // agent creates a tab: the extension's "created" event is the agent's, not the user's
  const t2 = (await sdk.createTab("https://example.test/2")).targetId;
  pageInput.tab({ kind: "created", targetId: t2, windowId: space().windowId, at: Date.now() });
  pageInput.tab({ kind: "activated", targetId: t2, windowId: space().windowId, at: Date.now() });
  await sleep(10);
  assert.equal(space().ownership, "agent", "agent tab actions ignored");
  await sleep(10);
  assert.ok(watcher.isWatched(t2), "new tab watched via tabsChanged");
  // standalone hand-off → notification through the real host's handOff
  await sdk.setAgentTaskState("로그인 필요");
  await sdk.handOffTaskSpace();
  await sleep(10);
  assert.match(bridge.notifications.get(ref.id)?.message ?? "", /로그인 필요/);
  ui.detach();
  await host.dispose();
});

test("ui: createUi then SdkHost then ui.attach (composition order)", async () => {
  const { makeHost, connect, teachChrome } = await import("./sdk-host-helpers.mjs");
  const { createUi } = await import("../dist/ui/index.js");
  const { FakeChrome, FakeMux } = await import("@wwt/protocol/testing");
  const chrome = teachChrome(new FakeChrome());
  const mux = new FakeMux(chrome);
  const ui = await createUi({ mux, agentLog: new FakeAgentInputLog() }); // no extension: polling fallback
  assert.equal(ui.attachment, undefined);
  assert.equal(ui.watcher.mode(), "isolated-poll");
  const env = await makeHost({ chrome, mux, bridge: false, host: { uiWiring: "external", overlay: ui.overlay, inputWatcher: ui.watcher } });
  const a = ui.attach({ registry: env.host.store, control: env.host.ownership, spaceFilter: (s) => s.profileId === "default", isAgentTabAction: (s, t) => env.host.ownership.isAgentTabAction(s, t) });
  assert.equal(ui.attachment, a);
  assert.throws(() => ui.attach({ registry: env.host.store, control: env.host.ownership }), /already attached/);
  const sdk = connect(env.host, "agent");
  const ref = await sdk.createTaskSpace("late");
  await sleep(20);
  const t = env.host.store.get(ref.id).targetIds[0];
  assert.ok(ui.watcher.isWatched(t));
  assert.equal(ui.overlay.stateOf(t), "agent");
  await ui.dispose();
  await env.host.dispose();
});

test("ui: async page events (wheel, paste) and key-name mismatches match the agent", () => {
  // wheel: Chrome acks mouseWheel before the page's wheel event fires
  const wheel = [{ targetId: "T", kind: "wheel", type: "mouseWheel", x: 5, y: 5, sentAt: 1000, ackAt: 1002, synthesized: true }];
  assert.ok(findAgentMatch({ type: "wheel", at: 1500, top: true, x: 5, y: 5 }, wheel));
  assert.equal(findAgentMatch({ type: "wheel", at: 2100, top: true }, wheel), undefined);
  // paste: native paste shortcut, clipboard read is async
  const keys = [
    { targetId: "T", kind: "key", type: "rawKeyDown", key: "Control", code: "ControlLeft", sentAt: 1000, ackAt: 1001, synthesized: false },
    { targetId: "T", kind: "key", type: "keyDown", key: "v", code: "KeyV", sentAt: 1050, ackAt: 1052, synthesized: false },
  ];
  assert.ok(findAgentMatch({ type: "paste", at: 1700, top: true }, keys));
  // key name differs (SDK "a" with Shift → DOM "A"), no code
  const shifted = [{ targetId: "T", kind: "key", type: "keyDown", key: "a", sentAt: 1000, ackAt: 1003, synthesized: false }];
  assert.ok(findAgentMatch({ type: "keydown", at: 1002, top: true, key: "A", code: "KeyA" }, shifted));
  // but a key well after the strict window is still the user's
  assert.equal(findAgentMatch({ type: "keydown", at: 1200, top: true, key: "A", code: "KeyA" }, shifted), undefined);
  // a named key (the user's ArrowDown) inside the window of an agent's printable keystroke is the user's
  assert.equal(findAgentMatch({ type: "keydown", at: 1002, top: true, key: "ArrowDown", code: "ArrowDown" }, shifted), undefined);
  assert.ok(findAgentMatch({ type: "keydown", at: 1002, top: true, key: "Unidentified", code: "" }, shifted), "unknown key name: still the agent");
  const named = [{ targetId: "T", kind: "key", type: "keyDown", key: "Enter", sentAt: 1000, ackAt: 1003, synthesized: false }];
  assert.ok(findAgentMatch({ type: "keydown", at: 1002, top: true, key: "NumpadEnter", code: "NumpadEnter" }, named), "agent named key: lenient as before");
  // and a click is never explained by a key
  assert.equal(findAgentMatch({ type: "pointerdown", at: 1002, top: true, x: 1, y: 1, button: 0 }, shifted), undefined);
});

test("ui: the extension's created/activated events for a new Space's first tab are not a take-over", async () => {
  const { makeHost, connect } = await import("./sdk-host-helpers.mjs");
  const pageInput = fakeBridge();
  const watcher = new DaemonInputWatcher({ agentLog: new FakeAgentInputLog(), bridge: pageInput, recheckMs: 0 });
  const env = await makeHost({ host: { uiWiring: "external", inputWatcher: watcher } });
  const { host, bridge } = env;
  const ui = attachUi({
    registry: host.store,
    control: host.ownership,
    overlay: { setSpaceState: async () => {}, forget() {} },
    watcher,
    bridge,
    isAgentTabAction: (s, t) => host.ownership.isAgentTabAction(s, t),
    hasHostSubscriber: () => false,
  });
  const sdk = connect(host, "agent");
  const ref = await sdk.createTaskSpace("first-tab");
  const space = () => host.store.get(ref.id);
  const targetId = space().targetIds[0];
  // Chrome 157 + extension: these arrive right after the daemon's Target.createTarget(newWindow)
  pageInput.tab({ kind: "created", targetId, windowId: space().windowId, at: Date.now() });
  pageInput.tab({ kind: "activated", targetId, windowId: space().windowId, at: Date.now() });
  await sleep(10);
  assert.equal(space().ownership, "agent");
  ui.detach();
  await host.dispose();
});

test("ui: rich style — layer state follows ownership, bar buttons, hover arming, Overlay frame off", async () => {
  const host = new FakeSdkHost();
  const sdk = (await import("@wwt/protocol/testing")).createFakeSdkRuntime(host, "c1");
  const sp = await sdk.createTaskSpace("가격 비교");
  sdk.useTaskSpace(sp.id);
  const targetId = host.get(sp.id).targetIds[0];
  const log = new FakeAgentInputLog();
  const pageInput = fakeBridge();
  const layerCalls = [];
  const actionL = new Set();
  const hoverL = new Set();
  Object.assign(pageInput, {
    onToolbarAction: () => () => {},
    onNotificationClick: () => () => {},
    notify: async () => {},
    clearNotification: async () => {},
    layer: async (t, st) => (layerCalls.push([t, st]), true),
    onLayerAction: (l) => (actionL.add(l), () => actionL.delete(l)),
    onLayerHover: (l) => (hoverL.add(l), () => hoverL.delete(l)),
  });
  const watcher = new DaemonInputWatcher({ agentLog: log, bridge: pageInput, recheckMs: 0 });
  const frames = [];
  const layerCursor = [];
  const overlay = { setSpaceState: async () => {}, forget() {}, setFrame: (t, on) => frames.push([t, on]), setLayerCursor: (on) => layerCursor.push(on) };
  const stops = [];
  const ui = attachUi({ registry: host, control: host, overlay, watcher, bridge: pageInput, uiStyle: "rich", lang: "en", stop: (id) => void stops.push(id) });
  await sleep(5);
  assert.deepEqual(layerCalls.at(-1), [targetId, { mode: "agent", title: "가격 비교", label: "", lang: "en", bar: true, attention: false, grid: false, cursor: true }]);
  assert.deepEqual(layerCursor, [true], "rich: the layer draws the cursor, the Overlay arrow only where the layer is missing");
  assert.deepEqual(frames.at(-1), [targetId, false], "Overlay frame off where the layer shows");
  await sdk.setAgentTaskState("example.com 탐색 중");
  await sleep(5);
  assert.equal(layerCalls.at(-1)[1].label, "example.com 탐색 중");
  // hover: agent pointer → not armed; user pointer → armed
  const now = Date.now();
  const rec = log.append({ targetId, kind: "mouse", type: "mouseMoved", x: 500, y: 600, sentAt: now, synthesized: true });
  log.ack(rec, now + 1);
  const n = layerCalls.length;
  hoverL.forEach((l) => l({ targetId, x: 500, y: 600, hoverAt: now + 1 }));
  await sleep(5);
  assert.equal(layerCalls.length, n, "agent pointer does not arm the bar");
  hoverL.forEach((l) => l({ targetId, x: 300, y: 610, hoverAt: now + 1 }));
  await sleep(5);
  assert.ok(layerCalls.at(-1)[1].armedUntil > Date.now(), "user pointer arms the bar");
  // buttons
  actionL.forEach((l) => l({ action: "takeOver", targetId, windowId: 1, at: Date.now() }));
  await sleep(5);
  assert.equal(host.get(sp.id).ownership, "agentDelegatedToUser");
  assert.equal(host.controlLog.at(-1).source, "window-button");
  assert.equal(layerCalls.at(-1)[1].mode, "user", "glow off, bar shows give back");
  actionL.forEach((l) => l({ action: "giveBack", targetId, windowId: 1, at: Date.now() }));
  await sleep(5);
  assert.equal(host.get(sp.id).ownership, "agent");
  actionL.forEach((l) => l({ action: "stop", targetId, windowId: 1, at: Date.now() }));
  await sleep(5);
  assert.deepEqual(stops, [sp.id]);
  assert.equal(host.get(sp.id).ownership, "agentDelegatedToUser", "stop also hands control to the user");
  ui.detach();
});

test("ui: rich — Overlay frame off by default, follows the newest layer answer and the extension's after-navigation report (36-blue-frame)", async () => {
  const host = new FakeSdkHost();
  const sdk = (await import("@wwt/protocol/testing")).createFakeSdkRuntime(host, "c1");
  const sp = await sdk.createTaskSpace("나라장터");
  sdk.useTaskSpace(sp.id);
  const targetId = host.get(sp.id).targetIds[0];
  const pageInput = fakeBridge();
  // Answers are controlled by the test: `shows` is what the page allows now; `delay` holds an answer back.
  let shows = false;
  const pending = [];
  const nav = new Set();
  Object.assign(pageInput, {
    onLayerShown: (l) => (nav.add(l), () => nav.delete(l)),
    onToolbarAction: () => () => {},
    onNotificationClick: () => () => {},
    notify: async () => {},
    clearNotification: async () => {},
    layer: (t, st) => {
      const answer = shows;
      return new Promise((resolve) => pending.push(() => resolve(answer)));
    },
  });
  const flush = async () => {
    while (pending.length) pending.shift()();
    await sleep(2);
  };
  const watcher = new DaemonInputWatcher({ agentLog: new FakeAgentInputLog(), bridge: pageInput, recheckMs: 0 });
  const frames = [];
  const defaults = [];
  const pageNav = new Set();
  const overlay = {
    setSpaceState: async () => {},
    forget() {},
    setFrame: (t, on) => frames.push([t, on]),
    setLayerCursor() {},
    setFrameDefault: (on) => defaults.push(on),
    onNavigated: (l) => (pageNav.add(l), () => pageNav.delete(l)),
  };
  const ui = attachUi({ registry: host, control: host, overlay, watcher, bridge: pageInput, uiStyle: "rich" });
  assert.deepEqual(defaults, [false], "rich with the extension: no frame until the layer says it cannot show");
  await sleep(2);
  // New tab (about:blank): the layer cannot show → fallback frame on.
  await flush();
  assert.deepEqual(frames.at(-1), [targetId, true]);
  // Two requests in flight; the older one ("cannot show", from before the navigation) answers last: ignored.
  shows = false;
  await sdk.setAgentTaskState("a");
  await sleep(2);
  const older = pending.shift();
  const calls = pending.length;
  nav.forEach((l) => l({ targetId, ok: true, at: Date.now() })); // navigated to a normal page; the extension re-pushed it
  assert.equal(pending.length, calls, "no call of the daemon's own on a navigation");
  assert.deepEqual(frames.at(-1), [targetId, false], "frame off where the layer shows");
  older();
  await sleep(2);
  assert.deepEqual(frames.at(-1), [targetId, false], "an older answer does not turn the frame back on");
  // Navigated to a page the layer cannot reach: the frame comes back.
  nav.forEach((l) => l({ targetId, ok: false, at: Date.now() }));
  assert.deepEqual(frames.at(-1), [targetId, true]);
  // A new page sets the frame by its URL at once (the extension's report may be seconds late).
  pageNav.forEach((l) => l(targetId, "https://www.shop.example/"));
  assert.deepEqual(frames.at(-1), [targetId, false], "https page: frame off before any answer");
  const old = pending.length;
  pageNav.forEach((l) => l(targetId, "chrome://newtab/"));
  assert.deepEqual(frames.at(-1), [targetId, true], "chrome:// page: fallback frame on");
  assert.equal(pending.length, old, "no extension call on a navigation");
  pageNav.forEach((l) => l(targetId, "https://www.shop.example/"));
  // An unanswered call (slow worker) leaves the frame as it is.
  nav.forEach((l) => l({ targetId, ok: true, at: Date.now() }));
  pageInput.layer = () => Promise.reject(new Error("companion extension did not answer within 5000 ms"));
  await sdk.setAgentTaskState("c");
  await sleep(5);
  assert.deepEqual(frames.at(-1), [targetId, false]);
  ui.detach();
  assert.equal(nav.size, 0, "listener removed on detach");
  assert.equal(pageNav.size, 0);
});

/** Rich attach with a layer whose answers the test holds (`pending`), for the fallback-frame tests. */
async function richRig({ confirmMs = 30 } = {}) {
  const host = new FakeSdkHost();
  const sdk = (await import("@wwt/protocol/testing")).createFakeSdkRuntime(host, "c1");
  const sp = await sdk.createTaskSpace("나라장터");
  sdk.useTaskSpace(sp.id);
  const targetId = host.get(sp.id).targetIds[0];
  const bridge = fakeBridge();
  let avail = true;
  const availL = new Set();
  const nav = new Set();
  const pending = [];
  const r = { shows: true, mode: "hold" };
  Object.assign(bridge, {
    available: () => avail,
    onAvailability: (l) => (availL.add(l), () => availL.delete(l)),
    onLayerShown: (l) => (nav.add(l), () => nav.delete(l)),
    onToolbarAction: () => () => {},
    onNotificationClick: () => () => {},
    notify: async () => {},
    clearNotification: async () => {},
    layer: () => {
      if (r.mode === "reject") return Promise.reject(new Error("companion extension did not answer within 5000 ms"));
      const answer = r.shows;
      return new Promise((resolve) => pending.push(() => resolve(answer)));
    },
  });
  const watcher = new DaemonInputWatcher({ agentLog: new FakeAgentInputLog(), bridge, recheckMs: 0 });
  const frames = [];
  const defaults = [];
  const pageNav = new Set();
  const overlay = {
    setSpaceState: async () => {},
    forget() {},
    setFrame: (t, on) => frames.push([t, on]),
    setLayerCursor() {},
    setFrameDefault: (on) => defaults.push(on),
    onNavigated: (l) => (pageNav.add(l), () => pageNav.delete(l)),
  };
  const ui = attachUi({ registry: host, control: host, overlay, watcher, bridge, uiStyle: "rich", layerConfirmMs: confirmMs });
  const answerAll = async () => {
    while (pending.length) pending.shift()();
    await sleep(2);
  };
  const setAvail = (up) => ((avail = up), availL.forEach((l) => l(up)));
  return { host, sdk, sp, targetId, bridge, r, pending, nav, pageNav, frames, defaults, ui, answerAll, setAvail, frameOf: () => frames.filter((f) => f[0] === targetId).at(-1)?.[1] };
}

test("ui: rich — a layer that never answers gets the fallback frame after layerConfirmMs; a later 'shows' takes it off", async () => {
  const x = await richRig({ confirmMs: 30 });
  await sleep(5);
  assert.equal(x.frameOf(), undefined, "no frame yet: the layer may still answer");
  await sleep(50);
  assert.equal(x.frameOf(), true, "nothing heard from the layer: the frame shows the agent is in control");
  await x.answerAll();
  assert.equal(x.frameOf(), false, "the layer shows after all: frame off");
  x.ui.detach();
});

test("ui: rich — an unanswered layer call (worker timeout, failed injection) on a page where it never showed puts the frame on at once", async () => {
  const x = await richRig({ confirmMs: 10_000 });
  x.r.mode = "reject";
  await x.sdk.setAgentTaskState("a");
  await sleep(5);
  assert.equal(x.frameOf(), true);
  x.ui.detach();
});

test("ui: rich — after a navigation, no word from the extension within layerConfirmMs brings the frame back", async () => {
  const x = await richRig({ confirmMs: 30 });
  await x.answerAll();
  assert.equal(x.frameOf(), false);
  x.pageNav.forEach((l) => l(x.targetId, "https://www.shop.example/"));
  assert.equal(x.frameOf(), false, "https page: off at once");
  await sleep(60);
  assert.equal(x.frameOf(), true, "the layer did not come back on the new page: frame on");
  x.nav.forEach((l) => l({ targetId: x.targetId, ok: true, at: Date.now() }));
  assert.equal(x.frameOf(), false);
  // the report in time: the frame stays off
  x.pageNav.forEach((l) => l(x.targetId, "https://www.shop.example/next"));
  x.nav.forEach((l) => l({ targetId: x.targetId, ok: true, at: Date.now() }));
  await sleep(60);
  assert.equal(x.frameOf(), false, "confirmed: no fallback");
  x.ui.detach();
});

test("ui: rich — the extension going away puts the frame on every agent tab and on new tabs; back again, the layer takes it off", async () => {
  const x = await richRig({ confirmMs: 10_000 });
  await x.answerAll();
  assert.equal(x.frameOf(), false);
  x.setAvail(false);
  assert.equal(x.frameOf(), true, "layers left in pages cannot stop the agent any more: frame on");
  assert.equal(x.defaults.at(-1), true, "new tabs draw the frame at once");
  x.setAvail(true);
  assert.equal(x.defaults.at(-1), false);
  await x.answerAll();
  assert.equal(x.frameOf(), false, "repainted layer shows: frame off");
  x.ui.detach();
});

test("ui: rich — extension turned on after attach: frames stay on (default) until its layer shows, then off", async () => {
  const host = new FakeSdkHost();
  const sdk = (await import("@wwt/protocol/testing")).createFakeSdkRuntime(host, "c1");
  const sp = await sdk.createTaskSpace("late");
  sdk.useTaskSpace(sp.id);
  const targetId = host.get(sp.id).targetIds[0];
  let avail = false;
  const availL = new Set();
  const bridge = fakeBridge();
  Object.assign(bridge, {
    available: () => avail,
    onAvailability: (l) => (availL.add(l), () => availL.delete(l)),
    onToolbarAction: () => () => {},
    onNotificationClick: () => () => {},
    notify: async () => {},
    clearNotification: async () => {},
    layer: async () => true,
  });
  const watcher = new DaemonInputWatcher({ agentLog: new FakeAgentInputLog(), bridge, recheckMs: 0 });
  const frames = [];
  const defaults = [];
  const overlay = { setSpaceState: async () => {}, forget() {}, setFrame: (t, on) => frames.push([t, on]), setLayerCursor() {}, setFrameDefault: (on) => defaults.push(on) };
  const ui = attachUi({ registry: host, control: host, overlay, watcher, bridge, uiStyle: "rich", layerConfirmMs: 20 });
  await sleep(40);
  assert.deepEqual(defaults, [], "no extension at attach: the Overlay frame keeps its default (on)");
  assert.equal(frames.filter((f) => f[1] === false).length, 0, "never turned off while no layer shows");
  avail = true;
  availL.forEach((l) => l(true));
  await sleep(5);
  assert.deepEqual(frames.at(-1), [targetId, false], "the late extension's layer shows: frame off");
  ui.detach();
});

test("ui: layerCanScript — http(s) pages but the Web Store", () => {
  for (const u of ["https://www.shop.example/", "http://127.0.0.1:8080/a#x", "https://example.com/doc.pdf"]) assert.equal(layerCanScript(u), true, u);
  for (const u of ["about:blank", "chrome://newtab/", "chrome-extension://abc/popup.html", "file:///C:/a.html", "data:text/html,x", "devtools://devtools/x", "https://chromewebstore.google.com/detail/x", "https://chrome.google.com/webstore/x", "", "nonsense"])
    assert.equal(layerCanScript(u), false, u);
});

test("ui: quiet style keeps the frame default and does not listen to layer reports", async () => {
  const host = new FakeSdkHost();
  const sdk = (await import("@wwt/protocol/testing")).createFakeSdkRuntime(host, "c1");
  await sdk.createTaskSpace("q");
  const pageInput = fakeBridge();
  Object.assign(pageInput, { onToolbarAction: () => () => {}, onNotificationClick: () => () => {}, notify: async () => {}, clearNotification: async () => {}, layer: async () => true });
  const watcher = new DaemonInputWatcher({ agentLog: new FakeAgentInputLog(), bridge: pageInput, recheckMs: 0 });
  const calls = [];
  Object.assign(pageInput, { onLayerShown: () => (calls.push("nav"), () => {}) });
  const overlay = { setSpaceState: async () => {}, forget() {}, setFrame: () => calls.push("setFrame"), setFrameDefault: () => calls.push("default") };
  const ui = attachUi({ registry: host, control: host, overlay, watcher, bridge: pageInput });
  await sleep(5);
  assert.deepEqual(calls, []);
  ui.detach();
});

test("ui: the person's tabs get no layer, no overlay; one painted before it was known as theirs is cleared once", async () => {
  const host = new FakeSdkHost();
  const sdk = (await import("@wwt/protocol/testing")).createFakeSdkRuntime(host, "c1");
  const sp = await sdk.createTaskSpace("작업");
  sdk.useTaskSpace(sp.id);
  const agentTab = host.get(sp.id).targetIds[0];
  const pageInput = fakeBridge();
  const layerCalls = [];
  Object.assign(pageInput, { onToolbarAction: () => () => {}, onNotificationClick: () => () => {}, notify: async () => {}, clearNotification: async () => {}, layer: async (t, st) => (layerCalls.push([t, st]), true), onLayerAction: () => () => {}, onLayerHover: () => () => {} });
  const watcher = new DaemonInputWatcher({ agentLog: new FakeAgentInputLog(), bridge: pageInput, recheckMs: 0 });
  const forgotten = [];
  const overlay = { setSpaceState: async () => {}, forget: (t) => forgotten.push(t), setFrame() {}, setLayerCursor() {} };
  const mine = new Set();
  const ui = attachUi({ registry: host, control: host, overlay, watcher, bridge: pageInput, uiStyle: "rich", lang: "en", isUserTab: (s, t) => mine.has(t) });
  await sleep(5);
  const { targetId: personTab } = await sdk.createTab("https://person.example/");
  await sleep(10);
  assert.ok(layerCalls.some(([t, st]) => t === personTab && st.mode === "agent"), "before it is known as theirs it is painted like any tab of the window");
  mine.add(personTab);
  layerCalls.length = 0;
  ui.refresh(sp.id);
  await sleep(10);
  assert.deepEqual(layerCalls.filter(([t]) => t === personTab), [[personTab, { mode: "hidden" }]], "its layer is removed, once");
  assert.ok(forgotten.includes(personTab), "and the overlay forgets it");
  assert.ok(layerCalls.some(([t, st]) => t === agentTab && st.mode === "agent"), "the agent's tab keeps its layer");
  layerCalls.length = 0;
  ui.refresh(sp.id);
  await sleep(10);
  assert.equal(layerCalls.filter(([t]) => t === personTab).length, 0, "not sent again on every refresh");
  // a control change repaints the agent's tab only
  await sdk.handOffTaskSpace();
  await sleep(10);
  assert.ok(layerCalls.some(([t, st]) => t === agentTab && st.mode === "user"));
  assert.equal(layerCalls.filter(([t]) => t === personTab).length, 0, "the person's tab never gets the bar");
  ui.detach();
});

test("ui: quiet style (default) never sends a layer state", async () => {
  const host = new FakeSdkHost();
  const sdk = (await import("@wwt/protocol/testing")).createFakeSdkRuntime(host, "c1");
  await sdk.createTaskSpace("q");
  const pageInput = fakeBridge();
  let layerCalls = 0;
  Object.assign(pageInput, { onToolbarAction: () => () => {}, onNotificationClick: () => () => {}, layer: async () => (layerCalls++, true), onLayerAction: () => () => {}, onLayerHover: () => () => {} });
  const watcher = new DaemonInputWatcher({ agentLog: new FakeAgentInputLog(), bridge: pageInput, recheckMs: 0 });
  const layerCursor = [];
  const ui = attachUi({ registry: host, control: host, overlay: { setSpaceState: async () => {}, forget() {}, setLayerCursor: (on) => layerCursor.push(on) }, watcher, bridge: pageInput });
  await sleep(5);
  assert.equal(layerCalls, 0);
  assert.deepEqual(layerCursor, [], "quiet: the Overlay arrow stays as it was");
  ui.detach();
});

test("ui: toolbar panel (quiet style) — status pushed per window, stop and explicit take over/give back", async () => {
  const host = new FakeSdkHost();
  const sdk = (await import("@wwt/protocol/testing")).createFakeSdkRuntime(host, "c1");
  const sp = await sdk.createTaskSpace("패널");
  sdk.useTaskSpace(sp.id);
  const space = () => host.get(sp.id);
  const targetId = space().targetIds[0];
  const pageInput = fakeBridge();
  const statuses = [];
  const toolbar = new Set();
  const actions = new Set();
  Object.assign(pageInput, {
    onToolbarAction: (l) => (toolbar.add(l), () => toolbar.delete(l)),
    onNotificationClick: () => () => {},
    clearNotification: async () => {},
    notify: async () => {},
    setStatus: async (w, info) => void statuses.push([w, info]),
    onLayerAction: (l) => (actions.add(l), () => actions.delete(l)),
  });
  const watcher = new DaemonInputWatcher({ agentLog: new FakeAgentInputLog(), bridge: pageInput, recheckMs: 0 });
  const stops = [];
  const ui = attachUi({ registry: host, control: host, overlay: { setSpaceState: async () => {}, forget() {} }, watcher, bridge: pageInput, stop: (id) => void stops.push(id) });
  await sleep(5);
  assert.deepEqual(statuses.at(-1), [space().windowId, { mode: "agent", title: "패널", label: "", lang: "ko", attention: false }]);
  toolbar.forEach((l) => l({ windowId: space().windowId, targetId, action: "giveBack", at: Date.now() }));
  await sleep(5);
  assert.equal(space().ownership, "agent", "explicit give back while the agent has control changes nothing");
  toolbar.forEach((l) => l({ windowId: space().windowId, targetId, action: "takeOver", at: Date.now() }));
  await sleep(5);
  assert.equal(space().ownership, "agentDelegatedToUser");
  assert.equal(statuses.at(-1)[1].mode, "user");
  toolbar.forEach((l) => l({ windowId: space().windowId, targetId, action: "giveBack", at: Date.now() }));
  await sleep(5);
  assert.equal(space().ownership, "agent");
  actions.forEach((l) => l({ action: "stop", targetId, windowId: space().windowId, at: Date.now() }));
  await sleep(5);
  assert.deepEqual(stops, [sp.id]);
  assert.equal(space().ownership, "agentDelegatedToUser");
  ui.detach();
});

test("ui: toolbar icon state — AI card front / person front / attention after the agent's hand-off / idle when done", async () => {
  const host = new FakeSdkHost();
  const sdk = (await import("@wwt/protocol/testing")).createFakeSdkRuntime(host, "c1");
  const sp = await sdk.createTaskSpace("아이콘");
  sdk.useTaskSpace(sp.id);
  const w = host.get(sp.id).windowId;
  const icons = [];
  const badges = [];
  const statuses = [];
  const pageInput = fakeBridge();
  Object.assign(pageInput, {
    onToolbarAction: () => () => {},
    onNotificationClick: () => () => {},
    notify: async () => {},
    clearNotification: async () => {},
    setIconState: async (win, st) => void icons.push([win, st]),
    setBadge: async (win, text) => void badges.push(text),
    setTitle: async () => {},
    setStatus: async (win, info) => void statuses.push(info),
  });
  const watcher = new DaemonInputWatcher({ agentLog: new FakeAgentInputLog(), bridge: pageInput, recheckMs: 0 });
  const ui = attachUi({ registry: host, control: host, overlay: { setSpaceState: async () => {}, forget() {} }, watcher, bridge: pageInput });
  await sleep(5);
  assert.deepEqual(icons.at(-1), [w, "agent"]);
  assert.equal(badges.at(-1), "", "badge empty: the icon carries the state");
  await host.takeOver(sp.id, "app");
  await sleep(5);
  assert.equal(icons.at(-1)[1], "user");
  await host.giveBack(sp.id, "app");
  await sdk.handOffTaskSpace(); // the agent asks for help
  await sleep(5);
  assert.equal(icons.at(-1)[1], "attention");
  assert.equal(badges.at(-1), "!");
  assert.equal(statuses.at(-1).attention, true);
  await host.giveBack(sp.id, "app");
  await sleep(5);
  assert.equal(icons.at(-1)[1], "agent");
  assert.equal(badges.at(-1), "");
  await sdk.completeTaskSpace();
  await sleep(5);
  assert.equal(icons.at(-1)[1], "idle");
  ui.detach();
});

test("ui: rich style with grid — the layer state carries grid: true only when asked", async () => {
  const host = new FakeSdkHost();
  const sdk = (await import("@wwt/protocol/testing")).createFakeSdkRuntime(host, "c1");
  const sp = await sdk.createTaskSpace("격자");
  sdk.useTaskSpace(sp.id);
  const targetId = host.get(sp.id).targetIds[0];
  const pageInput = fakeBridge();
  const layerCalls = [];
  Object.assign(pageInput, {
    onToolbarAction: () => () => {},
    onNotificationClick: () => () => {},
    notify: async () => {},
    clearNotification: async () => {},
    layer: async (t, st) => (layerCalls.push([t, st]), true),
    onLayerAction: () => () => {},
    onLayerHover: () => () => {},
  });
  const watcher = new DaemonInputWatcher({ agentLog: new FakeAgentInputLog(), bridge: pageInput, recheckMs: 0 });
  const overlay = { setSpaceState: async () => {}, forget() {}, setFrame() {} };
  const ui = attachUi({ registry: host, control: host, overlay, watcher, bridge: pageInput, uiStyle: "rich", grid: true });
  await sleep(5);
  assert.equal(layerCalls.at(-1)[0], targetId);
  assert.equal(layerCalls.at(-1)[1].grid, true);
  ui.detach();
  watcher.dispose();
});

test("ui: rich style grid option — only true turns it on; anything else is off", async () => {
  for (const [given, want] of [[true, true], ["edge", false], ["x", false], [undefined, false]]) {
    const host = new FakeSdkHost();
    const sdk = (await import("@wwt/protocol/testing")).createFakeSdkRuntime(host, "c1");
    const sp = await sdk.createTaskSpace("격자");
    sdk.useTaskSpace(sp.id);
    const pageInput = fakeBridge();
    const layerCalls = [];
    Object.assign(pageInput, {
      onToolbarAction: () => () => {}, onNotificationClick: () => () => {}, notify: async () => {}, clearNotification: async () => {},
      layer: async (t, st) => (layerCalls.push([t, st]), true), onLayerAction: () => () => {}, onLayerHover: () => () => {},
    });
    const watcher = new DaemonInputWatcher({ agentLog: new FakeAgentInputLog(), bridge: pageInput, recheckMs: 0 });
    const ui = attachUi({ registry: host, control: host, overlay: { setSpaceState: async () => {}, forget() {}, setFrame() {} }, watcher, bridge: pageInput, uiStyle: "rich", grid: given });
    await sleep(5);
    assert.equal(layerCalls.at(-1)[1].grid, want, String(given));
    ui.detach();
    watcher.dispose();
  }
});

test("ui: the 307 edge options reach the layer state only when given (the layer's defaults: cloud, ripple on; dots 2 with busy-page drawing as the option)", async () => {
  const ALL = { edge: "none", edgeLevel: 3, ripple: false, edgeAdapt: false, cloudLook: "plain" };
  for (const [given, want] of [[{}, {}], [ALL, ALL], [{ edge: "dots" }, { edge: "dots" }], [{ cloudLook: "ab" }, { cloudLook: "ab" }]]) {
    const host = new FakeSdkHost();
    const sdk = (await import("@wwt/protocol/testing")).createFakeSdkRuntime(host, "c1");
    const sp = await sdk.createTaskSpace("격자");
    sdk.useTaskSpace(sp.id);
    const pageInput = fakeBridge();
    const layerCalls = [];
    Object.assign(pageInput, {
      onToolbarAction: () => () => {}, onNotificationClick: () => () => {}, notify: async () => {}, clearNotification: async () => {},
      layer: async (t, st) => (layerCalls.push([t, st]), true), onLayerAction: () => () => {}, onLayerHover: () => () => {},
    });
    const watcher = new DaemonInputWatcher({ agentLog: new FakeAgentInputLog(), bridge: pageInput, recheckMs: 0 });
    const ui = attachUi({ registry: host, control: host, overlay: { setSpaceState: async () => {}, forget() {}, setFrame() {} }, watcher, bridge: pageInput, uiStyle: "rich", ...given });
    await sleep(5);
    const st = layerCalls.at(-1)[1];
    assert.deepEqual(Object.fromEntries(["edge", "edgeLevel", "ripple", "edgeAdapt", "cloudLook"].filter((k) => k in st).map((k) => [k, st[k]])), want, JSON.stringify(given));
    ui.detach();
    watcher.dispose();
  }
});

test("ui: hideForCapture hides the rich layer of a tab and restores it; no-op in quiet style", async () => {
  const { createUi } = await import("../dist/ui/index.js");
  const { FakeChrome, FakeMux } = await import("@wwt/protocol/testing");
  for (const [style, want] of [["rich", ["T1:true", "T1:false"]], ["quiet", []]]) {
    const mux = new FakeMux(new FakeChrome());
    const calls = [];
    const bridge = Object.assign(fakeBridge(), {
      available: () => true,
      setActionLog() {},
      onToolbarAction: () => () => {}, onNotificationClick: () => () => {}, notify: async () => {}, clearNotification: async () => {},
      layer: async () => true, onLayerAction: () => () => {}, onLayerHover: () => () => {},
      layerSuspend: async (t, on) => (calls.push(`${t}:${on}`), true),
    });
    const ui = await createUi({ mux, agentLog: new FakeAgentInputLog(), bridge });
    const host = new FakeSdkHost();
    ui.attach({ registry: host, control: host, uiStyle: style });
    const restore = await ui.hideForCapture("T1");
    await restore();
    assert.deepEqual(calls, want, style);
    await ui.dispose();
  }
});

test("ui rich: while the floating bar app is up (barWindow), the page's own bar is not drawn; refresh brings it back", async () => {
  const host = new FakeSdkHost();
  const sdk = (await import("@wwt/protocol/testing")).createFakeSdkRuntime(host, "c1");
  const sp = await sdk.createTaskSpace("bars");
  sdk.useTaskSpace(sp.id);
  const pageInput = fakeBridge();
  const layerCalls = [];
  Object.assign(pageInput, { onToolbarAction: () => () => {}, onNotificationClick: () => () => {}, notify: async () => {}, clearNotification: async () => {}, layer: async (t, st) => (layerCalls.push(st), true), onLayerAction: () => () => {}, onLayerHover: () => () => {} });
  const watcher = new DaemonInputWatcher({ agentLog: new FakeAgentInputLog(), bridge: pageInput, recheckMs: 0 });
  const overlay = { setSpaceState: async () => {}, forget() {}, setFrame() {}, setLayerCursor() {} };
  let app = true;
  const ui = attachUi({ registry: host, control: host, overlay, watcher, bridge: pageInput, uiStyle: "rich", lang: "en", barWindow: () => app });
  await sleep(5);
  assert.equal(layerCalls.at(-1).bar, false, "the app's bar replaces the page's");
  app = false;
  ui.refresh(sp.id);
  await sleep(5);
  assert.equal(layerCalls.at(-1).bar, true, "no app: the page draws its bar again");
  ui.detach();
});

test("ui: edgeState passes cloudLook only when given; an unknown look is ab with a warning, never thrown", async () => {
  const { edgeState } = await import("../dist/ui/attach.js");
  const warned = [];
  const w = (m) => warned.push(m);
  assert.deepEqual(edgeState({}, w), {});
  assert.deepEqual(edgeState({ cloudLook: "plain" }, w), { cloudLook: "plain" });
  assert.equal(warned.length, 0);
  assert.deepEqual(edgeState({ cloudLook: "storm" }, w), { cloudLook: "ab" });
  assert.equal(warned.length, 1);
});
