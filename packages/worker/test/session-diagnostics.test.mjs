import test from "node:test";
import assert from "node:assert/strict";

import { formatScriptError, redeclareHint } from "../dist/index.js";

test("session: a repeated top-level declaration gets a hint that the value is still there", () => {
  const error = new SyntaxError("Identifier 'task' has already been declared");
  const hint = redeclareHint(error);
  assert.match(hint, /`task` is still declared from an earlier script of this session/);
  assert.match(hint, /do not declare it again/);
  const text = formatScriptError(error, "/tmp/x.mjs", "const task = 1;", undefined, "s-1234abcd");
  assert.match(text, /SyntaxError: Identifier 'task' has already been declared/);
  assert.match(text, /btwin: `task` is still declared/);
});

test("session: no hint outside a session or for other errors", () => {
  const error = new SyntaxError("Identifier 'task' has already been declared");
  assert.doesNotMatch(formatScriptError(error, "/tmp/x.mjs", "const task = 1;"), /still declared/, "one-shot scripts cannot hit this");
  assert.equal(redeclareHint(new SyntaxError("Unexpected token")), undefined);
  assert.equal(redeclareHint(new TypeError("Identifier 'task' has already been declared")), undefined);
  assert.equal(redeclareHint("nope"), undefined);
});

test("control note: the extension's wait is added to the user-in-control error", () => {
  const error = Object.assign(new Error("Control of this task space is with the user"), { error_code: "BTWIN_TASK_SPACE_USER_IN_CONTROL" });
  const note = "BrowserTwin's browser extension is off, so control of this task space went to the user.";
  const text = formatScriptError(error, "/tmp/x.mjs", "await page.click('#a')", 7, undefined, note);
  assert.match(text, /\nbtwin: BrowserTwin's browser extension is off/);
  assert.equal(formatScriptError(error, "/tmp/x.mjs", "x", 7).includes("extension"), false, "no note, no line");
  assert.equal(formatScriptError(error, "/tmp/x.mjs", "x", 7, undefined, note).split(note).length, 2, "once");
});
