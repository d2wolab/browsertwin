/**
 * ownership: control state machine T1–T5, take-over moment, change tracking,
 * waiters / resumePending, ControlEvent fields.
 * Run: npm test -w @wwt/daemon -- --test-name-pattern="ownership"
 */
import test from "node:test";
import assert from "node:assert/strict";

import { ChangeTracker } from "../dist/ownership/index.js";
import { cdp, connect, makeHost, sentSince, tick } from "./sdk-host-helpers.mjs";

/** Minimal InputWatcher stand-in. */
class FakeWatcher {
  constructor() {
    this.listeners = { userInput: new Set(), userTabAction: new Set() };
    this.watched = new Set();
  }
  on(event, l) {
    this.listeners[event].add(l);
    return () => this.listeners[event].delete(l);
  }
  async watch(_spaceId, targetId) {
    this.watched.add(targetId);
  }
  unwatch(targetId) {
    this.watched.delete(targetId);
  }
  input(e) {
    for (const l of this.listeners.userInput) l({ at: Date.now(), source: "content-script", ...e });
  }
  tab(e) {
    for (const l of this.listeners.userTabAction) l({ at: Date.now(), ...e });
  }
}

const PAGE_TOUCHING = ["Page.reload", "Page.navigate", "Target.activateTarget", "Page.bringToFront", "Browser.setWindowBounds", "Target.detachFromTarget", "Target.closeTarget", "Target.createTarget"];

async function setup(hostOpts = {}, makeOpts = {}) {
  const watcher = new FakeWatcher();
  const env = await makeHost({ ...makeOpts, host: { inputWatcher: watcher, takeoverQuietMs: 150, takeoverMaxWaitMs: 600, ...hostOpts } });
  const events = [];
  env.host.store.events.on("control", (e) => events.push(e));
  const sdk = connect(env.host, "own");
  const ref = await sdk.createTaskSpace("own");
  sdk.useTaskSpace(ref.id);
  const c = cdp(sdk);
  const targetId = (await sdk.listTabs()).tabs[0].targetId;
  const sid = (await c.send("Target.attachToTarget", { targetId, flatten: true })).result.sessionId;
  await tick(10);
  return { ...env, watcher, events, sdk, c, ref, targetId, sid, space: () => env.host.store.record(ref.id) };
}

test("ownership: T1a app take-over — event fields, gate, page untouched", async () => {
  const env = await setup();
  const from = env.chrome.log.length;
  const e = await env.host.ownership.takeOver(env.ref.id, "app");
  assert.equal(e.spaceId, env.ref.id);
  assert.equal(e.from, "agent");
  assert.equal(e.to, "agentDelegatedToUser");
  assert.equal(e.reason, "manual_takeover");
  assert.equal(e.source, "app");
  assert.equal(typeof e.at, "number");
  assert.deepEqual(env.events, [e]);
  assert.deepEqual(await env.sdk.listTabs(), { error: "manual_takeover", error_code: "BTWIN_TASK_SPACE_USER_IN_CONTROL" });
  await tick(20);
  const sent = sentSince(env.chrome, from);
  assert.ok(!sent.some((m) => PAGE_TOUCHING.includes(m.method)), `page touched: ${sent.map((m) => m.method)}`);
  assert.equal(await env.host.ownership.takeOver(env.ref.id, "app"), undefined, "no-op when already delegated");
  assert.equal(env.events.length, 1);
  await env.host.dispose();
});

test("ownership: T1b/T3b toolbar toggle takes and gives back (window-button)", async () => {
  const env = await setup();
  const windowId = env.space().windowId;
  env.bridge.pressToolbar({ windowId, action: "toggle", at: Date.now() });
  await tick(5);
  assert.equal(env.space().ownership, "agentDelegatedToUser");
  assert.equal(env.events[0].source, "window-button");
  env.bridge.pressToolbar({ windowId, action: "toggle", at: Date.now() });
  await tick(5);
  assert.equal(env.space().ownership, "agent");
  const back = env.events[1];
  assert.equal(back.source, "window-button");
  assert.equal(back.by, "user");
  assert.ok(back.changes);
  env.bridge.pressToolbar({ windowId, action: "giveBack", at: Date.now() });
  await tick(5);
  assert.equal(env.events.length, 2, "explicit giveBack while agent changes nothing");
  env.bridge.pressToolbar({ windowId: 424242, action: "toggle", at: Date.now() });
  await tick(5);
  assert.equal(env.events.length, 2, "unknown window ignored");
  await env.host.dispose();
});

