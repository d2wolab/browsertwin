// CdpMuxImpl over FakeChrome (names start with "cdp").
import test from "node:test";
import assert from "node:assert/strict";

import { FakeChrome } from "@wwt/protocol/testing";
import { CDP_DENIED_METHODS } from "@wwt/protocol";
import { CdpMuxImpl, MUX_DISCONNECTED_CODE } from "../dist/cdp/index.js";
import { InputHumanizer, RingAgentInputLog } from "../dist/input/index.js";

const tick = () => new Promise((r) => setImmediate(r));
async function until(fn, ms = 2000) {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error("timeout waiting for condition");
    await tick();
  }
}

/** Sink that collects parsed messages. */
function sink() {
  const messages = [];
  const errors = [];
  return {
    messages,
    errors,
    raw: [],
    message(p) {
      this.raw.push(p);
      messages.push(JSON.parse(p));
    },
    sendError(message, error_code) {
      errors.push({ message, error_code });
    },
    replies() {
      return messages.filter((m) => typeof m.id === "number");
    },
    events(method) {
      return messages.filter((m) => m.method && (!method || m.method === method));
    },
  };
}

/** FakeChrome + transport with close support. */
function setup(opts = {}) {
  const chrome = new FakeChrome();
  const closeListeners = new Set();
  const transport = {
    send: (p) => chrome.send(p),
    onMessage: (l) => chrome.onMessage(l),
    onClose: (l) => (closeListeners.add(l), () => closeListeners.delete(l)),
    close: () => {
      chrome.crash();
      for (const l of closeListeners) l();
    },
  };
  const mux = new CdpMuxImpl(transport, opts);
  return { chrome, mux, transport };
}

async function attach(chrome, client, s, targetId, id = 900000) {
  client.send(JSON.stringify({ id, method: "Target.attachToTarget", params: { targetId, flatten: true } }));
  await until(() => s.replies().some((r) => r.id === id));
  return s.replies().find((r) => r.id === id).result.sessionId;
}

test("cdp: 3 clients × 1,000 commands with the same ids get only their own replies", async () => {
  const { chrome, mux } = setup();
  chrome.handle("Test.echo", (params) => ({ echo: params.v }));
  const clients = ["a", "b", "c"].map((name) => {
    const s = sink();
    return { name, s, h: mux.openClient(name, s) };
  });
  for (let i = 1; i <= 1000; i++) for (const c of clients) c.h.send(JSON.stringify({ id: i, method: "Test.echo", params: { v: `${c.name}-${i}` } }));
  await until(() => clients.every((c) => c.s.replies().length === 1000), 10000);
  let mixed = 0;
  for (const c of clients) {
    const seen = new Set();
    for (const r of c.s.replies()) {
      if (r.result.echo !== `${c.name}-${r.id}`) mixed++;
      seen.add(r.id);
    }
    assert.equal(seen.size, 1000);
  }
  assert.equal(mixed, 0);
  assert.equal(mux.pendingCount, 0);
});

test("cdp: session events go only to the owning client; child sessions inherit the owner", async () => {
  const { chrome, mux } = setup();
  const t1 = chrome.openWindow("https://a.test/");
  const t2 = chrome.openWindow("https://b.test/");
  const sa = sink();
  const sb = sink();
  const a = mux.openClient("a", sa);
  const b = mux.openClient("b", sb);
  const s1 = await attach(chrome, a, sa, t1.targetId);
  const s2 = await attach(chrome, b, sb, t2.targetId);
  assert.equal(mux.sessionOwner(s1), "a");
  assert.equal(mux.sessionOwner(s2), "b");
  assert.equal(mux.sessionTarget(s1), t1.targetId);
  // Child (OOPIF) session announced on a's session.
  chrome.emit({ method: "Target.attachedToTarget", sessionId: s1, params: { sessionId: "CHILD1", targetInfo: { targetId: "IFRAME1", type: "iframe" }, waitingForDebugger: false } });
  for (let i = 0; i < 100; i++) {
    chrome.emit({ method: "Test.ev", sessionId: s1, params: { n: i } });
    chrome.emit({ method: "Test.ev", sessionId: s2, params: { n: i } });
    chrome.emit({ method: "Test.ev", sessionId: "CHILD1", params: { n: i } });
  }
  await until(() => sa.events("Test.ev").length === 200 && sb.events("Test.ev").length === 100);
  await tick();
  assert.ok(sa.events("Test.ev").every((e) => e.sessionId === s1 || e.sessionId === "CHILD1"));
  assert.ok(sb.events("Test.ev").every((e) => e.sessionId === s2));
  assert.equal(mux.sessionOwner("CHILD1"), "a");
  assert.equal(mux.sessionTarget("CHILD1"), "IFRAME1");
  assert.equal(sb.events("Target.attachedToTarget").filter((e) => e.params.sessionId === s1).length, 0);
});

