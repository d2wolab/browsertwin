// The vanishing chat (apps/menubar/ui/bar-fade.js): which lines still show above the bar, for how long, and when
// the screen must look again.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const read = (p) => readFileSync(new URL(`../../${p}`, import.meta.url), "utf8");
const box = {};
vm.runInNewContext(read("apps/menubar/ui/bar-fade.js"), { globalThis: box });
const F = box.WWT_BAR_FADE;

const msg = (k) => ({ type: "msg", k });
const act = (k) => ({ type: "act", k });
const keys = (r) => JSON.parse(JSON.stringify(r.lines.map((l) => l.e.k + (l.ending ? "~" : ""))));

test("entries there at start are old: nothing pops up", () => {
  const seen = new Map();
  const list = [msg("m1"), act("a1")];
  F.note(list, seen, 1000, true);
  const r = F.pick(list, seen, 1000, "normal");
  assert.deepEqual(keys(r), []);
  assert.equal(r.next, null);
});

test("a new line shows for its life, fades out at the end, then goes", () => {
  const seen = new Map();
  F.note([], seen, 0, true);
  const list = [msg("m1"), act("a1")];
  F.note(list, seen, 10_000, false);
  let r = F.pick(list, seen, 10_000, "normal");
  assert.deepEqual(keys(r), ["m1", "a1"]);
  // the action starts to fade first: 5 s life minus the 1.2 s fade-out
  assert.equal(r.next, 5000 - F.OUT_MS);
  r = F.pick(list, seen, 10_000 + 4000, "normal");
  assert.deepEqual(keys(r), ["m1", "a1~"]);
  r = F.pick(list, seen, 10_000 + 5000, "normal");
  assert.deepEqual(keys(r), ["m1"], "the action is gone, the talk line stays (12 s)");
  r = F.pick(list, seen, 10_000 + 12_000, "normal");
  assert.deepEqual(keys(r), []);
  assert.equal(r.next, null);
});

test("short and long lives; off keeps the last lines", () => {
  const seen = new Map();
  F.note([], seen, 0, true);
  const list = [msg("m1")];
  F.note(list, seen, 100, false);
  assert.deepEqual(keys(F.pick(list, seen, 100 + 7000, "short")), []);
  assert.deepEqual(keys(F.pick(list, seen, 100 + 7000, "long")), ["m1"]);
  const many = ["a", "b", "c", "d", "e", "f"].map(msg);
  const r = F.pick(many, new Map(), 0, "off");
  assert.deepEqual(keys(r), ["c", "d", "e", "f"], "at most four, the newest");
  assert.equal(r.next, null);
});

test("at most four lines; requests and unfolded runs' summaries are not lines", () => {
  const seen = new Map();
  F.note([], seen, 0, true);
  const list = [msg("1"), msg("2"), { type: "req", k: "r" }, msg("3"), msg("4"), msg("5")];
  F.note(list, seen, 50, false);
  assert.deepEqual(keys(F.pick(list, seen, 50, "normal")), ["2", "3", "4", "5"]);
  const run = { type: "acts", k: "gx", open: true, items: [act("x")] };
  F.note([run], seen, 60, false);
  assert.deepEqual(keys(F.pick([run], seen, 60, "normal")), []);
});

test("a folded run lives from its newest action", () => {
  const seen = new Map();
  F.note([], seen, 0, true);
  const run1 = { type: "acts", k: "ga", items: [act("a"), act("b")] };
  F.note([run1], seen, 1000, false);
  const run2 = { type: "acts", k: "ga", items: [act("a"), act("b"), act("c")] };
  F.note([run2], seen, 4000, false);
  assert.deepEqual(keys(F.pick([run2], seen, 6500, "normal")), ["ga"], "still there: c came at 4 s");
});
