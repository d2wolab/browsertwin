// FocusGuard (macOS self-activation of the Space Chrome) and its InputWatcher hook.
import test from "node:test";
import assert from "node:assert/strict";
import { FakeAgentInputLog } from "@wwt/protocol/testing";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ControlDiag, controlDiagFromEnv, DaemonInputWatcher, FocusGuard, focusGuardEnabled, isFocusStealingEvent } from "../dist/ui/index.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CHROME = 500;
const OTHER = 77;

function rig(options = {}) {
  let t = 1_000_000;
  const events = new Set();
  let front;
  const activated = [];
  const guard = new FocusGuard({
    chromePid: CHROME,
    onBrowserEvent: (l) => (events.add(l), () => events.delete(l)),
    frontmost: { start: (l) => (front = l), stop: () => {} },
    activate: async (pid) => void activated.push(pid),
    now: () => t,
    ...options,
  });
  return {
    guard,
    activated,
    advance: (ms) => (t += ms),
    now: () => t,
    front: (pid) => front(pid, t),
    event: (e) => events.forEach((l) => l(e)),
  };
}
const dialog = { method: "Page.javascriptDialogOpening", params: { type: "alert", message: "x" }, sessionId: "S" };
const popup = { method: "Target.targetCreated", params: { targetInfo: { targetId: "P", type: "page", openerId: "T" } } };

test("focus-guard: steal-prone events are dialogs and new tabs or windows", () => {
  assert.equal(isFocusStealingEvent(dialog), true);
  assert.equal(isFocusStealingEvent(popup), true);
  assert.equal(isFocusStealingEvent({ method: "Target.targetCreated", params: { targetInfo: { targetId: "N", type: "page" } } }), true, "the agent's own new Space window");
  assert.equal(isFocusStealingEvent({ method: "Target.targetCreated", params: { targetInfo: { targetId: "W", type: "service_worker", openerId: "T" } } }), false);
  assert.equal(isFocusStealingEvent({ method: "Page.frameNavigated", params: {} }), false);
});

test("focus-guard: Chrome activating itself after a dialog gives the foreground back", async () => {
  const r = rig();
  r.front(OTHER);
  r.advance(1000);
  r.event(dialog);
  r.advance(120);
  r.front(CHROME);
  const stolenAt = r.now();
  await sleep(0);
  assert.deepEqual(r.activated, [OTHER]);
  assert.equal(r.guard.isStolen(stolenAt + 40), true, "keys while Chrome is front");
  r.advance(90);
  r.front(OTHER);
  assert.equal(r.guard.isStolen(stolenAt - 100), true, "slack before the notice (poll lag)");
  assert.equal(r.guard.isStolen(r.now() + 100), true, "slack after the restore");
  assert.equal(r.guard.isStolen(r.now() + 400), false);
  assert.equal(r.guard.isStolen(stolenAt - 400), false);
});

test("focus-guard: a give-back that does not take (Chrome stays front) stops counting after maxStealMs", async () => {
  const r = rig();
  r.front(OTHER);
  r.advance(1000);
  r.event(popup);
  r.advance(200);
  r.front(CHROME);
  const stolenAt = r.now();
  await sleep(0);
  assert.deepEqual(r.activated, [OTHER], "give-back tried");
  // the frontmost app never changes back
  r.advance(1000);
  assert.equal(r.guard.isStolen(r.now()), true, "within the cap: still a stray key");
  r.advance(4000);
  assert.equal(r.guard.isStolen(r.now()), false, "Chrome still front seconds later: keys are the person's again");
  assert.equal(r.guard.isStolen(stolenAt + 500), true, "the start of the interval still counts");
});

test("focus-guard: the user's own switch to the Space Chrome is left alone", async () => {
  const r = rig();
  r.front(OTHER);
  r.advance(5000);
  r.front(CHROME); // no page event before
  await sleep(0);
  assert.deepEqual(r.activated, []);
  assert.equal(r.guard.isStolen(r.now()), false);
  // A dialog while Chrome is already front (here 1 s after the user's switch) changes nothing.
  r.advance(1000);
  r.event(dialog);
  r.advance(1000);
  r.event(popup);
  assert.deepEqual(r.activated, []);
});

