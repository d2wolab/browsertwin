import test from "node:test";
import assert from "node:assert/strict";
import { DAEMON_MODULES } from "../dist/main.js";

test("main: module slots are unique", () => {
  const keys = DAEMON_MODULES.map((m) => m.key);
  assert.equal(new Set(keys).size, keys.length);
});
