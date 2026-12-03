/**
 * Tab robustness: an agent tab behind another tab of its window (foreground-tab.ts + obstruction.ts), the
 * extension going away and coming back (extension-bridge.ts call timeout and loss detection, extension-return.ts), and the
 * error text the worker adds.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { CdpExtensionBridge } from "../dist/ui/extension-bridge.js";
import { EXTENSION_WAIT_NOTE, attachExtensionReturn } from "../dist/ui/extension-return.js";
import { ForegroundRescue, hiddenBehindPersonMessage } from "../dist/sdk-host/foreground-tab.js";
import { ObstructionHints } from "../dist/sdk-host/obstruction.js";
import { ProbeWorlds } from "../dist/sdk-host/probe-world.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------ the agent tab is behind another tab

function fakeBridge(state, { activate } = {}) {
  const calls = [];
  return {
    calls,
    available: () => true,
    tabState: async (t) => (calls.push(["state", t]), typeof state === "function" ? state(t) : state),
    activateTab: async (t) => {
      calls.push(["activate", t]);
      await activate?.(t);
    },
  };
}

const rescueOf = (bridge, owners = {}, extra = {}) =>
  new ForegroundRescue({
    bridge: () => bridge,
    spaceOfTarget: (t) => owners[t],
    titleOf: (t) => (t === "AGENT" ? "Order form" : undefined),
    settleMs: 1,
    ...extra,
  });

test("foreground: the agent's tab is brought forward only when an AGENT tab is in front of its window", async () => {
  const bridge = fakeBridge({ windowId: 5, active: false, front: { tabId: 9, targetId: "OTHER", title: "other agent tab", url: "https://a/" } });
  const r = await rescueOf(bridge, { OTHER: { id: 2, ownership: "agent" } }).rescue("AGENT");
  assert.deepEqual(r, { activated: true });
  assert.deepEqual(bridge.calls, [["state", "AGENT"], ["activate", "AGENT"]]);
});

test("foreground: the person's tab in front is never switched away from: a message that says what to do", async () => {
  const cases = {
    "a tab in a window the person owns": { OTHER: { id: 2, ownership: "user" } },
    "a tab of a Space the person has control of": { OTHER: { id: 2, ownership: "agentDelegatedToUser" } },
    "a tab nobody tracks": {},
  };
  for (const [what, owners] of Object.entries(cases)) {
    const bridge = fakeBridge({ windowId: 5, active: false, front: { tabId: 9, targetId: "OTHER", title: "My mail", url: "https://m/" } });
    const r = await rescueOf(bridge, owners).rescue("AGENT");
    assert.ok(r && "text" in r, what);
    assert.match(r.text, /The agent's tab "Order form" is behind the tab "My mail" in its window/, what);
    assert.match(r.text, /does not switch away from it/);
    assert.match(r.text, /Tell the user to click the agent's tab in that window/);
    assert.equal(bridge.calls.some((c) => c[0] === "activate"), false, `${what}: nothing was activated`);
  }
  // the person's own tab in an agent window (WWT_USER_TABS)
  const bridge = fakeBridge({ windowId: 5, active: false, front: { tabId: 9, targetId: "UT", title: "Docs", url: "https://d/" } });
  const r = await rescueOf(bridge, { UT: { id: 1, ownership: "agent" } }, { isUserTab: (s, t) => s === 1 && t === "UT" }).rescue("AGENT");
  assert.ok(r && "text" in r, "a user tab in an agent window is the person's");
  // a front tab without a target id (the extension could not map it) is not the agent's either
  assert.ok("text" in (await rescueOf(fakeBridge({ windowId: 5, active: false, front: { tabId: 9, targetId: null, title: "", url: "" } })).rescue("AGENT")));
  assert.match(hiddenBehindPersonMessage(undefined, undefined), /^The agent's tab is behind another tab in its window/);
});

test("foreground: nothing to do when the tab is in front, the extension cannot tell, or it fails", async () => {
  assert.equal(await rescueOf(fakeBridge({ windowId: 5, active: true })).rescue("AGENT"), undefined, "in front: not the cause");
  assert.equal(await rescueOf(undefined).rescue("AGENT"), undefined, "no bridge");
  assert.equal(await rescueOf({ available: () => false, activateTab: async () => {} }).rescue("AGENT"), undefined, "extension gone");
  assert.equal(await rescueOf({ available: () => true, activateTab: async () => {} }).rescue("AGENT"), undefined, "a bridge without tabState");
  const failing = { available: () => true, activateTab: async () => {}, tabState: async () => Promise.reject(new Error("boom")) };
  assert.equal(await rescueOf(failing).rescue("AGENT"), undefined, "a failing call is not an error of the action");
  const slow = { available: () => true, activateTab: async () => {}, tabState: () => new Promise(() => {}) };
  assert.equal(await rescueOf(slow, {}, { stateTimeoutMs: 30 }).rescue("AGENT"), undefined, "a call that never answers is cut");
  const noActivate = fakeBridge({ windowId: 5, active: false, front: { tabId: 9, targetId: "OTHER", title: "x", url: "" } }, { activate: async () => Promise.reject(new Error("no")) });
  assert.equal(await rescueOf(noActivate, { OTHER: { id: 2, ownership: "agent" } }).rescue("AGENT"), undefined, "activation failed: the SDK's own answer stands");
});

const POINT_FN = "async function() {\n const scroll = scrollRequestForPoint(this, point);\n if (scroll) return { scroll }; }";

function obstructionRig(answers, rescue, platform = "darwin") {
  const sent = [];
  let i = 0;
  const ctx = {
    clientKind: "sdk",
    clientId: "c1",
    targetId: "AGENT",
    command: { id: 1, method: "Runtime.callFunctionOn", sessionId: "S", params: { functionDeclaration: POINT_FN, objectId: "el-1", returnByValue: true, awaitPromise: true } },
    async forward(method, params) {
      sent.push(method);
      if (method === "Runtime.callFunctionOn" && params.objectId === "el-1") return { result: { type: "object", value: answers[Math.min(i++, answers.length - 1)] } };
      throw new Error(`unexpected ${method}`);
    },
    emitToClient() {},
  };
  return { hints: new ObstructionHints(new ProbeWorlds(), undefined, undefined, rescue, platform), ctx, sent };
}

test("obstruction + foreground: 'not visible' on a hidden agent tab brings it forward and asks again", async () => {
  const bridge = fakeBridge({ windowId: 5, active: false, front: { tabId: 9, targetId: "OTHER", title: "t", url: "" } });
  const rescue = rescueOf(bridge, { OTHER: { id: 2, ownership: "agent" } });
  const { hints, ctx, sent } = obstructionRig([{ error: "element is not visible in the viewport" }, { x: 10, y: 20 }], rescue);
  const d = await hints.intercept(ctx);
  assert.equal(d.kind, "respond");
  assert.deepEqual(d.result.result.value, { x: 10, y: 20 }, "the second answer, with the point");
  assert.deepEqual(sent, ["Runtime.callFunctionOn", "Runtime.callFunctionOn"], "the same call, twice");
  assert.deepEqual(bridge.calls.map((c) => c[0]), ["state", "activate"]);
});

test("obstruction + foreground: behind the person's tab the action fails at once with the message", async () => {
  const bridge = fakeBridge({ windowId: 5, active: false, front: { tabId: 9, targetId: "MINE", title: "My mail", url: "" } });
  const rescue = rescueOf(bridge, { MINE: { id: 3, ownership: "user" } });
  const { hints, ctx, sent } = obstructionRig([{ error: "element is not visible in the viewport" }], rescue);
  const d = await hints.intercept(ctx);
  assert.equal(d.kind, "respond");
  assert.ok(d.result.exceptionDetails, "an exception, so the SDK stops instead of retrying for 3 s");
  assert.match(d.result.result.description, /The agent's tab "Order form" is behind the tab "My mail"/);
  assert.equal(sent.length, 1, "no second try");
});

test("obstruction + foreground: a tab that is in front, or an answer that is not 'not visible', is left alone", async () => {
  const front = fakeBridge({ windowId: 5, active: true });
  const a = obstructionRig([{ error: "element is not visible in the viewport" }], rescueOf(front));
  const da = await a.hints.intercept(a.ctx);
  assert.equal(da.kind, "respond");
  assert.ok(da.result.result.value.error, "the SDK's (or the cover) text, as before");
  const other = fakeBridge({ windowId: 5, active: false, front: { tabId: 9, targetId: null, title: "", url: "" } });
  const b = obstructionRig([{ x: 1, y: 2 }], rescueOf(other));
  await b.hints.intercept(b.ctx);
  assert.equal(other.calls.length, 0, "a point answer never asks the extension anything");
});

test("obstruction + foreground: the same wheel scroll asked twice on a hidden agent tab brings it forward", async () => {
  // a tab behind another tab does not scroll with the wheel on Windows: the page keeps asking for the same scroll
  const w = { x: 300, y: 400, deltaX: 0, deltaY: 480 };
  const bridge = fakeBridge({ windowId: 5, active: false, front: { tabId: 9, targetId: "OTHER", title: "t", url: "" } });
  const rescue = rescueOf(bridge, { OTHER: { id: 2, ownership: "agent" } });
  const { hints, ctx, sent } = obstructionRig([{ scroll: w }, { scroll: { ...w } }, { x: 10, y: 20 }], rescue);
  const first = await hints.intercept(ctx);
  assert.deepEqual(first.result.result.value, { scroll: w }, "the first request goes to the SDK as it is");
  assert.equal(bridge.calls.length, 0, "one scroll request alone asks the extension nothing");
  const second = await hints.intercept(ctx);
  assert.deepEqual(second.result.result.value, { x: 10, y: 20 }, "asked again after the tab came forward");
  assert.deepEqual(bridge.calls.map((c) => c[0]), ["state", "activate"]);
  assert.ok(sent.filter((m) => m === "Runtime.callFunctionOn").length >= 3, "the point is asked for again after the switch");
});

test("obstruction + foreground: a stuck scroll behind the person's tab fails at once with the message; a tab in front is left to scroll", async () => {
  const w = { x: 300, y: 400, deltaX: 0, deltaY: 480 };
  const bridge = fakeBridge({ windowId: 5, active: false, front: { tabId: 9, targetId: "MINE", title: "My mail", url: "" } });
  const a = obstructionRig([{ scroll: w }, { scroll: { ...w } }], rescueOf(bridge, { MINE: { id: 3, ownership: "user" } }));
  await a.hints.intercept(a.ctx);
  const d = await a.hints.intercept(a.ctx);
  assert.ok(d.result.exceptionDetails);
  assert.match(d.result.result.description, /is behind the tab "My mail"/);
  // in front: the same request twice is the SDK's own business (its retry rule), nothing is switched or failed here
  const front = fakeBridge({ windowId: 5, active: true });
  const b = obstructionRig([{ scroll: w }, { scroll: { ...w } }], rescueOf(front));
  await b.hints.intercept(b.ctx);
  const db = await b.hints.intercept(b.ctx);
  assert.deepEqual(db.result.result.value, { scroll: w });
  assert.equal(front.calls.filter((c) => c[0] === "activate").length, 0);
  // a different scroll each time (the page is moving) never asks
  const moving = fakeBridge({ windowId: 5, active: false, front: { tabId: 9, targetId: "MINE", title: "x", url: "" } });
  const c = obstructionRig([{ scroll: w }, { scroll: { ...w, deltaY: 200 } }], rescueOf(moving, { MINE: { id: 3, ownership: "user" } }));
  await c.hints.intercept(c.ctx);
  await c.hints.intercept(c.ctx);
  assert.equal(moving.calls.length, 0);
});
test("obstruction + foreground (Windows): the first scroll request of a hidden tab is enough (its wheel event would never be answered)", async () => {
  const w = { x: 62, y: 812, deltaX: 0, deltaY: 694 };
  // an agent tab in front: nothing is switched at the first request (the SDK's own fallback handles it)
  const bridge = fakeBridge({ windowId: 5, active: false, front: { tabId: 9, targetId: "OTHER", title: "t", url: "" } });
  const a = obstructionRig([{ scroll: w }, { x: 10, y: 20 }], rescueOf(bridge, { OTHER: { id: 2, ownership: "agent" } }), "win32");
  const da = await a.hints.intercept(a.ctx);
  assert.deepEqual(da.result.result.value, { scroll: w });
  assert.deepEqual(bridge.calls.map((c) => c[0]), ["state"]);
  // the person's tab in front: the message at once, instead of the SDK's 4 s and "not visible in the viewport"
  const mine = fakeBridge({ windowId: 5, active: false, front: { tabId: 9, targetId: "MINE", title: "My mail", url: "" } });
  const b = obstructionRig([{ scroll: w }], rescueOf(mine, { MINE: { id: 3, ownership: "user" } }), "win32");
  const db = await b.hints.intercept(b.ctx);
  assert.match(db.result.result.description, /is behind the tab "My mail"/);
  // our tab in front: the scroll request goes to the SDK unchanged
  const front = fakeBridge({ windowId: 5, active: true });
  const c = obstructionRig([{ scroll: w }], rescueOf(front), "win32");
  const dc = await c.hints.intercept(c.ctx);
  assert.deepEqual(dc.result.result.value, { scroll: w });
  assert.equal(front.calls.filter((k) => k[0] === "activate").length, 0);
});
// ------------------------------------------------------------------ the extension goes away and comes back

/** A CdpMux subset: a service worker session that answers, or never does. */
function bridgeRig() {
  const state = { hangFlush: 0, hangEnable: 0, answering: true, workerUp: true, sessions: 0, attachedTarget: "SW1", targets: [{ targetId: "SW1", type: "service_worker", url: "chrome-extension://abc/sw.js" }], listeners: new Set() };
  const mux = {
    async browserCall(method) {
      if (method === "Extensions.loadUnpacked") return { id: "abc" };
      if (method === "Target.getTargets") return { targetInfos: state.workerUp ? state.targets : [] };
      throw new Error(`unexpected ${method}`);
    },
    async internalSession() {
      state.sessions++;
      return {
        sessionId: "s" + state.sessions,
        onEvent: () => () => {},
        detach: async () => {},
        send: async (method, params) => {
          if (method === "Runtime.enable" && state.hangEnable > 0) {
            state.hangEnable--;
            return new Promise(() => {}); // a worker that is being restarted never answers
          }
          if (method === "Runtime.enable" || method === "Runtime.addBinding") return {};
          if (!state.answering) return new Promise(() => {});
          if (params?.expression === "wwt.flush()" && state.hangFlush > 0) {
            state.hangFlush--;
            return new Promise(() => {}); // the worker restarts while the first calls after attaching are running
          }
          if (params?.expression === "wwt.flush()") return { result: { value: [] } };
          if (params?.expression === "1") return { result: { value: 1 } };
          if (String(params?.expression).startsWith("wwt.layer")) return { result: { value: true } };
          return { result: { value: null } };
        },
      };
    },
    onBrowserEvent: (l) => (state.listeners.add(l), () => state.listeners.delete(l)),
  };
  const bridge = new CdpExtensionBridge(mux, { extensionPath: "/x", callTimeoutMs: 80, pingTimeoutMs: 40, workerWaitMs: 60, recoveryPollMs: 20, attachTimeoutMs: 60 });
  return { state, mux, bridge, emit: (ev) => state.listeners.forEach((l) => l(ev)) };
}