test("focus-guard: an activation that arrives just before its CDP event still counts; a stale event does not", async () => {
  const r = rig();
  r.front(OTHER);
  r.advance(1000);
  r.front(CHROME);
  r.advance(100);
  r.event(popup);
  await sleep(0);
  assert.deepEqual(r.activated, [OTHER]);
  r.front(OTHER);
  r.advance(3000); // event 3 s old
  r.front(CHROME);
  await sleep(0);
  assert.deepEqual(r.activated, [OTHER]);
});

test("focus-guard: enabled on macOS unless WWT_FOCUS_GUARD=off", () => {
  assert.equal(focusGuardEnabled({}, "darwin"), true);
  assert.equal(focusGuardEnabled({ WWT_FOCUS_GUARD: "off" }, "darwin"), false);
  assert.equal(focusGuardEnabled({}, "win32"), false);
  assert.equal(focusGuardEnabled({}, "linux"), false);
});

function fakeBridge() {
  const inputs = new Set();
  return {
    available: () => true,
    onPageInput: (l) => (inputs.add(l), () => inputs.delete(l)),
    onTabEvent: () => () => {},
    input: (e) => inputs.forEach((l) => l(e)),
  };
}

test("ui: keys typed while the foreground was stolen never take over; clicks and later keys do", async () => {
  const bridge = fakeBridge();
  const w = new DaemonInputWatcher({ agentLog: new FakeAgentInputLog(), bridge, recheckMs: 0 });
  const got = [];
  w.on("userInput", (e) => got.push(e));
  await w.watch(1, "T");
  const t = Date.now();
  w.setFocusStolen((at) => at >= t && at <= t + 300);
  bridge.input({ targetId: "T", windowId: 9, frameId: 0, rec: { type: "keydown", at: t + 50, top: true, key: "ㅓ", code: "KeyJ", mods: 0 } });
  bridge.input({ targetId: "T", windowId: 9, frameId: 0, rec: { type: "paste", at: t + 60, top: true } });
  bridge.input({ targetId: "T", windowId: 9, frameId: 0, rec: { type: "pointerdown", at: t + 70, top: true, x: 1, y: 1, button: 0 } });
  bridge.input({ targetId: "T", windowId: 9, frameId: 0, rec: { type: "keydown", at: t + 1000, top: true, key: "a", code: "KeyA", mods: 0 } });
  await sleep(260); // keys wait for the guard's poll
  assert.deepEqual(got.map((e) => e.kind).sort(), ["key", "pointer"]);
  assert.equal(w.stats.strayKeys, 2);
});

// Control misjudgement investigation (WWT_CONTROL_DIAG): the evidence lines never change a decision.
test("control-diag: off by default; a file path turns it on; lines are JSON with the event", async () => {
  assert.equal(controlDiagFromEnv({}), undefined);
  assert.equal(controlDiagFromEnv({ WWT_CONTROL_DIAG: "off" }), undefined);
  assert.equal(controlDiagFromEnv({ WWT_CONTROL_DIAG: "0" }), undefined);
  const file = join(mkdtempSync(join(tmpdir(), "wwt-diag-")), "d.jsonl");
  assert.equal(controlDiagFromEnv({ WWT_CONTROL_DIAG: file })?.file, file);
  const d = new ControlDiag(file, "linux");
  d.setFront(() => ({ pid: 1, chromePid: 2, chromeFront: false }));
  d.write({ ev: "control", spaceId: 1, source: "window-input" });
  await sleep(20);
  const line = JSON.parse(readFileSync(file, "utf8").trim());
  assert.equal(line.ev, "control");
  assert.equal(line.source, "window-input");
  assert.deepEqual(line.guard, { pid: 1, chromePid: 2, chromeFront: false });
  assert.equal(typeof line.t, "number");
});

