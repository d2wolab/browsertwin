import assert from "node:assert/strict";
import { test } from "node:test";

import { nameToken } from "../public-files.mjs";

test("the older product name is found as a word or name part, not inside ordinary words", () => {
  // A made-up older product: the real names live only in the private allow-list.
  const token = nameToken({ word: "acme", product: "acme-browser", company: ["Acme Corp"] });
  for (const hit of ["acme", "Acme Lite", "ACME_PAGE", "acme-browser", "acmeAutomated", "globalThis.acme", "[acme-browser:skill]"]) assert.ok(token.test(hit), hit);
  for (const miss of ["placement", "Macme", "acmes", "Diacme"]) assert.ok(!token.test(miss), miss);
  assert.equal(nameToken(null), null, "nothing to look for without the private allow-list");
});
