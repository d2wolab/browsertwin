// Derived from an MIT-licensed SDK (see packages/sdk/LICENSE); modified for BrowserTwin.
import test from "node:test";
import assert from "node:assert/strict";

import {
  btwinErrorCode,
  invokeBtwin,
  isBtwinErrorCode,
  isBtwinUserControlError,
  probeAgentControl,
  resolveBtwinError,
} from "../dist/src/errors.js";

test("probeAgentControl treats both native user-control shapes as waiting", async () => {
  assert.equal(
    await probeAgentControl(async () => ({
      error: "manual_takeover",
      error_code: "BTWIN_TASK_SPACE_USER_IN_CONTROL",
    })),
    false,
  );
  assert.equal(
    await probeAgentControl(async () => {
      throw Object.assign(new Error("manual_takeover"), {
        error_code: "BTWIN_TASK_SPACE_USER_IN_CONTROL",
      });
    }),
    false,
  );
});

test("probeAgentControl propagates non-user-control native errors", async () => {
  await assert.rejects(
    () =>
      probeAgentControl(async () => ({
        error: "renderer failed",
        error_code: "BTWIN_SNAPSHOT_FAILED",
      })),
    /renderer failed/,
  );
});

test("invokeBtwin recognizes a permission reason from a resolved native error", async () => {
  await assert.rejects(
    () =>
      invokeBtwin("task.listTabs", () =>
        Promise.resolve({
          error: "location",
          error_code: "BTWIN_TASK_SPACE_USER_IN_CONTROL",
        }),
      ),
    (error) => {
      assert.equal(error.error_code, "BTWIN_TASK_SPACE_USER_IN_CONTROL");
      assert.match(
        error.message,
        /^task\.listTabs: A browser permission prompt/,
      );
      assert.match(error.message, /location access/);
      assert.match(error.message, /takeOverTaskSpace\(spaceId\)/);
      return true;
    },
  );
});

test("invokeBtwin recognizes a permission reason from a rejected native call", async () => {
  const nativeError = Object.assign(new Error("camera"), {
    error_code: "BTWIN_TASK_SPACE_USER_IN_CONTROL",
  });
  await assert.rejects(
    () => invokeBtwin("snapshot", () => Promise.reject(nativeError)),
    (error) => {
      assert.equal(error.error_code, "BTWIN_TASK_SPACE_USER_IN_CONTROL");
      assert.match(error.message, /^snapshot: A browser permission prompt/);
      assert.match(error.message, /camera access/);
      return true;
    },
  );
});

for (const [reason, firstLine] of [
  [
    "clipboard",
    "A browser permission prompt for clipboard access has appeared.",
  ],
  [
    "local_network_access",
    "A browser permission prompt for local network access has appeared.",
  ],
  [
    "storage_access",
    "A browser permission prompt for storage access has appeared.",
  ],
  [
    "window_management",
    "A browser permission prompt for window management has appeared.",
  ],
  [
    "local_fonts",
    "A browser permission prompt for local font access has appeared.",
  ],
  [
    "permission_prompt",
    "A browser permission prompt or device chooser has appeared.",
  ],
]) {
  test(`the ${reason} reason names the prompt the user must handle`, () => {
    const { code, message } = resolveBtwinError({
      error: reason,
      error_code: "BTWIN_TASK_SPACE_USER_IN_CONTROL",
    });
    assert.equal(code, "BTWIN_TASK_SPACE_USER_IN_CONTROL");
    const lines = message.split("\n");
    assert.equal(lines[0], firstLine);
    assert.match(message, /Wait for the user to handle the prompt/);
    assert.match(message, /takeOverTaskSpace\(spaceId\)/);
  });
}

test("manual_takeover keeps the generic user-control guidance", () => {
  const { message } = resolveBtwinError({
    error: "manual_takeover",
    error_code: "BTWIN_TASK_SPACE_USER_IN_CONTROL",
  });
  assert.match(message, /Control of this task space is with the user/);
  assert.doesNotMatch(message, /permission prompt/);
});

test("user-control reason lookup ignores inherited object properties", () => {
  const { message } = resolveBtwinError({
    error: "constructor",
    error_code: "BTWIN_TASK_SPACE_USER_IN_CONTROL",
  });
  assert.match(message, /Control of this task space is with the user/);
  assert.doesNotMatch(message, /constructor/);
});

