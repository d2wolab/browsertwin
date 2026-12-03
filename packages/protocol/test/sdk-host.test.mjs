import test from "node:test";
import assert from "node:assert/strict";

import {
  SDK_ERROR_CODES,
  USER_CONTROL_REASONS,
  SDK_METHODS,
  validateSdkArgs,
  SdkMessages,
  isSdkErrorResult,
  sdkError,
} from "../dist/index.js";

test("sdk host: 17 error codes, 18 reason keys", () => {
  assert.equal(SDK_ERROR_CODES.length, 17);
  assert.equal(USER_CONTROL_REASONS.length, 18);
  assert.ok(USER_CONTROL_REASONS.includes("manual_takeover"));
});

test("sdk host: validateSdkArgs rejects with TypeError + BTWIN_INVALID_ARGUMENT", () => {
  assert.throws(() => validateSdkArgs("useTaskSpace", ["x"]), (e) => {
    assert.ok(e instanceof TypeError);
    assert.equal(e.error_code, "BTWIN_INVALID_ARGUMENT");
    assert.equal(e.message, SdkMessages.useTaskSpaceArg());
    return true;
  });
  assert.throws(() => validateSdkArgs("listTabs", [1]), TypeError);
  assert.throws(() => validateSdkArgs("createTaskSpace", [""]), TypeError);
  assert.throws(() => validateSdkArgs("createTaskSpace", ["a", 3]), TypeError);
  assert.throws(() => validateSdkArgs("animationHighlightMouseToPosition", [1]), TypeError);
  validateSdkArgs("createTaskSpace", ["a"]);
  validateSdkArgs("createTaskSpace", ["a", undefined]);
  validateSdkArgs("snapshot", []);
  validateSdkArgs("snapshot", [{ scope: "full_page" }]);
  for (const m of SDK_METHODS) assert.equal(typeof m, "string");
});

test("sdk host: error result helpers", () => {
  const r = sdkError("BTWIN_TASK_SPACE_NOT_SELECTED", SdkMessages.notSelected());
  assert.ok(isSdkErrorResult(r));
  assert.equal(SdkMessages.closed(3), "3 task space closed.");
  assert.ok(!isSdkErrorResult("3 task space closed."));
});
