// Co-work mode prototype: controller, interceptor, control wrap, config.
import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";

import {
  CoworkController,
  COWORK_DECLINED_MESSAGE,
  COWORK_TIMEOUT_MESSAGE,
  COWORK_WORLD_SOURCE,
  coworkControl,
  coworkFromEnv,
  coworkLabel,
  coworkRegistry,
  coworkOptionsFromEnv,
  createCoworkHandler,
  attachCowork,
} from "../dist/cowork/index.js";
import { readDaemonConfig } from "../dist/compose/config.js";

const FAST = { handbackMs: 40, gestureMs: 20, previewMs: 300, pollMs: 5, preview: true };

function fakePage({ editable = false, shown = true } = {}) {
  const calls = [];
  const page = {
    verdict: undefined,
    calls,
    editableAt: async (t, x, y) => (calls.push(["editableAt", t, x, y]), editable),
    beginText: async (t, text, o) => (calls.push(["beginText", t, text, o.layer]), shown),
    beginClick: async (t) => (calls.push(["beginClick", t]), true),
    keys: async () => (page.verdict ? { outcome: page.verdict } : {}),
    end: async (t, o) => void calls.push(["end", t, !!o?.commit]),
  };
  return page;
}

const input = (spaceId, kind, at = Date.now()) => ({ spaceId, targetId: "T1", kind, source: "content-script", at });

test("user input holds the Space; the agent waits for the hand-back time", async () => {
  const c = new CoworkController({ page: fakePage(), ...FAST });
  assert.equal(c.state("S"), "idle");
  c.onUserInput(input("S", "key"));
  assert.equal(c.state("S"), "user");
  const t0 = Date.now();
  await c.waitFree("S");
  assert.ok(Date.now() - t0 >= 30, "waited");
  assert.equal(c.state("S"), "idle");
  c.onUserInput(input("S", "wheel"));
  const t1 = Date.now();
  await c.waitFree("S");
  assert.ok(Date.now() - t1 < 40, "gesture quiet time is shorter");
});

test("enabledFor limits co-work to some Spaces", () => {
  const c = new CoworkController({ page: fakePage(), ...FAST, enabledFor: (s) => s === "on" });
  c.onUserInput(input("off", "key"));
  assert.equal(c.state("off"), "idle");
  assert.equal(c.isOn("on"), true);
});

test("text preview: → accepts, history kept, page cleared with commit", async () => {
  const page = fakePage();
  const c = new CoworkController({ page, ...FAST });
  const states = [];
  c.on((e) => states.push(e.state + (e.preview ? ":" + e.preview : "")));
  const p = c.previewText("S", "T1", "hello");
  await sleep(10);
  assert.equal(c.state("S"), "preview");
  page.verdict = "accept";
  assert.equal(await p, "accepted");
  assert.deepEqual(c.history("S").map((h) => h.text), ["hello"]);
  assert.deepEqual(page.calls.find((x) => x[0] === "beginText"), ["beginText", "T1", "hello", true]);
  assert.deepEqual(page.calls.at(-1), ["end", "T1", true]);
  assert.deepEqual(states, ["preview:text", "idle"]);
});

test("text preview: decline / timeout / unavailable / pointer elsewhere", async () => {
  const page = fakePage();
  const c = new CoworkController({ page, ...FAST, ghost: "none" });
  const p1 = c.previewText("S", "T1", "x");
  await sleep(10);
  page.verdict = "decline";
  assert.equal(await p1, "declined");
  assert.equal(page.calls.find((x) => x[0] === "beginText")[3], false, "ghost none → no layer");
  assert.deepEqual(page.calls.at(-1), ["end", "T1", false]);
  page.verdict = undefined;
  assert.equal(await c.previewText("S", "T1", "x"), "timeout");
  const c2 = new CoworkController({ page: fakePage({ shown: false }), ...FAST });
  assert.equal(await c2.previewText("S", "T1", "x"), "unavailable");
  const p4 = c.previewText("S", "T1", "x");
  await sleep(10);
  c.onUserInput(input("S", "pointer"));
  assert.equal(await p4, "declined");
});

