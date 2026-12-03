// The bar screen's "a press is going on" (apps/menubar/ui/bar-press.js): a missed pointerup must not leave it on.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const src = readFileSync(new URL("../../apps/menubar/ui/bar-press.js", import.meta.url), "utf8");
const box = {};
vm.runInNewContext(src, { globalThis: box });
const { createPress } = box.WWT_BAR_PRESS;
const clock = (t = 1000) => ({ now: () => t, set: (v) => { t = v; } });

test("a press lasts from down to up", () => {
  const c = clock(); const p = createPress({ now: c.now });
  assert.equal(p.active(), false);
  p.down(1); assert.equal(p.active(), true);
  p.seen(1); assert.equal(p.active(), true, "a move with the button held keeps it");
  p.up(); assert.equal(p.active(), false);
});

test("a missed pointerup: the next pointer event with no button held ends it", () => {
  const c = clock(); const p = createPress({ now: c.now });
  p.down(1);
  p.seen(0);
  assert.equal(p.active(), false);
});

test("a missed pointerup: it ends after maxMs at the latest", () => {
  const c = clock(1000); const p = createPress({ now: c.now, maxMs: 5000 });
  p.down(1);
  c.set(5999); assert.equal(p.active(), true);
  c.set(6001); assert.equal(p.active(), false);
  c.set(6002); assert.equal(p.active(), false, "stays off");
});

test("a pointerdown with no button held does not start a press, and clears a stuck one", () => {
  const c = clock(); const p = createPress({ now: c.now });
  p.down(0); assert.equal(p.active(), false);
  p.down(1); p.down(0); assert.equal(p.active(), false);
});

test("a new real press starts its own time (a stuck one is not carried over)", () => {
  const c = clock(1000); const p = createPress({ now: c.now, maxMs: 5000 });
  p.down(1);
  c.set(5500); p.down(1);
  c.set(9000); assert.equal(p.active(), true);
});

test("works at time 0 and with the default limit", () => {
  const c = clock(0); const p = createPress({ now: c.now });
  p.down(1); assert.equal(p.active(), true);
  c.set(5002); assert.equal(p.active(), false);
});
