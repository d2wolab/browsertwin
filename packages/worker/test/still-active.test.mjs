// takeOverTaskSpace / claimTaskSpace refused because the user kept using the space: the agent is told to wait.
import test from "node:test";
import assert from "node:assert/strict";
import { stillActiveSpaceId, userStillActiveNotice } from "../dist/control-notice.js";

test("still-active refusal: recognised from the daemon's detail only; the notice says to wait, not retry", () => {
  assert.equal(stillActiveSpaceId({ error: "manual_takeover", error_code: "BTWIN_TASK_SPACE_USER_IN_CONTROL", detail: "user-still-active", spaceId: 7 }), 7);
  assert.equal(stillActiveSpaceId({ error: "manual_takeover", error_code: "BTWIN_TASK_SPACE_USER_IN_CONTROL" }), false, "an ordinary user-control error");
  assert.equal(stillActiveSpaceId("7 has been taken over by the agent."), false);
  const n = userStillActiveNotice(7);
  assert.match(n, /the user is still using task space 7/);
  assert.match(n, /Do not retry takeOverTaskSpace or claimTaskSpace/);
  assert.match(n, /wait until they hand control back or say they are done/);
});