test("cdp: a 5 MB reply is routed without JSON.parse and arrives intact", async () => {
  const { chrome, mux } = setup();
  const big = "x".repeat(5 * 1024 * 1024);
  chrome.handle("Page.captureScreenshot", () => ({ data: big }));
  const s = { got: null, message(p) { this.got = p; }, sendError() {} };
  const c = mux.openClient("a", s);
  const origParse = JSON.parse;
  let bigParses = 0;
  JSON.parse = function (text, ...rest) {
    if (typeof text === "string" && text.length > 1_000_000) bigParses++;
    return origParse.call(this, text, ...rest);
  };
  try {
    const before = mux.stats.repliesParsed;
    c.send(JSON.stringify({ id: 42, method: "Page.captureScreenshot", params: {} }));
    // FakeChrome serializes with JSON.stringify (not parse); the mux must not parse.
    await until(() => s.got !== null, 10000);
    assert.equal(bigParses, 0);
    assert.equal(mux.stats.repliesParsed, before);
    assert.ok(s.got.startsWith('{"id":42,'));
    assert.equal(s.got.length, JSON.stringify({ id: 42, result: { data: big } }).length);
  } finally {
    JSON.parse = origParse;
  }
});

test("cdp: default deny list answers -32601 '<m>' wasn't found and never reaches Chrome", async () => {
  const { chrome, mux } = setup();
  chrome.handle("Network.getCookies", () => ({ cookies: [] }));
  chrome.handle("Target.setAutoAttach", () => ({}));
  const s = sink();
  const c = mux.openClient("a", s);
  const denied = [...CDP_DENIED_METHODS, "Extensions.loadUnpacked", "Storage.getCookies", "Network.getAllCookies", "Network.getCookies", "Target.setAutoAttach"];
  denied.forEach((m, i) => c.send(JSON.stringify({ id: i + 1, method: m, params: {} })));
  c.send(JSON.stringify({ id: 100, method: "Network.getCookies", params: { urls: ["https://a.test/"] } }));
  await until(() => s.replies().length === denied.length + 1);
  for (const [i, m] of denied.entries()) {
    const r = s.replies().find((x) => x.id === i + 1);
    assert.deepEqual(r.error, { code: -32601, message: `'${m}' wasn't found` }, m);
  }
  assert.deepEqual(s.replies().find((x) => x.id === 100).result, { cookies: [] });
  const reached = chrome.log.map((x) => x.method);
  for (const m of denied) {
    if (m === "Network.getCookies") continue;
    assert.ok(!reached.includes(m), `${m} reached Chrome`);
  }
  assert.equal(chrome.log.filter((x) => x.method === "Network.getCookies").length, 1);
  // Internal clients and browserCall are not subject to the deny list.
  await mux.browserCall("Target.setAutoAttach", { autoAttach: false, waitForDebuggerOnStart: false });
});