test("bridge: a worker that stops answering is found gone: calls time out once, then fail at once, listeners hear it", async () => {
  const { state, bridge } = bridgeRig();
  assert.equal((await bridge.start()).ok, true);
  const heard = [];
  bridge.onAvailability((up) => heard.push(up));
  assert.equal(bridge.available(), true);
  assert.equal(bridge.downSince, undefined);
  assert.equal(await bridge.layer("T", { mode: "agent" }), true);
  state.answering = false;
  state.workerUp = false;
  const t0 = Date.now();
  await assert.rejects(bridge.layerSuspend("T", true), /did not answer/);
  assert.ok(Date.now() - t0 < 1000, `one timeout (${Date.now() - t0} ms), not a hang`);
  assert.equal(bridge.available(), false, "no longer reported as working");
  assert.ok(typeof bridge.downSince === "number");
  assert.deepEqual(heard, [false]);
  const t1 = Date.now();
  await assert.rejects(bridge.layer("T", { mode: "agent" }), /not available/);
  assert.ok(Date.now() - t1 < 40, "while it is gone a call fails at once instead of waiting for a worker");
});

test("bridge: a slow answer is not a loss; a new worker target brings it back and listeners hear it", async () => {
  const { state, bridge, emit } = bridgeRig();
  await bridge.start();
  const heard = [];
  bridge.onAvailability((up) => heard.push(up));
  // slow, but alive: this call fails, the extension stays
  let slowOnce = true;
  const send = state.answering;
  void send;
  const origSession = bridge.session;
  const realSend = origSession.send.bind(origSession);
  origSession.send = (method, params) => {
    if (slowOnce && params?.expression?.startsWith?.("wwt.layer")) {
      slowOnce = false;
      return new Promise(() => {}); // this call never comes back, the ping does
    }
    return realSend(method, params);
  };
  await assert.rejects(bridge.layer("T", { mode: "agent" }), /did not answer/);
  assert.equal(bridge.available(), true, "the ping answered: only that call failed");
  assert.deepEqual(heard, []);
  // gone
  state.answering = false;
  await assert.rejects(bridge.layer("T", { mode: "agent" }), /did not answer/);
  assert.equal(bridge.available(), false);
  // the extension is on again: a new worker target
  state.answering = true;
  state.workerUp = true;
  state.targets = [{ targetId: "SW2", type: "service_worker", url: "chrome-extension://abc/sw.js" }];
  emit({ method: "Target.targetCreated", params: { targetInfo: { targetId: "SW2", type: "service_worker", url: "chrome-extension://abc/sw.js" } } });
  for (let i = 0; i < 50 && !bridge.available(); i++) await sleep(10);
  assert.equal(bridge.available(), true);
  assert.equal(bridge.downSince, undefined);
  assert.deepEqual(heard, [false, true]);
  assert.equal(await bridge.layer("T", { mode: "agent" }), true);
});