test("ownership: T1c/T1d input — pointer/key take over, wheel only marks userScrolled", async () => {
  const env = await setup();
  env.watcher.input({ spaceId: env.ref.id, targetId: env.targetId, kind: "wheel" });
  await tick(5);
  assert.equal(env.space().ownership, "agent", "wheel is not a take-over");
  env.watcher.input({ spaceId: env.ref.id, targetId: env.targetId, kind: "pointer" });
  await tick(5);
  assert.equal(env.space().ownership, "agentDelegatedToUser");
  assert.equal(env.events[0].source, "window-input");
  assert.equal(env.events[0].userScrolled, true);
  await env.host.ownership.giveBack(env.ref.id, "app");
  env.watcher.input({ spaceId: env.ref.id, targetId: env.targetId, kind: "key", source: "viewer" });
  await tick(5);
  assert.equal(env.events[2].source, "viewer-input");
  assert.equal(env.events[2].userScrolled, undefined);
  await env.host.dispose();
});

test("ownership: user tab actions take over, except the ones the agent just caused", async () => {
  const env = await setup();
  const t2 = (await env.sdk.createTab("https://example.test/2")).targetId;
  env.watcher.tab({ spaceId: env.ref.id, kind: "created", targetId: t2 });
  env.watcher.tab({ spaceId: env.ref.id, kind: "activated", targetId: t2 });
  await tick(5);
  assert.equal(env.space().ownership, "agent", "agent's own createTab is not user input");
  await tick(1600);
  env.watcher.tab({ spaceId: env.ref.id, kind: "navigated-typed", targetId: t2 });
  await tick(5);
  assert.equal(env.space().ownership, "agentDelegatedToUser");
  assert.equal(env.events[0].source, "window-input");
  await env.host.dispose();
});

test("ownership: T2 handOff and T4a takeOver by the agent; T5 complete; claim", async () => {
  const env = await setup();
  assert.equal(await env.sdk.handOffTaskSpace(), `${env.ref.id} has been handed off to the user.`);
  assert.equal(env.events[0].source, "agent");
  assert.equal(env.events[0].interrupted, undefined);
  assert.equal(await env.sdk.takeOverTaskSpace(), `${env.ref.id} has been taken over by the agent.`);
  const back = env.events[1];
  assert.equal(back.to, "agent");
  assert.equal(back.by, "agent");
  assert.equal(back.source, "agent");
  assert.equal(env.space().resumePending, false, "agent take-over never sets resumePending");
  assert.equal(await env.sdk.completeTaskSpace(), `${env.ref.id} task space completed.`);
  assert.equal(env.events[2].to, "user");
  assert.equal(env.host.focus.target(env.ref.id), undefined);
  const claimed = await env.sdk.claimTaskSpace(env.ref.id, "again");
  assert.deepEqual(claimed, { id: env.ref.id, taskId: "again", name: "again" });
  assert.equal(env.events[3].to, "agent");
  assert.equal(env.events[3].by, "agent");
  await env.host.dispose();
});