test("cdp: interceptors run in order; respond / error / sendError / replace / pass / wildcard", async () => {
  const { chrome, mux } = setup();
  chrome.handle("Test.real", (p) => ({ real: p }));
  const order = [];
  mux.registerInterceptor("*", (ctx) => {
    order.push("star:" + ctx.command.method);
  });
  mux.registerInterceptor("btwinAutomation.*", async (ctx) => {
    await new Promise((r) => setTimeout(r, 5));
    return { kind: "respond", result: { automated: ctx.command.method } };
  });
  mux.registerInterceptor("Test.err", () => ({ kind: "error", code: -32000, message: "nope" }));
  mux.registerInterceptor("Test.owner", () => ({ kind: "sendError", message: "Task space is under user control", error_code: "BTWIN_TASK_SPACE_USER_IN_CONTROL" }));
  mux.registerInterceptor("Test.swap", () => ({ kind: "replace", method: "Test.real", params: { swapped: true } }));
  const off = mux.registerInterceptor("Test.real", () => ({ kind: "pass" }));
  const s = sink();
  const c = mux.openClient("a", s);
  c.selectSpace("space-1");
  let seenSpace;
  mux.registerInterceptor("Test.space", (ctx) => {
    seenSpace = ctx.spaceId;
    ctx.emitToClient({ method: "Synthetic.event", params: { x: 1 } });
    return { kind: "respond", result: {} };
  });
  c.send(JSON.stringify({ id: 1, method: "btwinAutomation.ping", params: {} }));
  c.send(JSON.stringify({ id: 2, method: "Test.err" }));
  c.send(JSON.stringify({ id: 3, method: "Test.owner" }));
  c.send(JSON.stringify({ id: 4, method: "Test.swap", params: { swapped: false } }));
  c.send(JSON.stringify({ id: 5, method: "Test.real", params: { n: 5 } }));
  c.send(JSON.stringify({ id: 6, method: "Test.space" }));
  await until(() => s.replies().length === 5 && s.errors.length === 1);
  off();
  const r = Object.fromEntries(s.replies().map((x) => [x.id, x]));
  assert.deepEqual(r[1].result, { automated: "btwinAutomation.ping" });
  assert.deepEqual(r[2].error, { code: -32000, message: "nope" });
  assert.deepEqual(s.errors[0], { message: "Task space is under user control", error_code: "BTWIN_TASK_SPACE_USER_IN_CONTROL" });
  assert.deepEqual(r[4].result, { real: { swapped: true } });
  assert.deepEqual(r[5].result, { real: { n: 5 } });
  assert.equal(seenSpace, "space-1");
  assert.equal(s.events("Synthetic.event").length, 1);
  // Commands are processed in order even behind an async interceptor.
  assert.deepEqual(s.replies().map((x) => x.id).filter((id) => id !== 4 && id !== 5), [1, 2, 6]);
  assert.deepEqual(order, ["star:btwinAutomation.ping", "star:Test.err", "star:Test.owner", "star:Test.swap", "star:Test.real", "star:Test.space"]);
  assert.ok(!chrome.log.some((x) => x.method === "btwinAutomation.ping" || x.method === "Test.swap"));
});

test("cdp: virtual Target.setDiscoverTargets — per client, existing targets replayed", async () => {
  const { chrome, mux } = setup();
  await mux.start();
  chrome.openWindow("https://a.test/");
  await until(() => mux.targets().length === 1);
  const sa = sink();
  const sb = sink();
  const a = mux.openClient("a", sa);
  mux.openClient("b", sb);
  a.send(JSON.stringify({ id: 1, method: "Target.setDiscoverTargets", params: { discover: true } }));
  await until(() => sa.replies().length === 1 && sa.events("Target.targetCreated").length === 1);
  chrome.openWindow("https://b.test/");
  await until(() => sa.events("Target.targetCreated").length === 2);
  await tick();
  assert.equal(sb.events().length, 0);
  assert.equal(chrome.log.filter((x) => x.method === "Target.setDiscoverTargets").length, 1);
  a.send(JSON.stringify({ id: 2, method: "Target.setDiscoverTargets", params: { discover: false } }));
  await until(() => sa.replies().length === 2);
  chrome.openWindow("https://c.test/");
  await until(() => mux.targets().length === 3);
  await tick();
  assert.equal(sa.events("Target.targetCreated").length, 2);
});

