/**
 * cover-relay.ts: a click on the target's own label or same-name twin counts; a hover menu under the pointer is
 * moved off once. The relay rules run on a small fake DOM here; real pages are checked by a real-Chrome test.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { HoverAway, RELAY_MARK, coverRelayEnabled, patchHitHelpers, relayPatch, relaySend } from "../dist/sdk-host/cover-relay.js";
import { ProbeWorlds } from "../dist/sdk-host/probe-world.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

/** Minimal element: what the relay rules read. */
class El {
  constructor(nodeName, { text = "", attrs = {}, rect = [0, 0, 100, 30], parent = null, control = null } = {}) {
    Object.assign(this, { nodeType: 1, nodeName, attrs, text, r: rect, parentElement: parent, control, children: [] });
    parent?.children.push(this);
  }
  getAttribute(n) {
    return this.attrs[n] ?? null;
  }
  contains(o) {
    for (let n = o; n; n = n.parentElement) if (n === this) return true;
    return false;
  }
  closest(sel) {
    const parts = sel.split(",").map((s) => s.trim());
    for (let n = this; n; n = n.parentElement) {
      for (const p of parts) {
        const m = /^([a-z]+)?(?:\[([a-z-]+)(?:=([a-z]+))?\])?$/.exec(p);
        if (!m) continue;
        const [, tag, attr, val] = m;
        if (tag && n.nodeName.toLowerCase() !== tag) continue;
        if (attr && (n.getAttribute(attr) === null || (val && n.getAttribute(attr) !== val))) continue;
        if (!tag && !attr) continue;
        return n;
      }
    }
    return null;
  }
  get innerText() {
    return this.text;
  }
  get textContent() {
    return this.text;
  }
  getBoundingClientRect() {
    const [x, y, w, h] = this.r;
    return { left: x, top: y, width: w, height: h, right: x + w, bottom: y + h };
  }
}

/** An SDK-shaped script: its own hit rule says "intercepted" unless the hit is the target or inside it. */
const SDK = (body) => `function (target, hit, list) {
  const document = { documentElement: {}, body: {} };
  function interceptingElementAtPoint(target, point) {
    return target.contains(hit) ? null : hit;
  }
  ${body}
}`;
const run = (src, ...args) => new Function(`return (${src})`)()(...args);

test("cover relay: the patch anchors are in the SDK bundle this daemon ships with", () => {
  const bundle = readFileSync(join(root, "dist", "sdk", "index.js"), "utf8");
  assert.ok(bundle.includes("function interceptingElementAtPoint(target, point) {"), "hit-test helper");
  assert.ok(bundle.includes("return __btwinActionableMatches;"), "candidate filter");
});

test("cover relay: patch once, leave other scripts alone; switch", () => {
  const src = SDK("return interceptingElementAtPoint(target, null);");
  const once = patchHitHelpers(src);
  assert.ok(once?.includes(RELAY_MARK));
  assert.equal(patchHitHelpers(once), undefined, "not twice");
  assert.equal(patchHitHelpers("function () { return document.title; }"), undefined);
  assert.equal(coverRelayEnabled({}), true);
  assert.equal(coverRelayEnabled({ WWT_COVER_RELAY: "0" }), false);
});

test("cover relay: the target's own label (wrapping it or for= it) takes the click", () => {
  const check = patchHitHelpers(SDK("return interceptingElementAtPoint(target, null);"));
  const label = new El("LABEL", { text: "편도" });
  const input = new El("INPUT", { parent: label, attrs: { type: "radio" } });
  const face = new El("SPAN", { parent: label, text: "편도" });
  label.control = input;
  assert.equal(run(check, input, face), null, "label wraps the input: relayed");
  const other = new El("LABEL", { text: "왕복" });
  const otherFace = new El("SPAN", { parent: other, text: "왕복" });
  other.control = new El("INPUT");
  assert.equal(run(check, input, otherFace), otherFace, "another radio's label: still covered");
  // the target is a label, its own input on top
  const l2 = new El("LABEL", { text: "동의" });
  const i2 = new El("INPUT");
  l2.control = i2;
  assert.equal(run(check, l2, i2), null);
});