test("click preview: confirm() accepts, user pointer declines, cursor shown", async () => {
  const page = fakePage();
  const cursor = [];
  const c = new CoworkController({ page, ...FAST, showCursor: async (t, x, y) => void cursor.push([t, x, y]) });
  const p = c.previewClick("S", "T1", 10, 20);
  await sleep(10);
  assert.equal(c.confirm("S"), true);
  assert.equal(await p, "accepted");
  assert.deepEqual(cursor, [["T1", 10, 20]]);
  const p2 = c.previewClick("S", "T1", 10, 20);
  await sleep(10);
  c.onUserInput(input("S", "wheel"));
  assert.equal(await p2, "declined");
  const p3 = c.previewClick("S", "T1", 10, 20);
  await sleep(10);
  c.onUserInput(input("S", "key"));
  await sleep(15);
  assert.equal(c.state("S"), "preview", "keys are judged by the page helper, not by the watcher");
  c.decline("S");
  assert.equal(await p3, "declined");
});

// ------------------------------------------------------------ interceptor

function setup({ editable = false, ownership = "agent", on = true, preview = true } = {}) {
  const page = fakePage({ editable });
  const controller = new CoworkController({ page, ...FAST, preview, enabledFor: () => on });
  const space = { id: "S", ownership, targetIds: ["T1"], reason: undefined };
  const registry = { get: (id) => (id === "S" ? space : undefined) };
  const handler = createCoworkHandler({ controller, registry });
  const ctx = (method, params = {}, extra = {}) => ({ clientKind: "sdk", clientId: "c", spaceId: "S", targetId: "T1", command: { id: 1, method, params, sessionId: "s1" }, ...extra });
  return { page, controller, space, handler, ctx };
}

test("interceptor passes reads, other clients, other Spaces, and co-work off", async () => {
  const { handler, ctx } = setup();
  assert.equal(await handler(ctx("DOM.getDocument")), undefined);
  assert.equal(await handler(ctx("Page.getLayoutMetrics")), undefined);
  assert.equal(await handler(ctx("Input.insertText", { text: "a" }, { clientKind: "internal" })), undefined);
  assert.equal(await handler(ctx("Input.insertText", { text: "a" }, { targetId: "OTHER" })), undefined);
  const off = setup({ on: false });
  assert.equal(await off.handler(off.ctx("Input.insertText", { text: "a" })), undefined);
  const user = setup({ ownership: "agentDelegatedToUser" });
  assert.equal(await user.handler(user.ctx("Input.insertText", { text: "a" })), undefined, "the host's gate answers that one");
});

test("interceptor: insertText becomes a preview; → forwards it, Esc refuses it", async () => {
  const { handler, ctx, page, controller } = setup();
  const p = handler(ctx("Input.insertText", { text: "cde" }));
  await sleep(10);
  assert.equal(controller.state("S"), "preview");
  page.verdict = "accept";
  assert.equal(await p, undefined, "accepted → pass to Chrome unchanged");
  page.verdict = undefined;
  const p2 = handler(ctx("Input.insertText", { text: "cde" }));
  await sleep(10);
  page.verdict = "decline";
  assert.deepEqual(await p2, { kind: "error", code: -32000, message: COWORK_DECLINED_MESSAGE });
  page.verdict = undefined;
  assert.deepEqual(await handler(ctx("Input.insertText", { text: "cde" })), { kind: "error", code: -32000, message: COWORK_TIMEOUT_MESSAGE });
});

test("phase 1 (no preview): insertText and button clicks run without a preview once the person is quiet", async () => {
  const { handler, ctx, page, controller } = setup({ preview: false });
  assert.equal(controller.previewEnabled, false);
  controller.onUserInput(input("S", "key"));
  assert.equal(controller.isUserHolding("S"), true);
  const t0 = Date.now();
  assert.equal(await handler(ctx("Input.insertText", { text: "cde" })), undefined);
  assert.ok(Date.now() - t0 >= 30, "waited for the person first");
  assert.equal(controller.isUserHolding("S"), false);
  assert.equal(await handler(ctx("Input.dispatchMouseEvent", { type: "mousePressed", x: 5, y: 6, button: "left" })), undefined);
  assert.equal(await handler(ctx("Input.dispatchMouseEvent", { type: "mouseReleased", x: 5, y: 6, button: "left" })), undefined);
  assert.deepEqual(page.calls, [], "no preview, no page helper call");
});