test("ownership: T4a waits for 2 s (here 150 ms) of user quiet, bounded by the max wait", async () => {
  const env = await setup();
  await env.host.ownership.takeOver(env.ref.id, "app");
  env.watcher.input({ spaceId: env.ref.id, targetId: env.targetId, kind: "key" });
  const t0 = Date.now();
  await env.sdk.takeOverTaskSpace();
  const waited = Date.now() - t0;
  assert.ok(waited >= 130, `waited ${waited} ms`);
  assert.equal(env.space().ownership, "agent");
  // continuous typing: the wait ends at maxWait (600 ms) but the user keeps control (never overridden)
  await env.host.ownership.takeOver(env.ref.id, "app");
  const timer = setInterval(() => env.host.ownership.noteUserActivity(env.ref.id), 40);
  const t1 = Date.now();
  const refused = await env.sdk.takeOverTaskSpace();
  const waited2 = Date.now() - t1;
  assert.ok(waited2 >= 550 && waited2 < 1200, `bounded wait ${waited2} ms`);
  assert.equal(refused?.error_code, "BTWIN_TASK_SPACE_USER_IN_CONTROL");
  assert.equal(refused?.detail, "user-still-active", "the worker turns this into 'wait until the user hands control back'");
  assert.equal(refused?.spaceId, env.ref.id);
  assert.equal(env.space().ownership, "agentDelegatedToUser", "active input is never overridden by the max wait");
  // claimTaskSpace follows the same rule for a space the user controls
  const refusedClaim = await env.sdk.claimTaskSpace(env.ref.id, "grab");
  clearInterval(timer);
  assert.equal(refusedClaim?.error_code, "BTWIN_TASK_SPACE_USER_IN_CONTROL");
  assert.equal(env.space().ownership, "agentDelegatedToUser");
  assert.notEqual(env.space().name, "grab");
  // once the user is quiet, the claim goes through
  await tick(200);
  assert.equal((await env.sdk.claimTaskSpace(env.ref.id, "grab")).id, env.ref.id);
  assert.equal(env.space().ownership, "agent");
  // no recent input: immediate
  await env.host.ownership.takeOver(env.ref.id, "system");
  const t2 = Date.now();
  await tick(200);
  await env.sdk.takeOverTaskSpace();
  assert.ok(Date.now() - t2 < 400);
  await env.host.dispose();
});

test("ownership: take-over moment — gate first, pressed button/key released once, interrupted reported", async () => {
  const env = await setup();
  await env.c.send("Input.dispatchMouseEvent", { type: "mousePressed", x: 10, y: 20, button: "left", clickCount: 1 }, env.sid);
  await env.c.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 30, y: 40, button: "left", buttons: 1 }, env.sid);
  await env.c.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Shift", code: "ShiftLeft", windowsVirtualKeyCode: 16 }, env.sid);
  await env.c.send("Input.dispatchKeyEvent", { type: "keyDown", key: "a", code: "KeyA", windowsVirtualKeyCode: 65 }, env.sid);
  await env.c.send("Input.dispatchKeyEvent", { type: "keyUp", key: "a", code: "KeyA", windowsVirtualKeyCode: 65 }, env.sid);
  const from = env.chrome.log.length;
  let logAtEvent = -1;
  env.host.store.events.on("control", () => (logAtEvent = env.chrome.log.length));
  const e = await env.host.ownership.takeOver(env.ref.id, "window-input");
  assert.equal(logAtEvent, from, "state flipped and event emitted before any release went out");
  assert.equal(e.interrupted.targetId, env.targetId);
  assert.equal(e.interrupted.method, "Input.dispatchKeyEvent");
  await tick(20);
  const sent = sentSince(env.chrome, from).filter((m) => m.method.startsWith("Input."));
  assert.deepEqual(
    sent.map((m) => [m.method, m.params.type, m.params.x, m.params.y, m.params.key]),
    [
      ["Input.dispatchMouseEvent", "mouseReleased", 30, 40, undefined],
      ["Input.dispatchKeyEvent", "keyUp", undefined, undefined, "Shift"],
    ],
  );
  assert.ok(sent.every((m) => m.sessionId === env.sid));
  assert.ok(env.inputLog.records.some((r) => r.type === "mouseReleased" && r.synthesized), "release logged as agent input");
  // further agent input is blocked
  const r = await env.c.try("Input.dispatchKeyEvent", { type: "keyDown", key: "b" }, env.sid);
  assert.equal(r.sendError?.code, "BTWIN_TASK_SPACE_USER_IN_CONTROL");
  // a second take-over cycle sends no stale releases
  await env.host.ownership.giveBack(env.ref.id, "app");
  const from2 = env.chrome.log.length;
  await env.host.ownership.takeOver(env.ref.id, "app");
  await tick(20);
  assert.ok(!sentSince(env.chrome, from2).some((m) => m.method.startsWith("Input.")));
  await env.host.dispose();
});