test("cover relay: a same-name twin control takes the click; another name, a big layer, a dialog do not", () => {
  const check = patchHitHelpers(SDK("return interceptingElementAtPoint(target, null);"));
  const li = new El("LI");
  const span = new El("SPAN", { parent: li, text: "리뷰 많은순", rect: [0, 0, 80, 30] });
  const twin = new El("BUTTON", { parent: li, attrs: { "aria-label": "리뷰 많은순" }, rect: [0, 0, 110, 30] });
  assert.equal(run(check, span, twin), null);
  const other = new El("BUTTON", { parent: li, attrs: { "aria-label": "낮은 가격순" } });
  assert.equal(run(check, span, other), other);
  const big = new El("BUTTON", { parent: li, attrs: { "aria-label": "리뷰 많은순" }, rect: [0, 0, 1200, 800] });
  assert.equal(run(check, span, big), big, "a large layer with that name is no twin");
  const dlg = new El("DIV", { attrs: { role: "dialog" } });
  const inDialog = new El("BUTTON", { parent: dlg, attrs: { "aria-label": "리뷰 많은순" } });
  assert.equal(run(check, span, inDialog), inDialog, "never through a dialog");
  const disabled = new El("BUTTON", { parent: li, attrs: { "aria-label": "리뷰 많은순", "aria-disabled": "true" } });
  assert.equal(run(check, span, disabled), disabled);
});

test("cover relay: matches that pass only by relay are dropped when another passes on its own", () => {
  const filter = patchHitHelpers(
    SDK(`const __btwinActionableMatches = list.filter((e) => !interceptingElementAtPoint(e, null));
            return __btwinActionableMatches;`),
  );
  const p = new El("P");
  const span = new El("SPAN", { parent: p, text: "정렬", rect: [0, 0, 40, 30] });
  const button = new El("BUTTON", { parent: p, text: "정렬", rect: [0, 0, 110, 30] });
  // the hit is the button: the button passes on its own, the span only by relay → the button alone
  assert.deepEqual(run(filter, null, button, [span, button]), [button]);
  // only the span matched: it passes by relay
  assert.deepEqual(run(filter, null, button, [span]), [span]);
});

test("cover relay: the patched command is what reaches Chrome", async () => {
  const sent = [];
  const params = { functionDeclaration: SDK("return 1;"), objectId: "o" };
  const ctx = { command: { id: 1, method: "Runtime.callFunctionOn", sessionId: "S", params }, forward: async (m, p) => (sent.push(p), { result: { value: 7 } }) };
  assert.equal(relayPatch(ctx), undefined);
  assert.ok(ctx.command.params.functionDeclaration.includes(RELAY_MARK));
  assert.equal(params.functionDeclaration.includes(RELAY_MARK), false, "the client's own object is not changed");
  const d = await relaySend(ctx);
  assert.deepEqual(d, { kind: "respond", result: { result: { value: 7 } } });
  assert.ok(sent[0].functionDeclaration.includes(RELAY_MARK));
  const plain = { command: { id: 2, method: "Runtime.evaluate", sessionId: "S", params: { expression: "1" } }, forward: async () => ({}) };
  relayPatch(plain);
  assert.equal(await relaySend(plain), undefined, "not patched: the mux sends it as before");
});

function hoverRig(answer) {
  const moves = [];
  const mux = { agentInput: async (m, p) => (moves.push(p), { result: {} }) };
  const ctx = {
    command: { sessionId: "S" },
    targetId: "T",
    async forward(method) {
      if (method === "DOM.describeNode") return { node: { backendNodeId: 5 } };
      if (method === "Page.createIsolatedWorld") return { executionContextId: 3 };
      if (method === "DOM.resolveNode") return { object: { objectId: "iso" } };
      if (method === "Runtime.callFunctionOn" || method === "Runtime.evaluate") return { result: { value: answer } };
      return {};
    },
  };
  let now = 1000;
  const hover = new HoverAway(mux, new ProbeWorlds(), 0, () => now);
  return { hover, ctx, moves, tick: (ms) => (now += ms) };
}

test("hover away: moves the agent's pointer once per action, to the free point", async () => {
  const r = hoverRig({ x: 300, y: 420 });
  assert.equal(await r.hover.fromElement(r.ctx, "S", "el"), true);
  assert.deepEqual(r.moves, [{ type: "mouseMoved", x: 300, y: 420, button: "none", buttons: 0 }]);
  assert.equal(await r.hover.fromElement(r.ctx, "S", "el"), false, "not again within the same action");
  r.tick(5000);
  assert.equal(await r.hover.fromElements(r.ctx, "S", "[document.body]"), true, "a later action may move again");
  assert.equal(r.moves.length, 2);
});

test("hover away: a dialog, a backdrop or no pointer over the cover: nothing moves", async () => {
  for (const why of ["dialog", "backdrop", "pointer", "room"]) {
    const r = hoverRig({ why });
    assert.equal(await r.hover.fromElement(r.ctx, "S", "el"), false, why);
    assert.equal(r.moves.length, 0);
    assert.equal(r.hover.last.get("S"), `skip:${why}`);
  }
  const none = new HoverAway({}, new ProbeWorlds());
  assert.equal(await none.fromElement(hoverRig({ x: 1, y: 1 }).ctx, "S", "el"), false, "no input dispatcher");
});
