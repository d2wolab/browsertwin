// 305 N1: icon-only controls get `[inferred: close]` (a fixed word, never page text); N2: an over-long snapshot folds
// long lists first so the page's later parts (a result list under long filter lists) still show.
import test from "node:test";
import assert from "node:assert/strict";
import { renderApc, applyLocators, createSnapshotEngine } from "../dist/index.js";
import { INFER_FUNCTION_SOURCE, INFERRED_WORDS } from "../dist/infer.js";
import { parseSnapshotLine, validateSnapshot } from "../../../test/lib/snapshot-grammar.mjs";

/** The line grammar of a folded snapshot (its ref ids keep their unfolded numbers, so they have gaps). */
function grammarOnly(snap) {
  let prev = -1;
  for (const line of snap.content.trimEnd().split("\n")) {
    const p = parseSnapshotLine(line);
    assert.equal(p.rest, "", line);
    assert.ok(p.indent % 2 === 0 && p.indent / 2 <= prev + 1, line);
    prev = p.indent / 2;
  }
}

const CA = { ROOT: 1, CONTAINER: 2, UNORDERED_LIST: 7, TEXT: 20, ANCHOR: 22, LIST_ITEM: 23, FORM_CONTROL: 24, SVG_ROOT: 25 };
let nextId = 1;
const node = (type, extra = {}, children = []) => ({
  type, domId: extra.domId ?? nextId++, ariaRole: 0, hasInteraction: false, focusable: false, clickable: false, disabled: false, tabbable: false,
  clickabilityReasons: [], annotatedRoles: [], children, outer: { x: 0, y: 0, w: 10, h: 10 }, visible: { x: 0, y: 0, w: 10, h: 10 }, ...extra,
});
const text = (t, extra) => node(CA.TEXT, { text: t, ...extra });
const clickable = (children, extra = {}) => node(CA.CONTAINER, { clickable: true, hasInteraction: true, clickabilityReasons: [1], ...extra }, children);
const button = (label, extra = {}) => node(CA.FORM_CONTROL, { label, focusable: true, formControl: { type: 16, fieldName: "", placeholder: "", checked: false }, ...extra });
const checkbox = (label) => node(CA.FORM_CONTROL, { label, focusable: true, formControl: { type: 2, fieldName: "", placeholder: "", checked: false } });
const page = (...children) => ({ root: node(CA.ROOT, {}, children), mainFrameUrl: "http://127.0.0.1/" });

test("render: an icon-only control is marked; with an inferred word it shows as a state before the ref", () => {
  const x = node(CA.FORM_CONTROL, { label: "", focusable: true, formControl: { type: 16, fieldName: "", placeholder: "", checked: false } }, [node(CA.SVG_ROOT)]);
  const named = button("검색");
  const r = renderApc(page(x, named));
  const icon = r.refs.filter((f) => f.icon).map((f) => f.refId);
  assert.equal(icon.length, 1, JSON.stringify(r.refs));
  const plain = applyLocators(r.content, new Map());
  assert.ok(!plain.includes("inferred"), plain);
  assert.ok(!plain.includes("\u0000"), "no placeholder left");
  const out = applyLocators(r.content, new Map(), new Map(), new Map([[icon[0], "close"]]));
  assert.match(out, new RegExp(`button \\[inferred: close\\] \\[ref=${icon[0]}\\]`), out);
  validateSnapshot({ content: out, refs: r.refs });
  const weak = applyLocators(r.content, new Map(), new Map(), new Map([[icon[0], "close?"]]));
  assert.match(weak, /\[inferred: close\?\]/);
  // What the word came from is shown next to it (a fixed list of kinds, never page text).
  const from = applyLocators(r.content, new Map(), new Map(), new Map([[icon[0], "close from class"]]));
  assert.match(from, new RegExp(`button \\[inferred: close from class\\] \\[ref=${icon[0]}\\]`), from);
  validateSnapshot({ content: from, refs: r.refs });
  assert.ok(!applyLocators(r.content, new Map(), new Map(), new Map([[icon[0], "close from 팝업"]])).includes("inferred"), "a source outside [a-z-] is dropped");
  validateSnapshot({ content: weak, refs: r.refs });
  // Only a plain word gets in (the engine also keeps only INFERRED_WORDS).
  assert.ok(!applyLocators(r.content, new Map(), new Map(), new Map([[icon[0], 'x"] [ref=9']])).includes("inferred"));
  // The compat format never marks (byte-for-byte compat text).
  assert.ok(!renderApc(page(clickable([node(CA.SVG_ROOT)])), { format: "compat" }).refs.some((f) => f.icon));
});