test("ownership: interrupted comes from an un-acked humanizer record; none when the agent was idle", async () => {
  const env = await setup();
  const idle = await env.host.ownership.takeOver(env.ref.id, "app");
  assert.equal(idle.interrupted, undefined);
  await env.host.ownership.giveBack(env.ref.id, "app");
  const rec = env.inputLog.append({ targetId: env.targetId, kind: "text", type: "insertText", sentAt: Date.now() - 5000, synthesized: false });
  const e = await env.host.ownership.takeOver(env.ref.id, "app");
  assert.deepEqual(e.interrupted, { targetId: env.targetId, method: "Input.insertText", at: rec.sentAt });
  await env.host.dispose();
});

test("ownership: changes while the user had control are reported on give-back; snapshot follows the user's tab", async () => {
  const env = await setup();
  const keep = (await env.sdk.createTab("https://example.test/keep")).targetId;
  const doomed = (await env.sdk.createTab("https://example.test/doomed")).targetId;
  await tick(10);
  await env.host.ownership.takeOver(env.ref.id, "app");
  const windowId = env.space().windowId;
  // user: opens a tab, navigates one, closes one, opens+closes a scratch tab, switches tab
  const opened = env.chrome.openTab(windowId, "https://example.test/new", { active: true });
  const scratch = env.chrome.openTab(windowId, "https://example.test/scratch", { active: true });
  await tick(20);
  env.chrome.navigate(keep, "https://example.test/keep2");
  env.chrome.navigate(keep, "https://example.test/keep3");
  env.chrome.closeTab(doomed);
  env.chrome.closeTab(scratch.targetId);
  await tick(20);
  env.bridge.fire({ kind: "activated", targetId: keep, windowId, at: Date.now() });
  await tick(20);
  await env.host.settle();
  const back = await env.host.ownership.giveBack(env.ref.id, "app");
  assert.deepEqual(back.changes, {
    activeTargetId: keep,
    activeChanged: true,
    navigated: [{ targetId: keep, from: "https://example.test/keep", to: "https://example.test/keep3" }],
    openedTabs: [opened.targetId],
    closedTabs: [doomed],
  });
  await env.sdk.snapshot();
  assert.equal(env.engine.calls.at(-1).ctx.targetId, keep, "snapshot takes the tab the user was looking at");
  // a turn without changes reports empty changes
  await env.host.ownership.takeOver(env.ref.id, "app");
  const quiet = await env.host.ownership.giveBack(env.ref.id, "app");
  assert.deepEqual(quiet.changes, { activeTargetId: keep, activeChanged: false, navigated: [], openedTabs: [], closedTabs: [] });
  await env.host.dispose();
});