test("cdp: closing a client detaches its sessions and drops its pending replies", async () => {
  const { chrome, mux } = setup();
  const t1 = chrome.openWindow("https://a.test/");
  chrome.handle("Test.hold", () => "hold");
  const s = sink();
  const c = mux.openClient("a", s);
  const sid = await attach(chrome, c, s, t1.targetId);
  c.send(JSON.stringify({ id: 7, method: "Test.hold" }));
  await until(() => chrome.log.some((x) => x.method === "Test.hold"));
  await c.close();
  assert.ok(chrome.log.some((x) => x.method === "Target.detachFromTarget" && x.params.sessionId === sid));
  assert.equal(mux.sessionOwner(sid), undefined);
  assert.equal(mux.clientIds().length, 0);
  const n = s.messages.length;
  c.send(JSON.stringify({ id: 8, method: "Browser.getVersion" }));
  await tick();
  assert.equal(s.messages.length, n);
  // The id can be reused by a new client.
  const s2 = sink();
  mux.openClient("a", s2);
});

test("cdp: internal sessions get their events; SDK clients never see them", async () => {
  const { chrome, mux } = setup();
  const t1 = chrome.openWindow("https://a.test/");
  const s = sink();
  const c = mux.openClient("sdk1", s);
  const sdkSession = await attach(chrome, c, s, t1.targetId);
  const internal = await mux.internalSession(t1.targetId);
  assert.notEqual(internal.sessionId, sdkSession);
  assert.match(mux.sessionOwner(internal.sessionId), /^internal:/);
  const got = [];
  internal.onEvent((e) => e.method === "Test.ev" && got.push(e));
  chrome.emit({ method: "Test.ev", sessionId: internal.sessionId, params: { only: "internal" } });
  chrome.emit({ method: "Test.ev", sessionId: sdkSession, params: { only: "sdk" } });
  await until(() => got.length === 1 && s.events("Test.ev").length === 1);
  assert.deepEqual(got[0].params, { only: "internal" });
  assert.deepEqual(s.events("Test.ev")[0].params, { only: "sdk" });
  const v = await internal.send("Browser.getVersion");
  assert.ok(v.product);
  await internal.detach();
  assert.equal(mux.sessionOwner(internal.sessionId), undefined);
  assert.ok(!chrome.runtimeEnabled.has(internal.sessionId), "mux never Runtime.enables internal sessions");
});

test("cdp: browser listeners see every event; params parsed lazily", async () => {
  let deliver;
  const mux = new CdpMuxImpl({ send() {}, onMessage: (l) => ((deliver = l), () => {}) });
  const seen = [];
  mux.onBrowserEvent((e) => seen.push(e));
  const before = mux.stats.eventsParsed;
  // Chrome's field order: method, params, sessionId.
  deliver(JSON.stringify({ method: "Page.screencastFrame", params: { data: "z".repeat(100000) }, sessionId: "S9" }));
  await until(() => seen.length === 1);
  assert.equal(seen[0].method, "Page.screencastFrame");
  assert.equal(seen[0].sessionId, "S9");
  assert.equal(mux.stats.eventsParsed, before, "not parsed until params are read");
  assert.equal(seen[0].params.data.length, 100000);
  assert.equal(mux.stats.eventsParsed, before + 1);
});

test("cdp: attachedToTarget arriving before the attach reply still gets the right owner", async () => {
  const sentToChrome = [];
  let deliver;
  const transport = {
    send: (p) => sentToChrome.push(JSON.parse(p)),
    onMessage: (l) => ((deliver = l), () => {}),
  };
  const mux = new CdpMuxImpl(transport);
  const s = sink();
  const c = mux.openClient("a", s);
  c.send(JSON.stringify({ id: 1, method: "Target.attachToTarget", params: { targetId: "T1", flatten: true } }));
  await until(() => sentToChrome.length === 1);
  const gid = sentToChrome[0].id;
  deliver(JSON.stringify({ method: "Target.attachedToTarget", params: { sessionId: "S1", targetInfo: { targetId: "T1", type: "page" }, waitingForDebugger: false } }));
  deliver(JSON.stringify({ id: gid, result: { sessionId: "S1" } }));
  await until(() => s.replies().length === 1);
  assert.equal(mux.sessionOwner("S1"), "a");
  assert.equal(s.events("Target.attachedToTarget").length, 1);
  deliver(JSON.stringify({ method: "Runtime.consoleAPICalled", params: { x: 1 }, sessionId: "S1" }));
  await until(() => s.events("Runtime.consoleAPICalled").length === 1);
});

