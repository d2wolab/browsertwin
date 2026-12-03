// Input shield: Chrome's ignore flag per tab follows ownership, agent input and the OS cursor.
import assert from "node:assert/strict";
import { test } from "node:test";

import { InputShield, inputShieldEnabled } from "../dist/ui/input-shield.js";

const tick = () => new Promise((r) => setTimeout(r, 0));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function rig({ ownership = "agent", userTab = false, cursor = true, now } = {}) {
  const listeners = {};
  const space = { id: 1, ownership, targetIds: ["T1"], activeTargetId: "T1" };
  const registry = {
    list: () => [space],
    get: (id) => (id === 1 ? space : undefined),
    spaceOfTarget: (t) => (space.targetIds.includes(t) ? space : undefined),
    events: { on: (k, l) => ((listeners[k] ??= []).push(l), () => {}) },
  };
  const sent = [];
  const notices = [];
  let geoListener;
  let cursorListener;
  const shield = new InputShield({
    registry,
    session: async (targetId) => ({ sessionId: "S-" + targetId, send: async (m, p) => void sent.push([targetId, m, p.ignore]), detach: () => {} }),
    isUserTab: () => userTab,
    layer: async (t, st) => void notices.push([t, st]),
    onLayerGeo: (l) => ((geoListener = l), () => {}),
    ...(cursor ? { cursor: { start: (l) => (cursorListener = l), stop: () => {} } } : {}),
    chromePid: 500,
    ...(now ? { now } : {}),
  });
  return {
    shield,
    sent,
    notices,
    space,
    emit: (k, p) => (listeners[k] ?? []).forEach((l) => l(p)),
    geo: (g) => geoListener({ targetId: "T1", geo: g, at: Date.now() }),
    cursor: (s) => cursorListener({ frontPid: 500, down: false, at: Date.now(), ...s }),
    hasCursor: () => !!cursorListener,
  };
}
// window at (100, 50), 1000x800 outer, viewport 1000x720 (80 px of frame on top); bar at viewport (400..600, 650..694)
const GEO = { bar: { l: 400, t: 650, r: 600, b: 694 }, sx: 100, sy: 50, ow: 1000, oh: 800, iw: 1000, ih: 720 };

test("input shield: an agent tab drops input; giving control to the person opens it", async () => {
  const r = rig();
  await tick();
  assert.deepEqual(r.sent, [["T1", "Input.setIgnoreInputEvents", true]]);
  assert.equal(r.shield.ignoring("T1"), true);
  r.space.ownership = "agentDelegatedToUser";
  r.emit("control", {});
  await tick();
  assert.deepEqual(r.sent.at(-1), ["T1", "Input.setIgnoreInputEvents", false]);
  assert.equal(r.shield.ignoring("T1"), false);
});

test("input shield: agent input is wrapped one event at a time; the tab is never left open", async () => {
  const r = rig();
  await tick();
  assert.equal(r.shield.ignoring("T1"), true);
  assert.equal(r.shield.gate.closedBy("T1"), "S-T1", "the mux writes accept / event / ignore through the shield's session");
  assert.equal(r.shield.gate.closeAfter("T1"), true, "closed again right after the event");
  assert.equal(r.shield.ignoring("T1"), true, "no open window after the agent's input");
  r.space.ownership = "agentDelegatedToUser";
  r.emit("control", {});
  await tick();
  assert.equal(r.shield.gate.closedBy("T1"), undefined, "a person's turn: the agent's input (if any) goes alone");
  assert.equal(r.shield.gate.closedBy("T9"), undefined, "unknown tab");
});

test("input shield: a person's own tab and co-work-like ownership states are never shielded", async () => {
  const u = rig({ userTab: true });
  await tick();
  assert.equal(u.sent.length, 0);
  const idle = rig({ ownership: "idle" });
  await tick();
  assert.equal(idle.sent.length, 0);
});

test("input shield: the OS cursor over the bar opens the tab; a press elsewhere on the page shows the notice", async () => {
  const r = rig();
  await tick();
  r.geo(GEO);
  assert.ok(r.hasCursor(), "cursor helper started while an agent tab exists");
  // bar on screen: x 500..700, y 780..824
  r.cursor({ x: 600, y: 800 });
  await tick();
  assert.equal(r.shield.ignoring("T1"), false, "over the bar: open");
  r.cursor({ x: 300, y: 300 });
  await tick();
  assert.equal(r.shield.ignoring("T1"), true, "away from the bar: shielded");
  r.cursor({ x: 300, y: 300, down: true });
  await tick();
  assert.equal(r.notices.length, 1);
  assert.ok(r.notices[0][1].shieldNotice > Date.now());
  r.cursor({ x: 300, y: 300, down: false });
  r.cursor({ x: 300, y: 300, down: true });
  assert.equal(r.notices.length, 1, "at most one notice per 3 s");
  r.cursor({ x: 600, y: 800, frontPid: 77 });
  await tick();
  assert.equal(r.shield.ignoring("T1"), true, "another app in front: the bar position does not count");
});

test("input shield: WWT_INPUT_SHIELD=0 turns it off", () => {
  assert.equal(inputShieldEnabled({}), true);
  assert.equal(inputShieldEnabled({ WWT_INPUT_SHIELD: "0" }), false);
});

test("input shield: a page input while the tab was open for the agent's event is not a take-over", async () => {
  const r = rig();
  await tick();
  const t0 = Date.now();
  r.shield.gate.closedBy("T1");
  await new Promise((res) => setTimeout(res, 20));
  r.shield.gate.closeAfter("T1");
  assert.equal(r.shield.openedAt("T1", t0 + 10), true, "inside the window");
  assert.equal(r.shield.openedAt("T1", t0 - 500), false, "long before");
  assert.equal(r.shield.openedAt("T1", Date.now() + 500), false, "long after");
  assert.equal(r.shield.openedAt("T9", t0 + 10), false, "another tab");
});

test("input shield: the agent's press waits for a wheel run's layer guard at most until that guard expires", async () => {
  let t = 1_000_000;
  const r = rig({ now: () => t });
  await tick();
  await r.shield.gate.guard("T1", true); // a wheel run starts: the layer swallows presses for up to 2 s
  assert.ok(r.notices.some(([, st]) => typeof st.guard === "number"), "the layer guard went up");
  // The run's wheel ticks are not answered yet (Chrome left two unanswered for ~7 s): the guard stays up.
  let released = false;
  void r.shield.gate.ready("T1").then(() => (released = true));
  await wait(20);
  assert.equal(released, false, "a press waits while the layer guard is up");
  t += 1990; // 10 ms before the layer's own guard ends
  const late = r.shield.gate.ready("T1");
  assert.ok(late, "still held just before the guard ends");
  let lateDone = false;
  void late.then(() => (lateDone = true));
  await wait(40);
  assert.equal(lateDone, true, "released when the layer's guard has expired, though the wheels are still unanswered");
  t += 100;
  assert.equal(r.shield.gate.ready("T1"), undefined, "after the guard's end a press is not held at all");
});