test("ownership: waiters and resumePending", async () => {
  const env = await setup();
  const states = [];
  env.host.store.events.on("stateChanged", (s) => states.push(s));
  // no waiting script → resumePending
  await env.host.ownership.takeOver(env.ref.id, "app");
  let back = await env.host.ownership.giveBack(env.ref.id, "app");
  assert.equal(back.waiters, 0);
  assert.equal(env.space().resumePending, true);
  assert.deepEqual(states.at(-1), { spaceId: env.ref.id, stateText: "", resumePending: true });
  assert.equal(env.host.store.get(env.ref.id).resumePending, true, "visible through SpaceRegistry (spaces.list)");
  env.host.ownership.ack(env.ref.id);
  assert.equal(env.space().resumePending, false);
  // a new run selecting the Space also clears it
  await env.host.ownership.takeOver(env.ref.id, "app");
  await env.host.ownership.giveBack(env.ref.id, "app");
  assert.equal(env.space().resumePending, true);
  const next = connect(env.host, "next-run");
  next.useTaskSpace(env.ref.id);
  assert.equal(env.space().resumePending, false);
  // a waiting script (probe within 5 s) → waiters 1, no resumePending
  await env.host.ownership.takeOver(env.ref.id, "app");
  await assert.rejects(env.sdk.snapshot({ maxResultLength: 1 }), (e) => e.error_code === "BTWIN_TASK_SPACE_USER_IN_CONTROL");
  const other = connect(env.host, "prober");
  other.useTaskSpace(env.ref.id);
  assert.deepEqual(await other.setAgentTaskState("Waiting for the user"), { error: "manual_takeover", error_code: "BTWIN_TASK_SPACE_USER_IN_CONTROL" });
  await other.listTabs(); // not a probe
  back = await env.host.ownership.giveBack(env.ref.id, "window-button");
  assert.equal(back.waiters, 2);
  assert.equal(env.space().resumePending, false);
  // "다 했어요" (give back) while already agent: re-emits, changes nothing
  const n = env.events.length;
  const again = await env.host.ownership.giveBack(env.ref.id, "app");
  assert.equal(env.events.length, n + 1);
  assert.equal(again.from, "agent");
  assert.equal(again.to, "agent");
  assert.equal(again.by, "user");
  assert.equal(env.space().resumePending, false);
  await env.host.dispose();
});

test("ownership: setAgentTaskState text reaches stateChanged, overlay and badge", async () => {
  const calls = [];
  const overlay = {
    async setSpaceState(spaceId, state, text) {
      calls.push(["state", spaceId, state, text]);
    },
    async moveCursor(t, x, y) {
      calls.push(["cursor", t, x, y]);
    },
    forget() {},
  };
  const env = await setup({ overlay });
  assert.equal(await env.sdk.setAgentTaskState("로그인 필요: example"), `${env.ref.id} state updated.`);
  await tick(5);
  assert.deepEqual(calls.at(-1), ["state", env.ref.id, "agent", "로그인 필요: example"]);
  assert.equal(env.bridge.badges.get(env.space().windowId).text, "AI");
  await env.sdk.handOffTaskSpace();
  await tick(5);
  assert.deepEqual(calls.at(-1), ["state", env.ref.id, "delegated", "로그인 필요: example"]);
  assert.equal(env.bridge.badges.get(env.space().windowId).text, "나");
  await env.sdk.takeOverTaskSpace();
  assert.equal(await env.sdk.animationHighlightMouseToPosition(5, 6), `${env.ref.id} mouse highlight shown.`);
  assert.deepEqual(calls.at(-1), ["cursor", env.targetId, 5, 6]);
  await env.host.dispose();
});

test("ownership: ChangeTracker reduces to net effect", () => {
  const t = new ChangeTracker();
  t.navigated(1, "x", "a", "b"); // not recording → ignored
  t.begin(1, "A");
  t.opened(1, "N");
  t.navigated(1, "N", "", "u1");
  t.closed(1, "N");
  t.navigated(1, "A", "p", "q");
  t.navigated(1, "A", "q", "p");
  t.navigated(1, "B", "1", "2");
  t.closed(1, "C");
  t.closed(1, "C");
  assert.deepEqual(t.end(1, "A"), { activeTargetId: "A", activeChanged: false, navigated: [{ targetId: "B", from: "1", to: "2" }], openedTabs: [], closedTabs: ["C"] });
  assert.deepEqual(t.end(1, undefined), { activeChanged: false, navigated: [], openedTabs: [], closedTabs: [] });
});

