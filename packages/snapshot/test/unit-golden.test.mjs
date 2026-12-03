// Offline golden match: saved APC payloads (our Chrome 157) rendered and compared with the raw
// compat goldens, using the canonical test/diff/normalize.mjs via test/lib/compare-golden.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import { GOLDEN_PAGES } from "./lib/golden.mjs";
import { scorePage } from "./golden/compare.mjs";

test("unit golden: 10 pages, overall normalized line match >= 95%", () => {
  let matched = 0, total = 0;
  const pages = new Set();
  for (const name of GOLDEN_PAGES) {
    for (const r of scorePage(name)) { matched += r.matched; total += r.total; pages.add(r.page); }
  }
  assert.equal(pages.size, 10);
  const rate = matched / total;
  console.log(`golden match ${(rate * 100).toFixed(2)}% (${matched}/${total})`);
  assert.ok(rate >= 0.95, `match ${rate}`);
});

for (const name of GOLDEN_PAGES) {
  test(`unit golden: ${name} full_page >= 90%`, () => {
    const r = scorePage(name).find((x) => x.key === "full");
    assert.ok(r.rate >= 0.9, `${name} ${r.rate}\n${r.diff.join("\n")}`);
  });
}
