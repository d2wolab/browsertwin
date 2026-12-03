import test from "node:test";
import assert from "node:assert/strict";
import { PACKAGE_NAME } from "../dist/index.js";

test("skeleton: @wwt/worker builds and loads", () => {
  assert.equal(PACKAGE_NAME, "@wwt/worker");
});