test("bridge: a worker that is detached but still there is found again without any call (right after the extension was loaded)", async () => {
  const { bridge, emit } = bridgeRig();
  await bridge.start();
  const heard = [];
  bridge.onAvailability((up) => heard.push(up));
  const sessionId = bridge.session.sessionId;
  emit({ method: "Target.detachedFromTarget", params: { sessionId, targetId: "SW1" } });
  assert.equal(bridge.available(), false, "detached: down");
  for (let i = 0; i < 100 && !bridge.available(); i++) await sleep(10);
  assert.equal(bridge.available(), true, "found again by itself");
  assert.deepEqual(heard, [false, true]);
  await bridge.stop();
});

test("bridge: an attach that never completes is given up and tried again, not waited for for ever", async () => {
  const { state, bridge, emit } = bridgeRig();
  assert.equal((await bridge.start()).ok, true);
  const heard = [];
  bridge.onAvailability((up) => heard.push(up));
  // the worker is restarted: a new target whose first answer never comes
  state.hangEnable = 1;
  state.targets = [{ targetId: "SW2", type: "service_worker", url: "chrome-extension://abc/sw.js" }];
  emit({ method: "Target.targetCreated", params: { targetInfo: state.targets[0] } });
  for (let i = 0; i < 400 && heard.length < 2; i++) await sleep(10);
  assert.deepEqual(heard, [false, true], "down while it hangs, up when the next try got through");
  assert.equal(bridge.available(), true);
  assert.equal(await bridge.layer("T", { mode: "agent" }), true);
  await bridge.stop();
});

