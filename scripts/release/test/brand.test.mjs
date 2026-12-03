import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { findBrandViolations, namePatterns, olderNames } from "../brand.mjs";

// A made-up older product: the real names live only in the private allow-list.
const NAMES = { word: "acme", product: "acme-browser", company: ["Acme Corp"] };

test("the name is found as a word or name part; nothing older is allowed (markers, codes, CDP domain)", () => {
  assert.deepEqual(findBrandViolations("[btwin:skill] BTWIN_PAGE_UNRESPONSIVE btwinAutomation.disable btwinRuntime", "guide.md", NAMES), []);
  assert.equal(findBrandViolations("[acme-browser:skill] btwin usage guide v1", "guide.md", NAMES).length, 1);
  assert.equal(findBrandViolations("Errors are `ACME_PAGE_UNRESPONSIVE`", "guide.md", NAMES).length, 1);
  assert.equal(findBrandViolations("call `await page.cdp(\"acmeAutomated.disable\")`", "guide.md", NAMES).length, 1);
  assert.equal(findBrandViolations("typeof acme", "guide.md", NAMES).length, 1);
  assert.equal(findBrandViolations("Welcome to Acme Lite", "x.md", NAMES).length, 1);
  assert.equal(findBrandViolations("globalThis.acme", "x.md", NAMES).length, 1);
  assert.equal(findBrandViolations("placement acmes Macmed", "x.md", NAMES).length, 0, "substrings of other words are fine");
});

test("company names are found with or without the space", () => {
  const v = findBrandViolations("made by AcmeCorp\nby acme  corp", "x.md", { ...NAMES, word: "zzz" });
  assert.deepEqual(v.map((x) => [x.line, x.kind]), [[1, "company"], [2, "company"]]);
});

test("attribution files may name it; without the private allow-list there is nothing to look for", () => {
  assert.deepEqual(findBrandViolations("Based on the Acme SDK (MIT), Acme Corp", "THIRD_PARTY_NOTICES.md", NAMES), []);
  assert.deepEqual(findBrandViolations("Copyright (c) 2026 Acme", "packages/sdk/LICENSE", NAMES), []);
  assert.equal(findBrandViolations("Based on the Acme SDK (MIT)", "README.md", NAMES).length, 1);
  assert.deepEqual(findBrandViolations("Based on the Acme SDK (MIT)", "README.md", null), []);
});

test("the older names come from the private allow-list when it is present", () => {
  const manifest = join(dirname(fileURLToPath(import.meta.url)), "..", "oss-manifest.mjs");
  const names = olderNames();
  if (!existsSync(manifest)) {
    assert.equal(names, null);
    return;
  }
  assert.ok(names && /^[a-z]+$/.test(names.word) && typeof names.product === "string" && Array.isArray(names.company));
  const p = namePatterns(NAMES);
  assert.equal(p.word, "acme");
  assert.equal(p.product, "acme-browser");
  assert.throws(() => namePatterns({ ...NAMES, word: "Acme" }), /lower-case/);
});
