import test from "node:test";
import assert from "node:assert/strict";

import {
  SNAPSHOT_SCOPES,
  SNAPSHOT_INDENT,
  snapshotError,
} from "../dist/index.js";

test("snapshot: scopes match the native contract", () => {
  assert.deepEqual([...SNAPSHOT_SCOPES], ["full_page", "only_within_viewport", "subtree"]);
  assert.equal(SNAPSHOT_INDENT, "  ");
});

test("snapshot: snapshotError is a real Error with error_code", () => {
  const error = snapshotError("BTWIN_SNAPSHOT_FAILED", "boom");
  assert.ok(error instanceof Error);
  assert.equal(error.message, "boom");
  assert.equal(error.error_code, "BTWIN_SNAPSHOT_FAILED");
});