test("unknown user-control reasons fall back without exposing the raw key", () => {
  const { message } = resolveBtwinError({
    error: "future_permission_reason",
    error_code: "BTWIN_TASK_SPACE_USER_IN_CONTROL",
  });
  assert.match(message, /Control of this task space is with the user/);
  assert.doesNotMatch(message, /future_permission_reason/);
});

test("the retired site-dialog handoff reason uses generic user-control guidance", () => {
  const { message } = resolveBtwinError({
    error: "fallback_site_dialog_required_notice",
    error_code: "BTWIN_TASK_SPACE_USER_IN_CONTROL",
  });
  assert.match(message, /Control of this task space is with the user/);
  assert.doesNotMatch(message, /dialog that requires review/);
  assert.doesNotMatch(message, /fallback_site_dialog_required_notice/);
});

test("invokeBtwin preserves non-user-control native failures", async () => {
  await assert.rejects(
    () =>
      invokeBtwin("snapshot", () =>
        Promise.reject(
          Object.assign(new Error("snapshot renderer failed"), {
            error_code: "BTWIN_SNAPSHOT_FAILED",
          }),
        ),
      ),
    (error) => {
      assert.equal(error.error_code, "BTWIN_SNAPSHOT_FAILED");
      assert.equal(error.message, "snapshot: snapshot renderer failed");
      return true;
    },
  );
});

test("btwinErrorCode extracts the code from every error shape", () => {
  // resolved { error, error_code } object
  assert.equal(
    btwinErrorCode({ error: "nope", error_code: "BTWIN_BROWSER_UNAVAILABLE" }),
    "BTWIN_BROWSER_UNAVAILABLE",
  );
  // rejected / thrown Error carrying .error_code
  const err = Object.assign(new Error("boom"), {
    error_code: "BTWIN_SNAPSHOT_FAILED",
  });
  assert.equal(btwinErrorCode(err), "BTWIN_SNAPSHOT_FAILED");
  // bare known code string (e.g. onSendCDPMessageError second arg)
  assert.equal(
    btwinErrorCode("BTWIN_TASK_SPACE_USER_IN_CONTROL"),
    "BTWIN_TASK_SPACE_USER_IN_CONTROL",
  );
  // future code this build does not know about is still returned
  assert.equal(
    btwinErrorCode({ error_code: "BTWIN_FUTURE_CODE" }),
    "BTWIN_FUTURE_CODE",
  );
  // no code present
  assert.equal(btwinErrorCode({ error: "plain message" }), undefined);
  assert.equal(btwinErrorCode("plain message"), undefined);
});

test("isBtwinErrorCode narrows to known codes only", () => {
  assert.equal(isBtwinErrorCode("BTWIN_TASK_SPACE_NOT_FOUND"), true);
  assert.equal(isBtwinErrorCode("BTWIN_FUTURE_CODE"), false);
  assert.equal(isBtwinErrorCode(undefined), false);
});

test("resolveBtwinError overrides the native error message with the owned wording for an owned code", () => {
  const { code, message } = resolveBtwinError({
    error: "Task space 7 is not assigned to an agent.",
    error_code: "BTWIN_TASK_SPACE_INACTIVE",
  });
  assert.equal(code, "BTWIN_TASK_SPACE_INACTIVE");
  // Owned id-less guidance replaces the native "Task space 7 ..." text.
  assert.match(message, /claimTaskSpace\(spaceId\)/);
  assert.doesNotMatch(message, /\b7\b/);
});

test("inactive guidance does not attribute an agent-finished task to the user", () => {
  // task.finish({ keep: [...] }) leaves the space user-owned; a later
  // takeOverTaskSpace() gets this code without any user action.
  const { message } = resolveBtwinError("BTWIN_TASK_SPACE_INACTIVE");
  assert.doesNotMatch(message, /user has taken control/i);
  assert.match(message, /task\.finish\(\)/);
  assert.match(message, /takeOverTaskSpace\(\) cannot resume/);
  assert.match(message, /claimTaskSpace\(spaceId\)/);
});

