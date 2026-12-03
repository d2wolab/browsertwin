/**
 * obstruction.ts: clearer "covered" errors. The SDK's retry rule mirror, the texts, and the
 * interceptor's answers on a fake CDP.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { COVER_NEXT_STEP, ObstructionHints, PointLoop, coverMessage, isBlockerProbe, isPointCall, withNextStep } from "../dist/sdk-host/obstruction.js";
import { ProbeWorlds } from "../dist/sdk-host/probe-world.js";

const W = (x = 100, y = 100, deltaY = 400) => ({ x, y, deltaX: 0, deltaY });
const POINT_FN = "async function() {\n const scroll = scrollRequestForPoint(this, point);\n if (scroll) return { scroll }; }";

test("obstruction: PointLoop gives up exactly where the SDK's bringIntoView does", () => {
  const same = new PointLoop();
  assert.equal(same.scroll(W()), false, "first request: wheel");
  assert.equal(same.scroll(W()), false, "same again: the SDK falls back to DOM.scrollIntoViewIfNeeded");
  assert.equal(same.scroll(W()), false, "after the fallback the SDK forgot the previous one: wheel");
  assert.equal(same.scroll(W()), true, "same again after the fallback: give-up");
  const moving = new PointLoop();
  for (let i = 0; i < 6; i++) assert.equal(moving.scroll(W(100, 100, 400 - i * 10)), false, `attempt ${i}`);
  assert.equal(moving.scroll(W(100, 100, 1)), true, "attempt 6 is the last");
  assert.equal(new PointLoop().scroll({ x: NaN, y: 1, deltaX: 0, deltaY: 1 }), true, "non-finite request");
});

test("obstruction: texts name the cover, the layers and the next step; off-screen keeps the SDK words", () => {
  assert.equal(
    coverMessage({ where: "inside", top: 418, vh: 813, layers: 6, by: 'dialog "공지"', wheelBy: null }),
    `element is covered by dialog "공지" and 5 more layers (it is inside the viewport, top 418 of 813); ${COVER_NEXT_STEP}`,
  );
  assert.match(coverMessage({ where: "below", top: 1400, vh: 800, layers: 0, by: null, wheelBy: '<div id="p2">' }), /scroll box did not scroll because <div id="p2"> covers it; close/);
  assert.match(coverMessage({ where: "below", top: 3000, vh: 800, layers: 0, by: null, wheelBy: null }), /^element is not visible in the viewport \(it is below the viewport, top 3000 of 800/);
  assert.equal(coverMessage(undefined), undefined);
});

test("obstruction: call and probe matchers; the blocker answer gets the next step", () => {
  assert.equal(isPointCall({ functionDeclaration: POINT_FN, objectId: "o" }), true);
  assert.equal(isPointCall({ functionDeclaration: POINT_FN }), false);
  assert.equal(isPointCall({ functionDeclaration: "function fillPreparation(){}", objectId: "o" }), false);
  const probe = '(() => { for (const element of Array.from(x || [])) { return describeHitTarget(interceptor) + " intercepts pointer events"; } })()';
  assert.equal(isBlockerProbe({ expression: probe }), true);
  assert.equal(isBlockerProbe({ expression: "document.title" }), false);
  assert.deepEqual(withNextStep({ result: { type: "string", value: '<div id="x"> intercepts pointer events' } }).result.value, `<div id="x"> intercepts pointer events; ${COVER_NEXT_STEP}`);
  assert.deepEqual(withNextStep({ result: { type: "object", subtype: "null", value: null } }), { result: { type: "object", subtype: "null", value: null } });
});

function rig(answers, cover) {
  const sent = [];
  let i = 0;
  const ctx = (n) => ({
    clientKind: "sdk",
    clientId: "c1",
    targetId: "T",
    command: { id: n, method: "Runtime.callFunctionOn", sessionId: "S", params: { functionDeclaration: POINT_FN, objectId: "el-1", returnByValue: true, awaitPromise: true } },
    async forward(method, params) {
      sent.push(method);
      if (method === "Runtime.callFunctionOn" && params.objectId === "el-1") return { result: { type: "object", value: answers[i++] } };
      if (method === "DOM.describeNode") return { node: { backendNodeId: 5 } };
      if (method === "Page.createIsolatedWorld") return { executionContextId: 3 };
      if (method === "DOM.resolveNode") return { object: { objectId: "iso" } };
      if (method === "Runtime.callFunctionOn") return { result: { value: cover } };
      return {};
    },
  });
  return { hints: new ObstructionHints(new ProbeWorlds()), ctx, sent };
}

test("obstruction: answers pass through unchanged until the give-up, which names what covers the element", async () => {
  const cover = { where: "inside", top: 418, vh: 813, layers: 1, by: '<div id="pop">', wheelBy: null };
  const r = rig([{ scroll: W() }, { scroll: W() }, { scroll: W() }, { scroll: W() }], cover);
  for (let n = 1; n <= 3; n++) assert.deepEqual((await r.hints.intercept(r.ctx(n))).result.result.value, { scroll: W() }, `answer ${n} unchanged`);
  await new Promise((res) => setTimeout(res, 0));
  assert.match(r.hints.hintFor("c1").text, /covered by <div id="pop">/, "the worker can read it before the give-up (SDK time-out)");
  const last = await r.hints.intercept(r.ctx(4));
  assert.match(last.result.result.value.error, /^element is covered by <div id="pop"> \(it is inside the viewport, top 418 of 813\); close/);
});

test("obstruction: a point answer and an intercepts error", async () => {
  const r = rig([{ x: 1, y: 2 }, { error: '<div id="b"> intercepts pointer events' }], null);
  assert.deepEqual((await r.hints.intercept(r.ctx(1))).result.result.value, { x: 1, y: 2 });
  assert.equal((await r.hints.intercept(r.ctx(2))).result.result.value.error, `<div id="b"> intercepts pointer events; ${COVER_NEXT_STEP}`);
});