test("cdp: Chrome disconnect fails pending work with BTWIN_TASK_HOST_DISCONNECTED", async () => {
  const { chrome, mux, transport } = setup();
  chrome.handle("Test.hold", () => "hold");
  const s = sink();
  const c = mux.openClient("a", s);
  let notified = false;
  mux.onDisconnect(() => (notified = true));
  c.send(JSON.stringify({ id: 1, method: "Test.hold" }));
  const internalCall = mux.browserCall("Test.hold");
  await until(() => chrome.log.filter((x) => x.method === "Test.hold").length === 2);
  transport.close();
  await assert.rejects(internalCall, /Browser connection closed/);
  assert.equal(s.errors[0].error_code, MUX_DISCONNECTED_CODE);
  assert.ok(notified);
  c.send(JSON.stringify({ id: 2, method: "Browser.getVersion" }));
  await tick();
  assert.equal(s.errors.length, 2);
  assert.equal(mux.isDisconnected, true);
});

test("cdp: SDK Input.* go through the humanizer; reply under the original id; internal clients bypass", async () => {
  const log = new RingAgentInputLog();
  const fast = { now: () => Date.now(), sleep: async () => {} };
  const input = new InputHumanizer({ log, clock: fast, mode: "human" });
  const { chrome, mux } = setup({ input });
  chrome.handle("Input.dispatchMouseEvent", () => ({}));
  chrome.handle("Page.getLayoutMetrics", () => ({ cssLayoutViewport: { clientWidth: 800, clientHeight: 600 } }));
  const t1 = chrome.openWindow("https://a.test/");
  const s = sink();
  const c = mux.openClient("sdk", s);
  const sid = await attach(chrome, c, s, t1.targetId);
  c.send(JSON.stringify({ id: 77, method: "Input.dispatchMouseEvent", sessionId: sid, params: { type: "mousePressed", x: 300, y: 200, button: "left", buttons: 1, clickCount: 1 } }));
  await until(() => s.replies().some((r) => r.id === 77));
  const r = s.replies().find((x) => x.id === 77);
  assert.deepEqual(r.result, {});
  assert.equal(r.sessionId, sid);
  const mouse = chrome.log.filter((x) => x.method === "Input.dispatchMouseEvent");
  assert.ok(mouse.length >= 19, `sent ${mouse.length}`);
  assert.equal(mouse.at(-1).params.force, 0.5);
  const recs = log.query(t1.targetId, 0);
  assert.equal(recs.length, mouse.length);
  // Internal client: 1:1, not logged.
  const si = sink();
  const ic = mux.openClient("internal-mod", si, { kind: "internal" });
  const isid = await attach(chrome, ic, si, t1.targetId, 5);
  const n = chrome.log.filter((x) => x.method === "Input.dispatchMouseEvent").length;
  ic.send(JSON.stringify({ id: 6, method: "Input.dispatchMouseEvent", sessionId: isid, params: { type: "mousePressed", x: 1, y: 1, button: "left" } }));
  await until(() => si.replies().some((x) => x.id === 6));
  assert.equal(chrome.log.filter((x) => x.method === "Input.dispatchMouseEvent").length, n + 1);
  assert.equal(log.query(t1.targetId, 0).length, recs.length);
});

test("cdp: invalid client JSON is a transport error, not a crash", async () => {
  const { mux } = setup();
  const s = sink();
  const c = mux.openClient("a", s);
  c.send("{nope");
  c.send(JSON.stringify({ method: "X.y" }));
  await tick();
  assert.equal(s.errors.length, 2);
  assert.throws(() => mux.openClient("a", sink()), /already open/);
  assert.throws(() => mux.openClient("internal:1", sink()), /reserved/);
});