test("user-control guidance names both the agent handoff and a browser takeover", () => {
  const { message } = resolveBtwinError("BTWIN_TASK_SPACE_USER_IN_CONTROL");
  assert.doesNotMatch(message, /user has taken control/i);
  assert.match(message, /task\.handOff\(\)/);
  assert.match(message, /takeover in the browser/);
});

test("resolveBtwinError keeps the native error message for an unknown future code", () => {
  assert.deepEqual(
    resolveBtwinError({
      error: "Some build-specific detail",
      error_code: "BTWIN_FUTURE_CODE",
    }),
    {
      code: "BTWIN_FUTURE_CODE",
      message: "Some build-specific detail",
    },
  );
});

test("resolveBtwinError defers to the native error message for a code btwin does not own", () => {
  // BTWIN_OPERATION_FAILED is not owned: the client wording (e.g. which operation
  // failed) is more specific than any static line.
  assert.deepEqual(
    resolveBtwinError({
      error: "Failed to create task space",
      error_code: "BTWIN_OPERATION_FAILED",
    }),
    {
      code: "BTWIN_OPERATION_FAILED",
      message: "Failed to create task space",
    },
  );
});

test("resolveBtwinError falls back to the raw code for a bare non-owned code", () => {
  // btwin does not own NOT_SELECTED and a bare code carries no native error message,
  // so the stable code itself is the most specific thing to surface.
  assert.deepEqual(resolveBtwinError("BTWIN_TASK_SPACE_NOT_SELECTED"), {
    code: "BTWIN_TASK_SPACE_NOT_SELECTED",
    message: "BTWIN_TASK_SPACE_NOT_SELECTED",
  });
});

test("resolveBtwinError uses the id-less guidance block for a bare user-control code", () => {
  const { code, message } = resolveBtwinError("BTWIN_TASK_SPACE_USER_IN_CONTROL");
  assert.equal(code, "BTWIN_TASK_SPACE_USER_IN_CONTROL");
  assert.match(message, /Control of this task space is with the user/);
  assert.match(message, /takeOverTaskSpace\(spaceId\)/);
  assert.doesNotMatch(message, /<id>/);
});

test("resolveBtwinError falls back to the raw code, then a generic message", () => {
  assert.deepEqual(resolveBtwinError({ error_code: "BTWIN_FUTURE_CODE" }), {
    code: "BTWIN_FUTURE_CODE",
    message: "BTWIN_FUTURE_CODE",
  });
  assert.deepEqual(resolveBtwinError({}), {
    code: undefined,
    message: "Unknown btwin error",
  });
});

test("isBtwinUserControlError keys on the stable code, not wording", () => {
  assert.equal(
    isBtwinUserControlError(
      Object.assign(new Error("anything at all"), {
        error_code: "BTWIN_TASK_SPACE_USER_IN_CONTROL",
      }),
    ),
    true,
  );
  // wording that mentions user control but lacks the code is not a match
  assert.equal(
    isBtwinUserControlError(new Error("the user is controlling this")),
    false,
  );
  assert.equal(
    isBtwinUserControlError({ error_code: "BTWIN_SNAPSHOT_FAILED" }),
    false,
  );
});

test("invokeBtwin resolves native error objects and attaches error_code", async () => {
  await assert.rejects(
    () =>
      invokeBtwin("listTabs", () => ({
        error: "Task space not selected",
        error_code: "BTWIN_TASK_SPACE_NOT_SELECTED",
      })),
    (error) => {
      assert.equal(error.message, "listTabs: Task space not selected");
      assert.equal(error.error_code, "BTWIN_TASK_SPACE_NOT_SELECTED");
      return true;
    },
  );
});

test("invokeBtwin normalizes synchronous native throws", async () => {
  const nativeError = Object.assign(new Error("native setup failed"), {
    error_code: "BTWIN_OPERATION_FAILED",
  });
  await assert.rejects(
    () =>
      invokeBtwin("createTab", () => {
        throw nativeError;
      }),
    (error) => {
      assert.equal(error.message, "createTab: native setup failed");
      assert.equal(error.error_code, "BTWIN_OPERATION_FAILED");
      return true;
    },
  );
});

test("invokeBtwin passes through successful results", async () => {
  const ok = { tabs: [] };
  assert.equal(await invokeBtwin("listTabs", () => ok), ok);
});