test("bridge: a worker that restarts while the first calls after attaching run does not leave the bridge waiting for itself", async () => {
  const { state, bridge, emit } = bridgeRig();
  assert.equal((await bridge.start()).ok, true);
  const heard = [];
  bridge.onAvailability((up) => heard.push(up));
  // a new worker: attaching works, its first call (flush) never answers, then Chrome detaches the session
  state.hangFlush = 1;
  state.targets = [{ targetId: "SW2", type: "service_worker", url: "chrome-extension://abc/sw.js" }];
  emit({ method: "Target.targetCreated", params: { targetInfo: state.targets[0] } });
  for (let i = 0; i < 100 && bridge.session?.sessionId !== "s2"; i++) await sleep(5);
  assert.equal(bridge.session?.sessionId, "s2", "the new session is up");
  const t0 = Date.now();
  emit({ method: "Target.detachedFromTarget", params: { sessionId: "s2", targetId: "SW2" } });
  for (let i = 0; i < 300 && !(heard.at(-1) === true && bridge.available()); i++) await sleep(10);
  assert.equal(bridge.available(), true, "found again by the recovery, not stuck behind the attach that waits for the call");
  assert.ok(Date.now() - t0 < 2000, `quickly (${Date.now() - t0} ms), not after the call timeout`);
  assert.equal(await bridge.layer("T", { mode: "agent" }), true);
  await bridge.stop();
});

