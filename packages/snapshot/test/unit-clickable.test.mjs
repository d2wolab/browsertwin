// `clickable` refs: elements Chrome reports as clickable (ClickabilityReason) without a role or
// focus — div checkboxes, span buttons. Synthetic APC trees shaped like what Chrome 157 returns
// for test/fixtures/websquare-like.html; no Chrome needed.
import test from "node:test";
import assert from "node:assert/strict";
import { renderApc, applyLocators, decodeApc } from "../dist/index.js";
import { GOLDEN_PAGES, loadApc } from "./lib/golden.mjs";

const T = { ROOT: 1, CONTAINER: 2, TEXT: 20, FORM_CONTROL: 24 };
const R = { CLICK_HANDLER: 1, MOUSE_EVENTS: 2, EDITABLE: 4, CURSOR_POINTER: 5, ARIA_ROLE: 6, HOVER: 14 };
let id = 100;
const box = { x: 10, y: 10, w: 80, h: 20 };
function node(type, extra = {}, children = []) {
  return {
    type, domId: id++, ariaRole: 0, hasInteraction: false, focusable: false, clickable: false, disabled: false, tabbable: false,
    clickabilityReasons: [], annotatedRoles: [], outer: box, visible: box, children, ...extra,
  };
}
const text = (t) => node(T.TEXT, { text: t });
const click = (reasons, children, extra = {}) => node(T.CONTAINER, { clickable: true, hasInteraction: true, clickabilityReasons: reasons, ...extra }, children);
const page = (...kids) => ({ root: node(T.ROOT, {}, [node(T.CONTAINER, {}, kids)]), mainFrameUrl: "http://127.0.0.1/x" });
const render = (p, opts) => {
  const r = renderApc(p, opts);
  return { ...r, content: applyLocators(r.content, new Map()) };
};

test("unit clickable: div checkbox and span button get refs, named by their text; the text line is folded in", () => {
  const p = page(
    node(T.FORM_CONTROL, { focusable: true, formControl: { type: 16, fieldName: "", placeholder: "", checked: false } }, [text("조회")]),
    click([R.CLICK_HANDLER, R.CURSOR_POINTER], [text("일반용역")]),
    click([R.CURSOR_POINTER], [text("물품")]),
  );
  const r = render(p);
  assert.match(r.content, /^ {2}button \[ref=1\]\n {4}text "조회"\n {2}clickable "일반용역" \[ref=2\]\n {2}clickable "물품" \[ref=3\]\n$/m);
  assert.deepEqual(r.refs.map((x) => [x.refId, x.role, x.name, x.click]), [[1, "button", "", undefined], [2, "clickable", "일반용역", 1], [3, "clickable", "물품", 1]]);
});

test("unit clickable: reference refs keep their numbers; clickable refs are numbered after them", () => {
  const p = page(
    click([R.CLICK_HANDLER], [text("A")]),
    node(T.FORM_CONTROL, { focusable: true, formControl: { type: 10, fieldName: "q", placeholder: "", checked: false } }),
  );
  const r = render(p);
  assert.match(r.content, /clickable "A" \[ref=2\][\s\S]*textbox \[ref=1\]/);
  assert.deepEqual(r.refs.map((x) => x.refId), [1, 2], "refs[] sorted by refId");
});

test("unit clickable: an explicit ARIA role is kept; aria-label wins over text; long text is capped", () => {
  const CHECKBOX = 14; // AXRole checkbox
  const long = "가".repeat(120);
  const p = page(
    click([R.ARIA_ROLE], [text("동의")], { ariaRole: CHECKBOX }),
    click([R.CLICK_HANDLER], [text("x")], { label: "닫기" }),
    click([R.CLICK_HANDLER], [text(long)]),
  );
  const r = render(p);
  assert.ok(r.refs[0].role !== "clickable" && r.refs[0].click === 1, r.content);
  assert.match(r.content, /clickable "닫기" \[ref=2\]\n {4}text "x"/);
  assert.equal(r.refs[2].name, "가".repeat(80) + "…");
  assert.match(r.content, new RegExp(`text "${long}"`), "the full text stays as a child when the name is cut");
});

test("unit clickable: no ref for inherited pointer inside a control, editable text, hover only, zero size, disabled, or with clickables:false", () => {
  const p = page(
    click([R.CLICK_HANDLER, R.CURSOR_POINTER], [click([R.CURSOR_POINTER], [text("inner")]), click([R.CLICK_HANDLER], [text("own handler")])]),
    click([R.EDITABLE], [text("rich text")]),
    click([R.HOVER], [text("hover")]),
    click([R.CLICK_HANDLER], [text("zero")], { outer: { x: 0, y: 0, w: 0, h: 0 } }),
    click([R.CLICK_HANDLER], [text("off")], { disabled: true }),
  );
  const r = render(p);
  assert.deepEqual(r.refs.map((x) => x.name), ["inner own handler", "own handler"]);
  const off = render(p, { clickables: false });
  assert.equal(off.refs.length, 0);
  assert.ok(!off.content.includes("clickable"));
});

test("unit clickable: interactiveOnly keeps clickable refs", () => {
  const r = render(page(click([R.CLICK_HANDLER], [text("일반용역")])), { interactiveOnly: true });
  assert.match(r.content, /^ {2}clickable "일반용역" \[ref=1\]$/m);
});

// Measured bloat on the ten golden pages (ordinary pages): lines and bytes with and without.
test("unit clickable: golden pages grow by at most one ref in total", () => {
  let extraRefs = 0, bytesOn = 0, bytesOff = 0;
  for (const name of GOLDEN_PAGES) {
    const p = decodeApc(loadApc(name).content);
    const on = render(p), off = render(p, { clickables: false });
    extraRefs += on.refs.length - off.refs.length;
    bytesOn += on.content.length;
    bytesOff += off.content.length;
  }
  console.log(`golden pages: +${extraRefs} refs, ${bytesOff} → ${bytesOn} bytes`);
  assert.ok(extraRefs <= 1, `extra refs ${extraRefs}`);
  assert.ok(bytesOn - bytesOff < 100);
});

test("unit clickable: a clickable card and its own button are two refs; inherited-pointer text inside is not", () => {
  const card = click([R.CLICK_HANDLER, R.CURSOR_POINTER], [
    node(T.CONTAINER, {}, [text("공고 2026-001")]),
    click([R.CURSOR_POINTER], [text("청사 청소 용역")]),
    click([R.CLICK_HANDLER, R.CURSOR_POINTER], [text("관심")]),
  ]);
  const r = render(page(card));
  assert.deepEqual(r.refs.map((x) => x.name), ["공고 2026-001 청사 청소 용역 관심", "관심"]);
  assert.match(r.content, /clickable "공고 2026-001 청사 청소 용역 관심" \[ref=1\][\s\S]*text "청사 청소 용역"\n {4}clickable "관심" \[ref=2\]/);
});
