import test from "node:test";
import assert from "node:assert/strict";

import { decideName, guardSpaceName, setSpaceOwnersSource } from "../dist/index.js";

const rows = [
  { id: 1, name: "goal", ownership: "agent" },
  { id: 2, name: "goal (2)", ownership: "agent" },
  { id: 3, name: "with user", ownership: "agentDelegatedToUser" },
  { id: 4, name: "users", ownership: "user" },
];

test("space names: own agent space reopens, others get the next free name", () => {
  assert.deepEqual(decideName("new goal", rows, []), { kind: "pass" });
  assert.deepEqual(decideName("goal", rows, [{ id: 1, name: "goal" }]), { kind: "pass" });
  const other = decideName("goal", rows, [{ id: 9, name: "x" }]);
  assert.equal(other.kind, "rename");
  assert.equal(other.name, "goal (3)", "skips a taken suffix");
  assert.equal(other.other.id, 1);
  assert.equal(decideName("goal", rows, []).kind, "rename", "no record (no key, or made before the daemon started): not reopened");
});

test("space names: the user's space and spaces with the user", () => {
  assert.deepEqual(decideName("users", rows, []), { kind: "pass" }, "the SDK reports a user space's name as in use");
  assert.equal(decideName("with user", rows, [{ id: 3, name: "with user" }]).kind, "withUser");
  assert.equal(decideName("with user", rows, []).name, "with user (2)", "another agent's handed-off space: a new space");
});

test("space names: the guard passes ids and unknown names through, renames on a foreign match", async () => {
  const calls = [];
  const original = async (...args) => (calls.push(args), { spaceId: 10 });
  const notices = [];
  const prevSdk = globalThis.btwinRuntime;
  globalThis.btwinRuntime = { listTaskSpaces: async () => ({ taskSpaces: rows }) };
  setSpaceOwnersSource(async () => []);
  try {
    const guarded = guardSpaceName(original, (l) => notices.push(l));
    await guarded(7);
    await guarded("fresh", { profileId: "p" });
    await guarded("goal", { profileId: "p" });
    assert.deepEqual(calls, [[7], ["fresh", { profileId: "p" }], ["goal (3)", { profileId: "p" }]]);
    assert.equal(notices.length, 1);
    assert.match(notices[0], /"goal" \(id 1\) belongs to another agent or shell.*"goal \(3\)" \(id 10\)/);
    await assert.rejects(() => (setSpaceOwnersSource(async () => [{ id: 3, name: "with user" }]), guarded("with user")), (e) => e.error_code === "BTWIN_TASK_SPACE_USER_IN_CONTROL");
    setSpaceOwnersSource(undefined);
    await guarded("goal");
    assert.deepEqual(calls.at(-1), ["goal"], "no daemon link (tests, plain SDK): unchanged");
  } finally {
    globalThis.btwinRuntime = prevSdk;
    setSpaceOwnersSource(undefined);
  }
});