// ------------------------------------------------------------------ control comes back with the extension

function returnRig({ downSince }) {
  const listeners = { control: new Set(), closed: new Set(), avail: new Set() };
  const spaces = new Map([[7, { id: 7, ownership: "agentDelegatedToUser" }]]);
  const gave = [];
  const inputs = new Map();
  const bridge = { downSince, onAvailability: (l) => (listeners.avail.add(l), () => listeners.avail.delete(l)) };
  const registry = {
    get: (id) => spaces.get(id),
    events: { on: (event, l) => (listeners[event]?.add(l), () => listeners[event]?.delete(l)) },
  };
  const ret = attachExtensionReturn({ registry, control: { giveBack: async (id, source) => void gave.push([id, source]) }, bridge, lastUserInputAt: (id) => inputs.get(id), slackMs: 20_000 });
  return {
    ret,
    gave,
    bridge,
    spaces,
    inputs,
    control: (e) => listeners.control.forEach((l) => l({ at: Date.now(), ...e })),
    up: () => listeners.avail.forEach((l) => l(true)),
    down: () => listeners.avail.forEach((l) => l(false)),
  };
}
const SYSTEM_HANDOFF = { spaceId: 7, from: "agent", to: "agentDelegatedToUser", source: "system", reason: "manual_takeover" };

