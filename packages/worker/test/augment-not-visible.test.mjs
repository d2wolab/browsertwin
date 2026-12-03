// augment explainNotVisible: the SDK's time-out "not visible" text gets the daemon's reason.
import assert from "node:assert/strict";
import { test } from "node:test";

import { explainNotVisible, setActionHintSource } from "../dist/augment/index.js";

test("augment: a fresh hint replaces the not-visible text, keeps the code, adds obstruction", async () => {
  setActionHintSource(async () => ({ text: "element is covered by dialog \"x\"; close it", at: Date.now() }));
  const e = Object.assign(new Error("page.click timed out after 4000ms: page.click failed: element is not visible in the viewport"), { error_code: "E" });
  const out = await explainNotVisible(e, Date.now() - 1000);
  assert.equal(out, e);
  assert.equal(e.message, 'page.click timed out after 4000ms: page.click failed: element is covered by dialog "x"; close it');
  assert.equal(e.error_code, "E");
  assert.equal(e.obstruction, 'element is covered by dialog "x"; close it');
  setActionHintSource(undefined);
});

test("augment: an old hint, no hint, or another error leave the error alone", async () => {
  setActionHintSource(async () => ({ text: "old", at: 1 }));
  const e = new Error("page.fill failed: element is not visible in the viewport");
  await explainNotVisible(e, Date.now());
  assert.equal(e.message, "page.fill failed: element is not visible in the viewport");
  setActionHintSource(async () => undefined);
  await explainNotVisible(e, 0);
  assert.equal(e.message, "page.fill failed: element is not visible in the viewport");
  const other = new Error("Selector #x matched 0 elements");
  setActionHintSource(async () => ({ text: "x", at: Date.now() }));
  await explainNotVisible(other, 0);
  assert.equal(other.message, "Selector #x matched 0 elements");
  setActionHintSource(undefined);
});
