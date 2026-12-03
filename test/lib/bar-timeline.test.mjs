// The bar's message card as one list (apps/menubar/ui/bar-timeline.js): talk, actions and
// requests in time order, long runs of actions folded, "talk only", and the card's height.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const read = (p) => readFileSync(new URL(`../../${p}`, import.meta.url), "utf8");
const box = {};
vm.runInNewContext(read("apps/menubar/ui/bar-timeline.js"), { globalThis: box });
const plain = (x) => JSON.parse(JSON.stringify(x));
const TL = box.WWT_BAR_TIMELINE;
// the module runs in its own realm: its arrays are copied out as plain values
const merge = (...a) => plain(TL.merge(...a));
const group = (...a) => plain(TL.group(...a));
const { kindOf, cardHeight, KINDS } = TL;

const msg = (id, at, from = "agent") => ({ id, at, from, body: `m${id}` });
const act = (t, key, vars = {}) => ({ t, key, vars });

test("talk, actions and requests in one list, oldest first", () => {
  const list = merge({
    messages: [msg(1, 100), msg(2, 400, "user")],
    activity: [act(200, "act.click", { name: "조회" }), act(500, "act.openBare")],
    notes: [{ t: 300, text: "reading" }],
    requests: [{ at: 450, message: "sign in" }],
  }, "all");
  assert.deepEqual(list.map((e) => e.type + e.t), ["msg100", "act200", "act300", "msg400", "req450", "act500"]);
});

test("talk only keeps the talk and the requests", () => {
  const list = merge({ messages: [msg(1, 100)], activity: [act(200, "act.click")], notes: [{ t: 300, text: "x" }], requests: [{ at: 50, message: "r" }] }, "talk");
  assert.deepEqual(list.map((e) => e.type), ["req", "msg"]);
});

test("same time: messages, then requests, then actions", () => {
  const list = merge({ messages: [msg(1, 100)], activity: [act(100, "act.click")], requests: [{ at: 100, message: "r" }] }, "all");
  assert.deepEqual(list.map((e) => e.type), ["msg", "req", "act"]);
});

test("three actions in a row stay; four are folded with their kinds, most first", () => {
  const three = group(merge({ activity: [act(1, "act.click"), act(2, "act.click"), act(3, "act.other", { action: "scroll" })] }, "all"));
  assert.deepEqual(three.map((e) => e.type), ["act", "act", "act"]);
  const six = group(merge({
    messages: [msg(1, 0), msg(2, 99)],
    activity: [act(1, "act.click", { name: "a" }), act(2, "act.other", { action: "scroll" }), act(3, "act.clickBare"), act(4, "act.click"), act(5, "act.other", { action: "scroll" }), act(6, "act.click")],
  }, "all"));
  assert.deepEqual(six.map((e) => e.type), ["msg", "acts", "msg"]);
  assert.equal(six[1].items.length, 6);
  assert.deepEqual(plain(six[1].counts), [["click", 4], ["scroll", 2]]);
});

test("a message between two runs splits them", () => {
  const g = group(merge({ messages: [msg(1, 5)], activity: [1, 2, 3, 4, 6, 7].map((t) => act(t, "act.click")) }, "all"));
  assert.deepEqual(g.map((e) => e.type), ["acts", "msg", "act", "act"]);
});

test("an unfolded run shows its summary and then its lines", () => {
  const entries = merge({ activity: [1, 2, 3, 4].map((t) => act(t, "act.click")) }, "all");
  const k = group(entries)[0].k;
  const g = group(entries, new Set([k]));
  assert.deepEqual(g.map((e) => e.type), ["acts", "act", "act", "act", "act"]);
  assert.equal(g[0].open, true);
});

test("kinds of activity lines", () => {
  assert.equal(kindOf({ key: "act.clickBare" }), "click");
  assert.equal(kindOf({ key: "act.secret" }), "type");
  assert.equal(kindOf({ key: "act.openBare" }), "open");
  assert.equal(kindOf({ key: "act.other", vars: { action: "scroll" } }), "scroll");
  assert.equal(kindOf({ key: "act.other", vars: { action: "hover" } }), "other");
  assert.equal(kindOf({ key: "act.someNewKey39" }), "other");
  assert.equal(kindOf({ text: "progress" }), "note");
});

test("card height: 45 % of the window, 220 px at least, 70 % at most; a dragged height is kept within that", () => {
  assert.deepEqual(plain(cardHeight(1000, null)), { h: 450, lo: 220, hi: 700 });
  assert.equal(cardHeight(400, null).h, 220);
  assert.equal(cardHeight(1000, 900).h, 700);
  assert.equal(cardHeight(1000, 100).h, 220);
  assert.equal(cardHeight(1000, 520).h, 520);
  // a window too small for 220 px: 70 % of it
  assert.deepEqual(plain(cardHeight(250, null)), { h: 175, lo: 175, hi: 175 });
});

test("the summary words exist in every language", () => {
  const i18n = {};
  new Function("window", read("apps/menubar/ui/i18n.js"))(i18n);
  const { langs, strings } = i18n.WWT_I18N;
  assert.equal(langs.length, 12);
  const keys = ["bar.acts", "bar.kindCount", "bar.viewAll", "bar.viewTalk", "bar.view", "bar.resize", ...KINDS.map((k) => "bar.kind" + k[0].toUpperCase() + k.slice(1))];
  for (const l of langs) for (const k of keys) assert.ok(strings[l][k], `${k} missing in ${l}`);
  for (const l of langs) {
    assert.match(strings[l]["bar.acts"], /\{n\}/, l);
    assert.match(strings[l]["bar.acts"], /\{kinds\}/, l);
  }
});

test("ghost approval: the closed pop-ups line is never folded into a run of actions", () => {
  const g = group(merge({ activity: [1, 2, 3, 4].map((t) => act(t, "act.click")).concat([act(5, "act.popups", { n: 2, names: "", site: "x" })], [6, 7, 8, 9].map((t) => act(t, "act.click"))) }, "all"));
  assert.deepEqual(g.map((e) => e.type), ["acts", "act", "acts"]);
  assert.equal(g[1].line.key, "act.popups");
});