test("render: a control with text or a named node under it is no icon; a page name like \"[inferred: close]\" stays quoted", () => {
  const r = renderApc(page(button("[inferred: close]"), clickable([text("닫기")])));
  assert.ok(!r.refs.some((f) => f.icon), JSON.stringify(r.refs));
  const out = applyLocators(r.content, new Map());
  assert.match(out, /button "\[inferred: close\]" \[ref=\d+\]/);
  grammarOnly({ content: out });
});

/** Minimal element for the inference rules (what INFER_FN reads). */
class El {
  constructor(localName, { attrs = {}, text = "", rect = [0, 0, 24, 24], style = "static", parent = null } = {}) {
    Object.assign(this, { nodeType: 1, localName, attrs, ownText: text, r: rect, style, parentElement: parent, children: [] });
    parent?.children.push(this);
  }
  getAttribute(n) {
    return this.attrs[n] ?? null;
  }
  get textContent() {
    return this.ownText + this.children.map((c) => c.textContent).join("");
  }
  querySelectorAll() {
    const out = [];
    const walk = (e) => e.children.forEach((c) => (out.push(c), walk(c)));
    walk(this);
    return out;
  }
  closest(sel) {
    for (let n = this; n; n = n.parentElement) if (n.localName === sel) return n;
    return null;
  }
  getBoundingClientRect() {
    const [x, y, w, h] = this.r;
    return { left: x, top: y, width: w, height: h, right: x + w, bottom: y + h };
  }
}
function infer(...els) {
  const body = new El("body");
  const fn = new Function("document", "getComputedStyle", `return (${INFER_FUNCTION_SOURCE})`)({ body, documentElement: {} }, (e) => ({ position: e.style }));
  return { body, out: fn([...INFERRED_WORDS], ...els) };
}

test("inference: class, svg <use>, svg <title>, image file name, icon font word and a × glyph give a word", () => {
  const body = new El("body");
  const a = new El("div", { attrs: { class: "popup_btnClose" }, parent: body });
  new El("svg", { parent: a });
  const b = new El("button", { parent: body });
  const svg = new El("svg", { parent: b });
  new El("use", { attrs: { href: "/sprite.svg#icon-search" }, parent: svg });
  const c = new El("a", { parent: body });
  const s2 = new El("svg", { parent: c });
  new El("title", { text: "메뉴 열기", parent: s2 });
  const d = new El("button", { parent: body });
  new El("img", { attrs: { src: "https://cdn.example/ico/arrow_next.png?v=2", alt: "" }, parent: d });
  const e = new El("span", { parent: body });
  new El("i", { attrs: { class: "material-icons" }, text: "close", parent: e });
  const f = new El("button", { text: "×", parent: body });
  const g = new El("div", { attrs: { class: "sc-a1b2c3 kXyZ" }, parent: body });
  const h = new El("div", { attrs: { class: "display-flex overflow-hidden float-left cross-sell" }, parent: body });
  assert.deepEqual(infer(a, b, c, d, e, f, g, h).out, ["close|class", "search|svg", "menu|svg", "next|image", "close|icon-font", "close|glyph", null, null]);
});

test("inference: no clue, but a small square control in a layer's top right corner is close?; elsewhere nothing", () => {
  const body = new El("body");
  const layer = new El("div", { style: "fixed", rect: [100, 100, 600, 400], parent: body });
  const inner = new El("div", { parent: layer, rect: [100, 100, 600, 400] });
  const corner = new El("div", { attrs: { class: "sc-q9w8e7" }, rect: [660, 110, 28, 28], parent: inner });
  new El("svg", { parent: corner });
  const middle = new El("div", { rect: [380, 280, 28, 28], parent: inner });
  const wide = new El("div", { rect: [600, 110, 90, 20], parent: inner });
  const page = new El("div", { rect: [660, 110, 28, 28], parent: body }); // not in a layer
  const nextTo = new El("div", { rect: [624, 110, 28, 28], parent: inner }); // an icon left of the X
  assert.deepEqual(infer(nextTo, corner, middle, wide, page).out, [null, "close?|corner", null, null, null]);
});

