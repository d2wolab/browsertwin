// Derived from an MIT-licensed SDK (see packages/sdk/LICENSE); modified for BrowserTwin.
import test from "node:test";
import assert from "node:assert/strict";

import {
  STALE_SKILL_PREFIX,
  createStaleBtwinGuard,
  installStaleBtwinGuard,
} from "../dist/src/skill-migration.js";

test("the 1.3 btwin namespace stops with current API guidance", () => {
  const btwin = createStaleBtwinGuard();

  for (const method of ["newTaskSpace", "switchTaskSpace", "helper", "site"]) {
    assert.throws(
      () => btwin[method],
      (error) => {
        assert.equal(error.name, "BtwinSkillStaleError");
        assert.ok(error.message.startsWith(STALE_SKILL_PREFIX));
        assert.match(error.message, new RegExp(`btwin\\.${method}`));
        assert.match(error.message, /Run `btwin skill`/);
        assert.match(error.message, /taskSpace\(nameOrId\)/);
        return true;
      },
    );
  }
});

test("the stale-skill guard does not invent unrelated namespace members", () => {
  const btwin = createStaleBtwinGuard();

  assert.equal(btwin.unknownFutureMethod, undefined);
  assert.equal(btwin.then, undefined);
  assert.equal(btwin[Symbol.toStringTag], undefined);
  assert.deepEqual(Object.keys(btwin), []);
});

test("the SDK guard is non-enumerable and leaves 1.2.3 globals alone", () => {
  const legacyClick = () => {};
  const target = { click: legacyClick };

  installStaleBtwinGuard(target);

  assert.equal(target.click, legacyClick);
  assert.equal(
    Object.prototype.propertyIsEnumerable.call(target, "btwin"),
    false,
  );
  assert.throws(() => target.btwin.newTaskSpace, /skill-stale/);
});