test("cut: the person interrupting a mid-action agent stops its input and the rest fails instead of resuming", async () => {
  const interrupted = [];
  const page = fakePage();
  const controller = new CoworkController({ page, ...FAST, preview: false, interrupt: (s) => interrupted.push(s) });
  const space = { id: "S", ownership: "agent", targetIds: ["T1"] };
  const handler = createCoworkHandler({ controller, registry: { get: () => space } });
  const ctx = (method, params = {}) => ({ clientKind: "sdk", clientId: "c", spaceId: "S", targetId: "T1", command: { id: 1, method, params } });
  const INTERRUPTED = { kind: "sendError", message: "Agent input was interrupted because the user started using the page", error_code: "BTWIN_INPUT_INTERRUPTED" };
  // agent is typing
  assert.equal(await handler(ctx("Input.dispatchKeyEvent", { type: "keyDown", key: "a" })), undefined);
  controller.onUserInput(input("S", "pointer"));
  assert.deepEqual(interrupted, ["S"], "in-flight input stopped once");
  assert.equal(controller.isCut("S"), true);
  assert.deepEqual(await handler(ctx("Input.dispatchKeyEvent", { type: "keyDown", key: "b" })), INTERRUPTED, "next key of the same action fails");
  assert.equal(await handler(ctx("Accessibility.getFullAXTree")), undefined, "reads still pass");
  controller.onUserInput(input("S", "key"));
  assert.deepEqual(interrupted, ["S"], "no second interrupt within the same hold");
  await controller.waitFree("S");
  assert.equal(controller.isCut("S"), false);
  assert.equal(await handler(ctx("Input.dispatchKeyEvent", { type: "keyDown", key: "c" })), undefined, "a new action after the hold runs");
});

test("cut: a command already waiting when the person cuts in fails after the wait; an idle agent is not cut", async () => {
  const interrupted = [];
  const controller = new CoworkController({ page: fakePage(), ...FAST, preview: false, cutWindowMs: 200, interrupt: (s) => interrupted.push(s) });
  const space = { id: "S", ownership: "agent", targetIds: ["T1"] };
  const handler = createCoworkHandler({ controller, registry: { get: () => space } });
  const ctx = (method, params = {}) => ({ clientKind: "sdk", clientId: "c", spaceId: "S", targetId: "T1", command: { id: 1, method, params } });
  // idle agent: person types, no cut; agent's later input waits then runs
  controller.onUserInput(input("S", "key"));
  assert.equal(controller.isCut("S"), false);
  assert.deepEqual(interrupted, []);
  assert.equal(await handler(ctx("Input.insertText", { text: "x" })), undefined);
  // fill: focus step passed, insertText waits; person cuts in during the wait → insertText fails
  await sleep(250);
  assert.equal(await handler(ctx("Runtime.callFunctionOn", {})), undefined);
  controller.onUserInput(input("S", "pointer"));
  const r = await handler(ctx("Input.insertText", { text: "late" }));
  assert.equal(r.error_code, "BTWIN_INPUT_INTERRUPTED");
  // a preview is the agent waiting for the person: their keys never cut
  const c2 = new CoworkController({ page: fakePage(), ...FAST, preview: true, interrupt: (s) => interrupted.push("p:" + s) });
  c2.busy("S")();
  const p = c2.previewText("S", "T1", "x");
  await sleep(10);
  c2.onUserInput(input("S", "key"));
  assert.equal(c2.isCut("S"), false);
  c2.decline("S");
  await p;
  assert.equal(interrupted.includes("p:S"), false);
  // the answering key reaches the watcher after the page helper settled the preview: still not a cut
  await sleep(60);
  c2.busy("S")();
  const p2 = c2.previewText("S", "T1", "y");
  await sleep(10);
  c2.confirm("S");
  await p2;
  c2.onUserInput(input("S", "key"));
  assert.equal(c2.isCut("S"), false, "late answer key does not cut");
  assert.equal(interrupted.includes("p:S"), false);
});