test("control-diag: stray keys and real user input are logged with evidence; take-over decisions are unchanged", async () => {
  const run = async (withDiag) => {
    const bridge = fakeBridge();
    const log = new FakeAgentInputLog();
    const w = new DaemonInputWatcher({ agentLog: log, bridge, recheckMs: 0 });
    const got = [];
    const diag = [];
    w.on("userInput", (e) => got.push(e.kind));
    if (withDiag) w.setDiag((e) => diag.push(e));
    await w.watch(1, "T");
    const t = Date.now();
    log.append({ targetId: "T", kind: "mouse", type: "mousePressed", x: 5, y: 5, sentAt: t - 900, ackAt: t - 880 });
    w.setFocusStolen((at) => at >= t && at <= t + 300);
    bridge.input({ targetId: "T", windowId: 9, frameId: 0, rec: { type: "keydown", at: t + 50, top: true, key: "ㄱ", code: "KeyR", mods: 0, focus: true } });
    bridge.input({ targetId: "T", windowId: 9, frameId: 0, rec: { type: "pointerdown", at: t + 70, top: true, x: 300, y: 200, button: 0 } });
    bridge.input({ targetId: "T", windowId: 9, frameId: 0, rec: { type: "keydown", at: t + 1000, top: true, key: "a", code: "KeyA", mods: 0 } });
    await sleep(260);
    return { got: got.sort(), diag };
  };
  const plain = await run(false);
  const traced = await run(true);
  assert.deepEqual(traced.got, plain.got, "diagnostics never change what takes over");
  assert.deepEqual(plain.got, ["key", "pointer"], "the co-work rule: a click or a key outside a steal still takes over");
  const byEv = Object.groupBy(traced.diag, (e) => e.ev);
  assert.equal(byEv["input.stray"]?.length, 1);
  assert.equal(byEv["input.stray"][0].rec.key, "ㄱ");
  assert.equal(byEv["input.stray"][0].stolen, true);
  assert.equal(byEv["input.user"]?.length, 2);
  const click = byEv["input.user"].find((e) => e.rec.type === "pointerdown");
  assert.equal(click.agentTab.length, 1, "the agent's last input on the tab is attached");
  assert.equal(click.agentTab[0].dtAck, 950, "with its gap to the page event");
  assert.equal(click.stolen, true);
});

test("control-diag: FocusGuard reports each foreground change with its verdict", async () => {
  const seen = [];
  const r = rig({ onFront: (e) => seen.push(e.verdict) });
  r.front(OTHER);
  r.advance(1000);
  r.event(dialog);
  r.advance(100);
  r.front(CHROME); // steal
  r.advance(100);
  r.front(OTHER);
  r.advance(5000);
  r.front(CHROME); // user switched to Chrome (no page event)
  await sleep(0);
  assert.deepEqual(seen, ["other", "steal", "other", "unexplained"]);
  assert.equal(r.guard.frontInfo().chromeFront, true);
  assert.equal(r.guard.frontInfo().steals, 1);
  r.guard.dispose();
});

test("focus-guard: expect() gives the foreground back after a launch or a restore", async () => {
  const r = rig();
  r.front(CHROME); // Chrome came up in front at launch; the guard never saw the app before it
  r.guard.expect(OTHER);
  await sleep(0);
  assert.deepEqual(r.activated, [OTHER], "given back to the app that was in front before the launch");
  r.front(OTHER);
  r.advance(5000);
  r.guard.expect(); // a minimized window is about to be restored
  r.advance(200);
  r.front(CHROME);
  await sleep(0);
  assert.deepEqual(r.activated, [OTHER, OTHER]);
  r.front(OTHER);
  r.advance(5000);
  r.front(CHROME); // the person switches to Chrome themselves: left alone
  await sleep(0);
  assert.deepEqual(r.activated, [OTHER, OTHER]);
});