test("extension return: a system hand-off while the extension was gone goes back to the agent when it is back", async () => {
  const r = returnRig({ downSince: Date.now() - 5000 });
  r.control(SYSTEM_HANDOFF);
  assert.deepEqual(r.ret.waiting(), [7]);
  assert.equal(r.ret.noteOf(7), EXTENSION_WAIT_NOTE, "the agent is told why, and that it returns by itself");
  assert.match(EXTENSION_WAIT_NOTE, /extension is off/);
  assert.match(EXTENSION_WAIT_NOTE, /comes back to the agent by itself/);
  r.down();
  assert.deepEqual(r.gave, [], "nothing while it is still gone");
  r.up();
  await sleep(5);
  assert.deepEqual(r.gave, [[7, "system"]]);
  assert.deepEqual(r.ret.waiting(), []);
  assert.equal(r.ret.noteOf(7), undefined);
});

test("extension return: a hand-off the extension has nothing to do with, or one the person acted on, is not returned", async () => {
  // the stall watcher, but the extension was fine (never down)
  const fine = returnRig({ downSince: undefined });
  fine.control(SYSTEM_HANDOFF);
  fine.up();
  assert.deepEqual(fine.gave, []);
  // the agent's own hand-off, or the person's take-over, while the extension is gone
  for (const source of ["agent", "window-input", "window-button", "app"]) {
    const r = returnRig({ downSince: Date.now() - 1000 });
    r.control({ ...SYSTEM_HANDOFF, source });
    r.up();
    assert.deepEqual(r.gave, [], source);
  }
  // a system hand-off long before the extension was gone
  const old = returnRig({ downSince: Date.now() });
  old.control({ ...SYSTEM_HANDOFF, at: Date.now() - 120_000 });
  old.up();
  assert.deepEqual(old.gave, []);
  // the person used the page in the meantime
  const used = returnRig({ downSince: Date.now() - 1000 });
  used.control(SYSTEM_HANDOFF);
  used.inputs.set(7, Date.now() + 10);
  used.up();
  await sleep(5);
  assert.deepEqual(used.gave, [], "the person acted: it stays with them");
  // the person took control for real (or gave it back) while waiting
  const took = returnRig({ downSince: Date.now() - 1000 });
  took.control(SYSTEM_HANDOFF);
  took.control({ spaceId: 7, from: "agentDelegatedToUser", to: "agent", source: "window-button", by: "user" });
  assert.deepEqual(took.ret.waiting(), []);
  took.up();
  assert.deepEqual(took.gave, []);
  // no longer waiting with the person when it is back
  const gone = returnRig({ downSince: Date.now() - 1000 });
  gone.control(SYSTEM_HANDOFF);
  gone.spaces.set(7, { id: 7, ownership: "agent" });
  gone.up();
  assert.deepEqual(gone.gave, []);
});