/** A shop-like page: a long filter list first, then the result cards. */
function shop(filters, cards) {
  return page(
    node(CA.UNORDERED_LIST, {}, Array.from({ length: filters }, (_, i) => node(CA.LIST_ITEM, {}, [checkbox(`브랜드 ${i} 공식스토어`)]))),
    node(CA.UNORDERED_LIST, {}, Array.from({ length: cards }, (_, i) => node(CA.LIST_ITEM, {}, [node(CA.ANCHOR, { focusable: true, url: `http://127.0.0.1/p/${i}` }, [text(`상품 ${i + 1} 리뷰 (${1000 - i}) 43,900원`)])]))),
  );
}
const ctx = { cdp: async () => { throw new Error("no cdp"); }, pageSessionId: "P", frameSessions: new Map(), targetId: "T" };
const src = (p) => ({ name: "fake", fetch: async () => ({ content: "", page: p }) });

test("engine: over the cap, long lists fold to their first items, so the cards after the filters still show", async () => {
  const p = shop(400, 40);
  const full = await createSnapshotEngine({ hidden: "off", source: src(p), maxChars: 0 }).capture(ctx, {});
  const max = 9000;
  assert.ok(full.content.length > max * 2, String(full.content.length));
  const cut = await createSnapshotEngine({ hidden: "off", source: src(p), maxChars: max, fold: false }).capture(ctx, {});
  assert.ok(!cut.content.includes("상품 1 "), "fold off: the tail cut loses every card");
  const f = await createSnapshotEngine({ hidden: "off", source: src(p), maxChars: max }).capture(ctx, {});
  assert.ok(f.content.length <= max, String(f.content.length));
  for (const n of [1, 2, 3, 4, 5]) assert.ok(f.content.includes(`상품 ${n} 리뷰`), `card ${n}\n${f.content.slice(-1500)}`);
  const lines = f.content.trimEnd().split("\n");
  assert.match(lines.at(-1), new RegExp(`^text "\\[snapshot folded: lists longer than \\d+ items show their first \\d+, \\d+ of ${full.content.length} characters shown`));
  assert.ok(lines.some((l) => /text "\[\+\d+ more items here \(\d+ characters\) not shown: scroll to them and take the viewport snapshot\]"/.test(l)), "marker line");
  grammarOnly(f);
  const shown = new Set(f.content.split("\n").flatMap((l) => [...l.matchAll(/\[ref=(\d+)/g)].map((m) => Number(m[1]))));
  assert.deepEqual(new Set(f.refs.map((r) => r.refId)), shown, "refs are exactly the ones in the text");
  // A snapshot under the cap is not touched.
  const small = await createSnapshotEngine({ hidden: "off", source: src(shop(3, 3)), maxChars: max }).capture(ctx, {});
  assert.ok(!small.content.includes("folded") && !small.content.includes("more items"));
});

test("engine: a list under a ref says which subtree snapshot shows the rest; too long even folded → cut at the end", async () => {
  const list = clickable(Array.from({ length: 300 }, (_, i) => node(CA.LIST_ITEM, {}, [text(`항목 ${i} `.repeat(4))])));
  const f = await createSnapshotEngine({ hidden: "off", source: src(page(list)), maxChars: 4000 }).capture(ctx, {});
  assert.match(f.content, /not shown: snapshot\(\{ scope: 'subtree', root: '@1' \}\) shows them\]"/);
  grammarOnly(f);
  // One very deep chain (nothing to fold) is cut at the end as before.
  let deep = text("끝");
  for (let i = 0; i < 400; i++) deep = node(CA.CONTAINER, {}, [text(`단계 ${i}`), deep]);
  const d = await createSnapshotEngine({ hidden: "off", source: src(page(deep)), maxChars: 3000 }).capture(ctx, {});
  assert.match(d.content.trimEnd().split("\n").at(-1), /^text "\[snapshot cut: /);
});