test("cdp: input on an OOPIF child session is logged and gated under the tab's target id", async () => {
  const log = new RingAgentInputLog();
  const gated = [];
  const input = new InputHumanizer({ log, clock: { now: () => Date.now(), sleep: async () => {} }, mode: "human", shouldContinue: (t) => (gated.push(t), true) });
  const { chrome, mux } = setup({ input });
  chrome.handle("Input.dispatchMouseEvent", () => ({}));
  chrome.handle("Page.getLayoutMetrics", () => ({ cssLayoutViewport: { clientWidth: 800, clientHeight: 600 } }));
  const tab = chrome.openWindow("https://a.test/");
  const s = sink();
  const c = mux.openClient("sdk", s);
  const sid = await attach(chrome, c, s, tab.targetId);
  chrome.emit({ method: "Target.attachedToTarget", sessionId: sid, params: { sessionId: "CHILD9", targetInfo: { targetId: "IFRAME9", type: "iframe" }, waitingForDebugger: false } });
  await until(() => mux.sessionOwner("CHILD9") === "sdk");
  assert.equal(mux.tabTargetOf("CHILD9"), tab.targetId);
  assert.equal(mux.sessionTarget("CHILD9"), "IFRAME9");
  c.send(JSON.stringify({ id: 5, method: "Input.dispatchMouseEvent", sessionId: "CHILD9", params: { type: "mouseMoved", x: 10, y: 10, button: "none", buttons: 0 } }));
  await until(() => s.replies().some((r) => r.id === 5));
  assert.equal(log.query("IFRAME9", 0).length, 0);
  assert.ok(log.query(tab.targetId, 0).length >= 1);
  assert.ok(gated.length > 0 && gated.every((t) => t === tab.targetId));
});

test("cdp: commands pending on a session that detaches are answered (Chrome drops them)", async () => {
  const { chrome, mux } = setup();
  const t1 = chrome.openWindow("https://a.test/");
  const internal = await mux.internalSession(t1.targetId);
  const s = sink();
  const c = mux.openClient("sdk1", s);
  const sdkSession = await attach(chrome, c, s, t1.targetId);
  chrome.handle("Emulation.setFocusEmulationEnabled", () => "hold"); // the tab closes before Chrome answers
  const internalReply = internal.send("Emulation.setFocusEmulationEnabled", { enabled: true }).then(
    () => "resolved",
    (e) => String(e?.message ?? e),
  );
  c.send(JSON.stringify({ id: 7, method: "Emulation.setFocusEmulationEnabled", params: { enabled: true }, sessionId: sdkSession }));
  await tick();
  chrome.closeTab(t1.targetId);
  const outcome = await Promise.race([internalReply, new Promise((r) => setTimeout(() => r("hung"), 1000))]);
  assert.match(outcome, /session with given id not found/i);
  await until(() => s.replies().some((r) => r.id === 7));
  const r7 = s.replies().find((r) => r.id === 7);
  assert.equal(r7.sessionId, sdkSession);
  assert.match(r7.error?.message ?? "", /session with given id not found/i);
  assert.equal(mux.pendingCount, 0);
});

