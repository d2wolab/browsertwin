import test from "node:test";
import assert from "node:assert/strict";

import * as names from "../dist/spelling.js";
import { BTWIN_MARKER_PREFIX, CDP_DOMAIN, CODE_PREFIX, KNOWN_ERROR_CODES, SDK_MARKER_NAMES } from "../dist/spelling.js";
import { SDK_ERROR_CODES } from "../dist/sdk-host.js";

test("one spelling: [btwin:<name>] markers, BTWIN_<what> codes, the btwinAutomation CDP domain", () => {
  assert.equal(BTWIN_MARKER_PREFIX, "[btwin:");
  assert.equal(CODE_PREFIX, "BTWIN_");
  assert.equal(CDP_DOMAIN, "btwinAutomation");
  assert.deepEqual([...SDK_MARKER_NAMES], ["skill", "notice", "pages", "skill-stale"]);
  for (const code of KNOWN_ERROR_CODES) assert.match(code, /^BTWIN_[A-Z][A-Z0-9_]*$/, code);
});

test("every SDK error code is a known code", () => {
  for (const code of SDK_ERROR_CODES) assert.ok(KNOWN_ERROR_CODES.includes(code), code);
});

test("no spelling switch or rewriter is exported", () => {
  for (const key of Object.keys(names)) assert.doesNotMatch(key, /legacy|rewrite|alias|style|canonical/i, key);
});