test("ownership: 20 alternating take-over / give-back cycles stay consistent", async () => {
  const env = await setup();
  const windowId = env.space().windowId;
  const paths = ["app", "window-button", "window-input", "window-input", "viewer-input"];
  for (let i = 0; i < 20; i++) {
    const path = paths[i % paths.length];
    if (path === "window-button") env.bridge.pressToolbar({ windowId, action: "takeOver", at: Date.now() });
    else if (path === "window-input") env.watcher.input({ spaceId: env.ref.id, targetId: env.targetId, kind: i % 2 ? "pointer" : "key" });
    else if (path === "viewer-input") env.watcher.input({ spaceId: env.ref.id, targetId: env.targetId, kind: "pointer", source: "viewer" });
    else await env.host.ownership.takeOver(env.ref.id, "app");
    await tick(2);
    assert.equal(env.space().ownership, "agentDelegatedToUser", `cycle ${i}`);
    const blocked = await env.c.try("Runtime.evaluate", { expression: "1" }, env.sid);
    assert.equal(blocked.sendError?.code, "BTWIN_TASK_SPACE_USER_IN_CONTROL");
    if (i % 2) env.bridge.pressToolbar({ windowId, action: "giveBack", at: Date.now() });
    else await env.host.ownership.giveBack(env.ref.id, "app");
    await tick(2);
    assert.equal(env.space().ownership, "agent", `cycle ${i} back`);
    assert.ok((await env.c.try("Runtime.evaluate", { expression: "1" }, env.sid)).reply);
  }
  assert.equal(env.events.length, 40, "one event per transition");
  assert.deepEqual(
    env.events.filter((e) => e.to === "agentDelegatedToUser").map((e) => e.source),
    Array.from({ length: 20 }, (_, i) => paths[i % paths.length]),
  );
  await env.host.dispose();
});

test("ownership: uiWiring external — the input watcher drives take-overs; host only feeds the T4a quiet clock", async () => {
  const env = await setup({ uiWiring: "external" });
  assert.equal(env.watcher.watched.size, 0, "host does not watch tabs");
  env.watcher.input({ spaceId: env.ref.id, targetId: env.targetId, kind: "pointer" });
  await tick(5);
  assert.equal(env.space().ownership, "agent", "watcher input is not turned into a take-over here");
  env.bridge.pressToolbar({ windowId: env.space().windowId, action: "toggle", at: Date.now() });
  await tick(5);
  assert.equal(env.space().ownership, "agent", "toolbar not subscribed");
  assert.equal(env.bridge.badges.size, 0, "no badge painting");
  const t2 = (await env.sdk.createTab("https://example.test/2")).targetId;
  assert.equal(env.host.ownership.isAgentTabAction(env.ref.id, t2), true, "attachUi can filter agent-caused tab actions");
  // what attachUi does: SpaceControl.takeOver; user keeps typing → T4a waits
  await env.host.ownership.takeOver(env.ref.id, "window-input");
  env.watcher.input({ spaceId: env.ref.id, targetId: env.targetId, kind: "key" });
  const t0 = Date.now();
  await env.sdk.takeOverTaskSpace();
  assert.ok(Date.now() - t0 >= 130, "quiet clock fed by the watcher");
  await env.host.dispose();
});

test("ownership: extension created/activated for a new Space's first tab is not a take-over", async () => {
  const env = await setup();
  const sdk2 = connect(env.host, "fresh");
  const r = await sdk2.createTaskSpace("fresh");
  const s = env.host.store.record(r.id);
  const first = s.targetIds[0];
  env.watcher.tab({ spaceId: r.id, kind: "created", targetId: first });
  env.watcher.tab({ spaceId: r.id, kind: "activated", targetId: first });
  await tick(5);
  assert.equal(s.ownership, "agent");
  assert.equal(env.host.ownership.isAgentTabAction(r.id, first), true);
  await env.host.dispose();
});

test("ownership: a late extension created/activated for a tab the daemon made stays the agent's; user actions still take over", async () => {
  const env = await setup();
  const sdk2 = connect(env.host, "late");
  const r = await sdk2.createTaskSpace("late");
  const s = env.host.store.record(r.id);
  const first = s.targetIds[0];
  await new Promise((res) => setTimeout(res, 1700)); // past AGENT_TAB_ACTION_GRACE_MS (load delayed the report)
  env.watcher.tab({ spaceId: r.id, kind: "created", targetId: first });
  env.watcher.tab({ spaceId: r.id, kind: "activated", targetId: first });
  await tick(5);
  assert.equal(s.ownership, "agent", "late reports of the daemon's own window are not a take-over");
  assert.equal(env.host.ownership.isAgentTabAction(r.id, first, "created"), true);
  assert.equal(env.host.ownership.isAgentTabAction(r.id, first, "activated"), false, "only the first activation is the agent's");
  env.watcher.tab({ spaceId: r.id, kind: "created", targetId: "USER-TAB" });
  await tick(5);
  assert.equal(s.ownership, "agentDelegatedToUser", "a tab the user opens (new target id) still takes over");
  await env.host.dispose();
});

