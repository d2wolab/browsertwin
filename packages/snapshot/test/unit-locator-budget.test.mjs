// The cost bound for href: locators (the SDK re-checks each one against every link of the page).
import test from "node:test";
import assert from "node:assert/strict";
import { limitHrefLocators, DEFAULT_LOCATOR_WORK_BUDGET } from "../dist/locator.js";

const refs = (n) => Array.from({ length: n }, (_, i) => ({ refId: i + 1 }));
const locs = (n) => new Map(Array.from({ length: n }, (_, i) => [i + 1, i % 10 === 0 ? `css:a[name="n${i}"]` : `href:/p/${i}`]));

test("locator budget: pages with few links keep every locator", () => {
  const r = limitHrefLocators(locs(300), refs(300), 400, DEFAULT_LOCATOR_WORK_BUDGET);
  assert.equal(r.dropped, 0);
  assert.equal(r.locs.size, 300);
});

test("locator budget: many links keep the first href locators in ref order, other kinds untouched", () => {
  const all = locs(300);
  const r = limitHrefLocators(all, refs(300), 8000, 200_000); // 25 href locators allowed
  const hrefKept = [...r.locs.values()].filter((l) => l.startsWith("href:"));
  assert.equal(hrefKept.length, 25);
  assert.equal(r.dropped, 270 - 25);
  assert.equal([...r.locs.values()].filter((l) => l.startsWith("css:")).length, 30, "css locators are never dropped");
  // The kept ones are the earliest refs.
  const lastKept = Math.max(...[...r.locs].filter(([, l]) => l.startsWith("href:")).map(([id]) => id));
  const firstDropped = Math.min(...[...all].filter(([id, l]) => l.startsWith("href:") && !r.locs.has(id)).map(([id]) => id));
  assert.ok(lastKept < firstDropped);
});

test("locator budget: 0 means no bound, and at least one locator is always allowed", () => {
  assert.equal(limitHrefLocators(locs(300), refs(300), 8000, 0).dropped, 0);
  assert.equal([...limitHrefLocators(locs(30), refs(30), 5_000_000, 200_000).locs.values()].filter((l) => l.startsWith("href:")).length, 1);
});