test("interceptor: commands wait while the person holds the page (user priority)", async () => {
  const { handler, ctx, controller } = setup();
  controller.onUserInput(input("S", "key"));
  const t0 = Date.now();
  assert.equal(await handler(ctx("Input.dispatchKeyEvent", { type: "keyDown", key: "a" })), undefined);
  assert.ok(Date.now() - t0 >= 30, "waited for the hand-back time");
  const t1 = Date.now();
  controller.onUserInput(input("S", "key"));
  assert.equal(await handler(ctx("Accessibility.getFullAXTree")), undefined);
  assert.ok(Date.now() - t1 < 20, "reads do not wait");
});

test("interceptor: ownership taken during the wait → the host's error", async () => {
  const { handler, ctx, controller, space } = setup();
  controller.onUserInput(input("S", "key"));
  const p = handler(ctx("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 }));
  space.ownership = "agentDelegatedToUser";
  space.reason = "manual_takeover";
  assert.deepEqual(await p, { kind: "sendError", message: "manual_takeover", error_code: "BTWIN_TASK_SPACE_USER_IN_CONTROL" });
});

test("interceptor: field click passes; other click previews; declined press swallows its release", async () => {
  const field = setup({ editable: true });
  assert.equal(await field.handler(field.ctx("Input.dispatchMouseEvent", { type: "mousePressed", x: 5, y: 6, button: "left" })), undefined);
  assert.equal(field.page.calls.some((x) => x[0] === "beginClick"), false);

  const { handler, ctx, controller } = setup();
  const p = handler(ctx("Input.dispatchMouseEvent", { type: "mousePressed", x: 5, y: 6, button: "left" }));
  await sleep(10);
  controller.confirm("S");
  assert.equal(await p, undefined);
  assert.equal(await handler(ctx("Input.dispatchMouseEvent", { type: "mouseReleased", x: 5, y: 6, button: "left" })), undefined, "release of a confirmed press goes on");
  const p2 = handler(ctx("Input.dispatchMouseEvent", { type: "mousePressed", x: 5, y: 6, button: "left" }));
  await sleep(10);
  controller.decline("S");
  assert.equal((await p2).kind, "error");
  assert.deepEqual(await handler(ctx("Input.dispatchMouseEvent", { type: "mouseReleased", x: 5, y: 6, button: "left" })), { kind: "respond", result: {} });
  assert.equal(await handler(ctx("Input.dispatchMouseEvent", { type: "mouseReleased", x: 5, y: 6, button: "left" })), undefined, "only once");
});

// ------------------------------------------------------------ wiring

test("coworkControl: window input does not take over a co-work Space; button and app still do", async () => {
  const calls = [];
  const base = {
    takeOver: async (s, src) => (calls.push(["takeOver", s, src]), { spaceId: s }),
    giveBack: async (s, src) => (calls.push(["giveBack", s, src]), { spaceId: s }),
    ack: (s) => calls.push(["ack", s]),
    noteUserScroll: (s) => calls.push(["scroll", s]),
  };
  const registry = { get: (id) => ({ id, ownership: "agent" }) };
  const wrapped = coworkControl(base, { isOn: (s) => s !== "plain" }, registry);
  assert.equal(await wrapped.takeOver("S", "window-input"), undefined);
  assert.equal(await wrapped.takeOver("S", "viewer-input"), undefined);
  await wrapped.takeOver("S", "window-button");
  await wrapped.takeOver("S", "app");
  await wrapped.takeOver("plain", "window-input");
  await wrapped.giveBack("S", "window-button");
  assert.deepEqual(calls, [
    ["takeOver", "S", "window-button"],
    ["takeOver", "S", "app"],
    ["takeOver", "plain", "window-input"],
    ["giveBack", "S", "window-button"],
  ]);
});

test("coworkRegistry: status text shows the person's hold and clears when it runs out", async () => {
  const c = new CoworkController({ page: fakePage(), ...FAST, preview: false });
  const base = { id: "S", ownership: "agent", stateText: "Filling the form", resumePending: false, targetIds: ["T1"] };
  const baseListeners = [];
  const registry = {
    list: () => [base],
    get: (id) => (id === "S" ? base : undefined),
    spaceOfTarget: () => base,
    events: { on: (k, l) => (baseListeners.push([k, l]), () => {}) },
  };
  const r = coworkRegistry(registry, c, "ko");
  const seen = [];
  r.events.on("stateChanged", (e) => seen.push(e.stateText));
  assert.equal(r.get("S").stateText, "Filling the form");
  c.onUserInput(input("S", "key"));
  assert.equal(r.get("S").stateText, coworkLabel("user", "ko"));
  assert.equal(r.list()[0].stateText, "사용자 입력 중 — AI 대기");
  await sleep(80);
  assert.equal(r.get("S").stateText, "Filling the form");
  assert.deepEqual(seen, ["사용자 입력 중 — AI 대기", "Filling the form"]);
  assert.equal(baseListeners.length, 1, "original stateChanged still forwarded");
  base.ownership = "agentDelegatedToUser";
  c.onUserInput(input("S", "key"));
  assert.equal(r.get("S").stateText, "Filling the form", "only agent-owned co-work Spaces are relabelled");
  assert.equal(coworkLabel("idle"), undefined);
  assert.match(coworkLabel("user", "en"), /AI waits/);
  c.dispose();
});

test("attachCowork registers one interceptor and feeds user input; dispose removes all", async () => {
  const handlers = [];
  const listeners = new Map();
  let removed = 0;
  const mux = {
    registerInterceptor: (m, h) => (handlers.push([m, h]), () => removed++),
    internalSession: async () => ({ send: async () => ({}), detach: async () => {} }),
  };
  const watcher = { on: (k, fn) => (listeners.set(k, fn), () => (removed++, listeners.delete(k))) };
  const h = attachCowork({ mux, watcher, registry: { get: () => undefined }, options: FAST });
  assert.equal(handlers.length, 1);
  assert.equal(handlers[0][0], "*");
  listeners.get("userInput")(input("S", "pointer"));
  assert.equal(h.controller.state("S"), "user");
  h.dispose();
  assert.equal(removed, 3);
});

test("auto-confirm (T_auto) accepts after the set time; WWT_COWORK_AUTO_MS parsing", async () => {
  const c = new CoworkController({ page: fakePage(), ...FAST, autoConfirmMs: 30 });
  const t0 = Date.now();
  assert.equal(await c.previewClick("S", "T1", 1, 1), "accepted");
  assert.ok(Date.now() - t0 >= 25);
  assert.deepEqual(coworkOptionsFromEnv({}), {});
  assert.deepEqual(coworkOptionsFromEnv({ WWT_COWORK_AUTO_MS: "1500" }), {}, "auto needs the preview experiment");
  assert.deepEqual(coworkOptionsFromEnv({ WWT_COWORK_PREVIEW: "1" }), { preview: true });
  assert.deepEqual(coworkOptionsFromEnv({ WWT_COWORK_PREVIEW: "1", WWT_COWORK_AUTO_MS: "" }), { preview: true });
  assert.deepEqual(coworkOptionsFromEnv({ WWT_COWORK_PREVIEW: "1", WWT_COWORK_AUTO_MS: "x" }), { preview: true });
  assert.deepEqual(coworkOptionsFromEnv({ WWT_COWORK_PREVIEW: "1", WWT_COWORK_AUTO_MS: "1500" }), { preview: true, autoConfirmMs: 1500 });
});

test("WWT_COWORK: off by default, on only for 1", () => {
  assert.equal(coworkFromEnv({}), false);
  assert.equal(coworkFromEnv({ WWT_COWORK: "true" }), false);
  assert.equal(coworkFromEnv({ WWT_COWORK: "1" }), true);
  assert.equal(readDaemonConfig([], {}).cowork, undefined);
  assert.equal(readDaemonConfig([], { WWT_COWORK: "0" }).cowork, undefined);
  assert.equal(readDaemonConfig([], { WWT_COWORK: "1" }).cowork, true);
});

test("isolated-world source never prevents default and parses", () => {
  assert.doesNotMatch(COWORK_WORLD_SOURCE, /preventDefault|stopPropagation|stopImmediatePropagation/);
  assert.doesNotThrow(() => new Function(`return ${COWORK_WORLD_SOURCE.replace(/\(\)\s*$/, "")}`));
  assert.match(COWORK_WORLD_SOURCE, /isComposing/);
  assert.match(COWORK_WORLD_SOURCE, /mode: "closed"/);
});