test("ownership: a later activation of a daemon-made tab is the user's", async () => {
  const env = await setup();
  const sdk2 = connect(env.host, "act");
  const r = await sdk2.createTaskSpace("act");
  const s = env.host.store.record(r.id);
  const first = s.targetIds[0];
  env.watcher.tab({ spaceId: r.id, kind: "activated", targetId: first }); // the creation's own activation
  await new Promise((res) => setTimeout(res, 1700));
  env.watcher.tab({ spaceId: r.id, kind: "activated", targetId: first }); // the user switching back later
  await tick(5);
  assert.equal(s.ownership, "agentDelegatedToUser");
  await env.host.dispose();
});

test("ownership: a tab the user opens (target=_blank) is in openedTabs only, not in navigated", async () => {
  const t = new ChangeTracker();
  t.begin(1, "A");
  t.opened(1, "N");
  t.navigated(1, "N", "", "https://example.test/page?tab=1");
  t.navigated(1, "N", "https://example.test/page?tab=1", "https://example.test/page?tab=2");
  t.navigated(1, "A", "https://example.test/a", "https://example.test/b");
  assert.deepEqual(t.end(1, "N"), {
    activeTargetId: "N",
    activeChanged: true,
    navigated: [{ targetId: "A", from: "https://example.test/a", to: "https://example.test/b" }],
    openedTabs: ["N"],
    closedTabs: [],
  });
  // end-to-end through the tracker: Chrome announces the tab with an empty URL, then fills it in
  const env = await setup();
  await env.host.ownership.takeOver(env.ref.id, "window-input");
  const windowId = env.space().windowId;
  const tab = env.chrome.openTab(windowId, "", { openerId: env.targetId, active: true });
  await tick(20);
  env.chrome.navigate(tab.targetId, "https://example.test/page?tab=1");
  await tick(20);
  await env.host.settle();
  const back = await env.host.ownership.giveBack(env.ref.id, "app");
  assert.deepEqual(back.changes.openedTabs, [tab.targetId]);
  assert.deepEqual(back.changes.navigated, []);
  await env.host.dispose();
});

test("ownership: snapshot wraps engine.capture with hideForCapture (hide → capture → restore)", async () => {
  const order = [];
  const env = await setup({
    hideForCapture: async (t) => {
      order.push(`hide:${t}`);
      return async () => void order.push(`restore:${t}`);
    },
  });
  const orig = env.engine.capture.bind(env.engine);
  env.engine.capture = async (ctx, options) => {
    order.push(`capture:${ctx.targetId}`);
    return orig(ctx, options);
  };
  await env.sdk.snapshot();
  assert.deepEqual(order, [`hide:${env.targetId}`, `capture:${env.targetId}`, `restore:${env.targetId}`]);
  await env.host.dispose();
});

test("ownership: a slow extension activation stays the agent's (grace counts from when Chrome did it); a later user tab switch still takes over", async () => {
  const env = await setup({ uiWiring: "external" });
  const t2 = (await env.sdk.createTab("https://example.test/slow-2")).targetId;
  await tick(1600); // creation grace over
  // first activations of daemon-created tabs are the agent's anyway: use them up so only the grace decides
  env.host.ownership.isAgentTabAction(env.ref.id, env.targetId, "activated");
  env.host.ownership.isAgentTabAction(env.ref.id, t2, "activated");
  assert.equal(env.host.ownership.isAgentTabAction(env.ref.id, env.targetId, "activated"), false);
  // Windows: the extension's tabs.update / onActivated report can take longer than the 1.5 s grace.
  const real = env.bridge.activateTab.bind(env.bridge);
  env.bridge.activateTab = async (t) => {
    await tick(1700);
    return real(t);
  };
  await env.c.send("Target.activateTarget", { targetId: env.targetId });
  assert.equal(env.host.ownership.isAgentTabAction(env.ref.id, env.targetId, "activated"), true, "the late `activated` report is the agent's");
  assert.ok(env.host.ownership.tabActionGrace(env.ref.id, env.targetId).target > 1000, "grace re-armed after the activation finished");
  env.bridge.activateTab = real;
  await tick(1600);
  assert.equal(env.host.ownership.isAgentTabAction(env.ref.id, t2, "activated"), false, "a person's tab switch after the grace is theirs (co-work rule)");
  await env.host.dispose();
});