test("cdp: a measuring command runs after a pending wheel remainder is sent; bounded when it never acks; not on a slow-wheel page; 0 turns it off", async () => {
  for (const mode of ["acks", "stuck", "off", "slow"]) {
    const order = [];
    let release;
    const input = {
      dispatch: () => new Promise(() => {}),
      hasPending: () => true,
      flush: () => (order.push("flush"), mode === "stuck" ? new Promise(() => {}) : new Promise((r) => (release = () => (order.push("flushed"), r())))),
      forget() {},
      wheelSlow: () => mode === "slow",
    };
    const { chrome, mux } = setup({ input, wheelFlushWaitMs: mode === "off" ? 0 : 150 });
    chrome.handle("Runtime.callFunctionOn", () => (order.push("measure"), { result: { value: 1 } }));
    chrome.handle("Page.handleJavaScriptDialog", () => (order.push("dialog"), {}));
    const tab = chrome.openWindow("https://a.test/");
    const s = sink();
    const c = mux.openClient("sdk", s);
    const sid = await attach(chrome, c, s, tab.targetId);
    const t0 = Date.now();
    c.send(JSON.stringify({ id: 1, method: "Runtime.callFunctionOn", params: { functionDeclaration: "() => 1" }, sessionId: sid }));
    if (mode === "acks") {
      await new Promise((r) => setTimeout(r, 40));
      assert.deepEqual(order, ["flush"], "the measurement waits for the remainder");
      release();
    }
    await until(() => s.replies().some((r) => r.id === 1), 1500);
    const ms = Date.now() - t0;
    if (mode === "acks") assert.deepEqual(order, ["flush", "flushed", "measure"]);
    if (mode === "stuck") {
      assert.deepEqual(order, ["flush", "measure"]);
      assert.ok(ms >= 140 && ms < 1000, `bounded wait (${ms} ms)`);
    }
    if (mode === "off" || mode === "slow") assert.ok(ms < 100, `no wait (${ms} ms)`);
    c.send(JSON.stringify({ id: 2, method: "Page.handleJavaScriptDialog", params: { accept: true }, sessionId: sid }));
    await until(() => s.replies().some((r) => r.id === 2), 1500);
  }
});

test("cdp: non-input commands never wait for the input queue (dialog, file chooser) even with a wheel remainder pending (contract 4.4)", async () => {
  let flushes = 0;
  const input = {
    dispatch: () => new Promise(() => {}), // an input whose ack never comes (alert opened)
    hasPending: () => true,
    flush: () => (flushes++, new Promise(() => {})), // queue stuck behind it
    forget() {},
  };
  const { chrome, mux } = setup({ input });
  chrome.handle("Page.handleJavaScriptDialog", () => ({}));
  chrome.handle("Page.setInterceptFileChooserDialog", () => ({}));
  const tab = chrome.openWindow("https://a.test/");
  const s = sink();
  const c = mux.openClient("sdk", s);
  const sid = await attach(chrome, c, s, tab.targetId);
  const send = (id, method, params) => c.send(JSON.stringify({ id, method, params, sessionId: sid }));
  send(1, "Input.dispatchMouseEvent", { type: "mouseReleased", x: 1, y: 1, button: "left" });
  send(2, "Page.setInterceptFileChooserDialog", { enabled: true });
  send(3, "Page.handleJavaScriptDialog", { accept: true });
  await until(() => s.replies().some((r) => r.id === 2) && s.replies().some((r) => r.id === 3), 1500);
  assert.ok(flushes >= 1, "remainder flush was still requested");
  assert.ok(!s.replies().some((r) => r.id === 1), "the stuck input is still pending");
});

test("cdp: WWT_INPUT_TRACE writes one line per SDK page command with its answer time", async () => {
  const { mkdtempSync, readFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const file = join(mkdtempSync(join(tmpdir(), "wwt-trace-")), "t.jsonl");
  const { chrome, mux } = setup({ inputTrace: file });
  chrome.handle("Runtime.callFunctionOn", () => ({ result: { value: 1 } }));
  const tab = chrome.openWindow("https://a.test/");
  const s = sink();
  const c = mux.openClient("sdk", s);
  const sid = await attach(chrome, c, s, tab.targetId);
  c.send(JSON.stringify({ id: 1, method: "Runtime.callFunctionOn", params: { functionDeclaration: "function(){ return 1 }" }, sessionId: sid }));
  await until(() => s.replies().some((r) => r.id === 1), 1500);
  const lines = readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const line = lines.find((l) => l.method === "Runtime.callFunctionOn");
  assert.ok(line, JSON.stringify(lines));
  assert.equal(line.src, "sdk");
  assert.ok(typeof line.t === "number" && typeof line.ms === "number");
  assert.match(line.fn, /function/);
});
