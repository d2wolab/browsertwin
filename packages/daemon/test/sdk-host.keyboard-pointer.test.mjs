/**
 * keyboard-pointer.ts: the agent's pointer goes to the element before fill / press(selector) / selectOption /
 * setInputFiles. Fake CDP: records what the interceptor sends; the isolated-world read returns `point`.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { KeyboardPointer, TARGET_POINT_FN, isKeyboardTargetCall, keyboardPointerFromEnv } from "../dist/sdk-host/keyboard-pointer.js";
import { ProbeWorlds } from "../dist/sdk-host/probe-world.js";

function setup({ mode = "click", point = { top: true, focused: false, text: true, inView: true, hit: true, x: 100, y: 50 }, cut, fn = "function fillPreparation(value, clearFirst) {}" } = {}) {
  const sent = [];
  const input = [];
  const mux = {
    async agentInput(method, params, sessionId) {
      input.push({ method, ...params, sessionId });
      return cut ? { error: { code: -32000, message: cut }, transportError: { message: cut, error_code: "BTWIN_INPUT_INTERRUPTED" } } : { result: {} };
    },
  };
  const ctx = {
    clientKind: "sdk",
    targetId: "T1",
    command: { id: 7, method: "Runtime.callFunctionOn", sessionId: "S1", params: { functionDeclaration: fn, objectId: "main-1", arguments: [] } },
    async forward(method, params) {
      sent.push({ method, params });
      if (method === "DOM.describeNode") return { node: { backendNodeId: 42 } };
      if (method === "Page.createIsolatedWorld") return { executionContextId: 9 };
      if (method === "DOM.resolveNode") return { object: { objectId: "iso-1" } };
      if (method === "Runtime.callFunctionOn") return { result: { value: point } };
      return {};
    },
    emitToClient() {},
  };
  const kp = new KeyboardPointer(mux, new ProbeWorlds(), () => mode);
  return { kp, ctx, sent, input };
}

test("keyboard pointer: a text field that is not focused gets a move and a click before the SDK's call; the call itself passes", async () => {
  const { kp, ctx, sent, input } = setup();
  assert.equal(await kp.intercept(ctx), undefined, "the SDK call is forwarded unchanged");
  assert.deepEqual(input.map((i) => i.type), ["mouseMoved", "mousePressed", "mouseReleased"]);
  assert.ok(input.every((i) => i.method === "Input.dispatchMouseEvent" && i.x === 100 && i.y === 50 && i.sessionId === "S1"));
  assert.equal(kp.last.get("S1"), "clicked");
  const read = sent.find((m) => m.method === "Runtime.callFunctionOn");
  assert.equal(read.params.functionDeclaration, TARGET_POINT_FN);
  assert.equal(read.params.objectId, "iso-1", "the element is read in the isolated world, not the main world");
  assert.ok(sent.some((m) => m.method === "DOM.resolveNode" && m.params.executionContextId === 9));
});

test("keyboard pointer: move mode, and non-text controls in click mode, get the move only", async () => {
  const a = setup({ mode: "move" });
  await a.kp.intercept(a.ctx);
  assert.deepEqual(a.input.map((i) => i.type), ["mouseMoved"]);
  const b = setup({ point: { top: true, focused: false, text: false, inView: true, hit: true, x: 10, y: 10 }, fn: "function selectOptionsForAction(choices) {}" });
  await b.kp.intercept(b.ctx);
  assert.deepEqual(b.input.map((i) => i.type), ["mouseMoved"]);
  assert.equal(b.kp.last.get("S1"), "moved");
});

test("keyboard pointer: focused, other frame, off screen or covered elements and off mode send no input", async () => {
  for (const [point, want] of [
    [{ top: true, focused: true, text: true, inView: true, hit: true, x: 1, y: 1 }, "skip:focused"],
    [{ top: false }, "skip:frame"],
    [{ top: true, focused: false, text: true, inView: false }, "skip:offscreen"],
    [{ top: true, focused: false, text: true, inView: true, hit: false, x: 1, y: 1 }, "skip:covered"],
  ]) {
    const s = setup({ point });
    assert.equal(await s.kp.intercept(s.ctx), undefined);
    assert.equal(s.input.length, 0, want);
    assert.equal(s.kp.last.get("S1"), want);
  }
  const off = setup({ mode: "off" });
  await off.kp.intercept(off.ctx);
  assert.equal(off.sent.length + off.input.length, 0, "off: nothing sent at all");
});

test("keyboard pointer: other callFunctionOn calls are not touched", async () => {
  const s = setup({ fn: "function readFilledValue() {}" });
  await s.kp.intercept(s.ctx);
  assert.equal(s.sent.length + s.input.length, 0);
  assert.equal(isKeyboardTargetCall({ functionDeclaration: "function focusElementForAction() {", objectId: "x" }), true);
  assert.equal(isKeyboardTargetCall({ functionDeclaration: "function focusElementForAction() {" }), false, "needs an element");
  assert.equal(isKeyboardTargetCall({ functionDeclaration: "() => document.title", objectId: "x" }), false);
});

test("keyboard pointer: a person's input that cuts the move fails the SDK action with the same SDK error code", async () => {
  const s = setup({ cut: "Agent input was interrupted because the user started using the page" });
  const d = await s.kp.intercept(s.ctx);
  assert.deepEqual(d, { kind: "sendError", message: "Agent input was interrupted because the user started using the page", error_code: "BTWIN_INPUT_INTERRUPTED" });
  assert.equal(s.input.length, 1, "no click after the cut move");
});

test("keyboard pointer: WWT_KEYBOARD_POINTER override", () => {
  assert.equal(keyboardPointerFromEnv({ WWT_KEYBOARD_POINTER: "Off" }), "off");
  assert.equal(keyboardPointerFromEnv({ WWT_KEYBOARD_POINTER: "move" }), "move");
  assert.equal(keyboardPointerFromEnv({ WWT_KEYBOARD_POINTER: "x" }), undefined);
  assert.equal(keyboardPointerFromEnv({}), undefined);
});