test("ownership: a slow extension createTab — its `activated` before the call returns is the agent's; other kinds and later switches stay the person's (Windows 19 tab-limit)", async () => {
  const env = await setup({ uiWiring: "external" });
  await tick(1600); // creation grace of the first tab over
  const own = env.host.ownership;
  env.host.ownership.isAgentTabAction(env.ref.id, env.targetId, "activated"); // use up the first tab's first activation
  const real = env.bridge.createTab.bind(env.bridge);
  const during = {};
  env.bridge.createTab = async (...args) => {
    const id = await real(...args);
    await tick(1700); // Windows: activated +1661 ms, return +1668 ms
    during.activated = own.isAgentTabAction(env.ref.id, id, "activated");
    during.created = own.isAgentTabAction(env.ref.id, id, "created");
    during.removedOther = own.isAgentTabAction(env.ref.id, env.targetId, "removed");
    during.typedOther = own.isAgentTabAction(env.ref.id, env.targetId, "navigated-typed");
    during.inflight = own.tabActionGrace(env.ref.id, id).inflight;
    return id;
  };
  const t2 = (await env.sdk.createTab("https://example.test/slow-create")).targetId;
  assert.equal(during.inflight, 1);
  assert.equal(during.activated, true, "the new tab's activation while createTab runs is the agent's");
  assert.equal(during.created, true);
  assert.equal(during.removedOther, false, "a tab the person closes meanwhile is still theirs");
  assert.equal(during.typedOther, false, "a typed navigation meanwhile is still theirs");
  assert.equal(own.tabActionGrace(env.ref.id, t2).inflight, 0);
  assert.ok(own.tabActionGrace(env.ref.id, t2).space > 1000, "grace re-armed when createTab finished");
  env.bridge.createTab = real;
  await tick(1600);
  assert.equal(own.isAgentTabAction(env.ref.id, t2, "activated"), false, "its first activation was already used: a later switch to it is the person's");
  assert.equal(own.isAgentTabAction(env.ref.id, env.targetId, "activated"), false, "a later switch to another tab is the person's");
  await env.host.dispose();
});

test("handOffText: one to three plain lines, no control or bidi characters, at most HANDOFF_MESSAGE_MAX", async () => {
  const { handOffText, HANDOFF_MESSAGE_MAX } = await import("../dist/sdk-host/host.js");
  assert.equal(handOffText(undefined), "");
  assert.equal(handOffText("  Sign   in\u0007 please ‮"), "Sign in please");
  assert.equal(handOffText("a\n\n\nb\nc\nd"), "a\nb\nc");
  assert.equal(handOffText("<b>x</b>"), "<b>x</b>", "markup stays text; the layer sets textContent");
  const long = handOffText("x".repeat(1000));
  assert.equal(long.length, HANDOFF_MESSAGE_MAX);
  assert.ok(long.endsWith("…"));
});

test("handOffTaskSpace(message) keeps the message on the space until the agent has control again", async () => {
  const env = await setup();
  await env.sdk.handOffTaskSpace("Enter the code from your phone");
  assert.equal(env.space().handOff.message, "Enter the code from your phone");
  assert.equal(env.host.store.get(env.ref.id).handOff.message, "Enter the code from your phone", "public Space carries it (the layer reads it there)");
  await env.sdk.takeOverTaskSpace();
  assert.equal(env.space().handOff, undefined);
  await env.host.dispose();
});
