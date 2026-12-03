/**
 * Stall watcher: observe + on.
 * FakeChrome holds a reply ("hold") to make a command hang. Limits are shortened for the test.
 * Run: npm test -w @wwt/daemon -- --test-name-pattern="stall"
 */
import test from "node:test";
import assert from "node:assert/strict";

import { classifyStall, stallModeFromEnv } from "../dist/sdk-host/index.js";
import { cdp, connect, makeHost, sentSince, tick } from "./sdk-host-helpers.mjs";

const LIMITS = { input: 80, immediate: 80, navigation: 160, permission: 60 };

async function setup({ mode = "observe", permission = undefined } = {}) {
  const records = [];
  const controls = [];
  const env = await makeHost({ host: { stallMode: mode, onStall: (r) => records.push(r), stallTuning: { limits: LIMITS, intervalMs: 10, cooldownMs: 400 } } });
  env.host.store.events.on("control", (e) => controls.push(e));
  const hold = new Set();
  // Runtime.evaluate: hold what the test asks for, answer permissions.query with `permission`.
  env.chrome.handle("Runtime.evaluate", (params) => {
    const expr = String(params.expression ?? "");
    if (expr.includes("permissions.query")) return { result: { type: "string", value: permission } };
    if ([...hold].some((h) => expr.includes(h))) return "hold";
    if (params.contextId !== undefined && expr.includes("screen.availWidth")) return undefined;
    return { result: { type: "undefined" } };
  });
  for (const m of ["Input.dispatchMouseEvent", "Page.navigate", "DOM.describeNode"]) {
    env.chrome.handle(m, (params) => (hold.has(m) ? "hold" : m === "Page.navigate" ? { frameId: "f", loaderId: "l" } : m === "DOM.describeNode" ? { node: { backendNodeId: 1 } } : {}));
  }
  const sdk = connect(env.host, "stall");
  const ref = await sdk.createTaskSpace("stall");
  sdk.useTaskSpace(ref.id);
  const c = cdp(sdk);
  const targetId = (await sdk.listTabs()).tabs[0].targetId;
  const sid = (await c.send("Target.attachToTarget", { targetId, flatten: true })).result.sessionId;
  const send = (method, params = {}) => void c.send(method, params, sid).catch(() => {});
  return { ...env, records, controls, hold, sdk, c, sid, ref, targetId, send };
}

test("stall: classification follows the design table", () => {
  assert.equal(classifyStall("Input.dispatchMouseEvent", { type: "mousePressed" }).kind, "input");
  assert.equal(classifyStall("Page.navigate", { url: "x" }).kind, "navigation");
  assert.equal(classifyStall("DOM.getBoxModel", {}).kind, "immediate");
  assert.equal(classifyStall("Runtime.evaluate", { expression: "1" }).kind, "immediate");
  assert.equal(classifyStall("Runtime.evaluate", { expression: "fetch('/x')", awaitPromise: true }), undefined, "ordinary async evaluation is not watched");
  assert.deepEqual(classifyStall("Runtime.evaluate", { expression: "Notification.requestPermission()", awaitPromise: true }), { kind: "permission", reason: "notifications", permission: "notifications" });
  assert.equal(classifyStall("Runtime.callFunctionOn", { functionDeclaration: "function(){return new Promise(r=>navigator.geolocation.getCurrentPosition(r))}", awaitPromise: true }).reason, "location");
  assert.equal(classifyStall("Target.attachToTarget", {}), undefined);
  assert.equal(stallModeFromEnv(undefined), "on", "on by default");
  assert.equal(stallModeFromEnv("off"), "off");
  assert.equal(stallModeFromEnv("on"), "on");
  assert.equal(stallModeFromEnv("1"), "on", "1 aliases on");
  assert.equal(stallModeFromEnv("observe"), "observe");
});

test("stall: S12 observe — unanswered input recorded once; ownership unchanged", async () => {
  const env = await setup({ mode: "observe" });
  env.hold.add("Input.dispatchMouseEvent");
  env.send("Input.dispatchMouseEvent", { type: "mousePressed", x: 1, y: 1, button: "left", clickCount: 1 });
  await tick(200);
  assert.equal(env.records.length, 1);
  assert.equal(env.records[0].action, "would_handoff");
  assert.deepEqual({ ...env.records[0], ms: undefined }, { spaceId: env.ref.id, targetId: env.targetId, kind: "input", method: "Input.dispatchMouseEvent", ms: undefined, reason: "manual_takeover", action: "would_handoff" });
  assert.ok(env.records[0].ms >= LIMITS.input);
  assert.equal(env.host.store.get(env.ref.id).ownership, "agent", "observe never hands off");
  assert.ok(env.logs.some((l) => /stall \(observe\): Space \d+ would be handed to the user/.test(l)));
  await env.host.dispose();
});

test("stall: S1 on — Input hang → T6 system/manual_takeover, release after control event", async () => {
  const env = await setup({ mode: "on" });
  await env.c.send("Input.dispatchMouseEvent", { type: "mousePressed", x: 10, y: 20, button: "left", clickCount: 1 }, env.sid);
  env.hold.add("Input.dispatchMouseEvent");
  env.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 30, y: 40, button: "left", buttons: 1 });
  await tick(20); // held command has reached Chrome.log
  const from = env.chrome.log.length;
  let logAtEvent = -1;
  env.host.store.events.on("control", () => (logAtEvent = env.chrome.log.length));
  await tick(200);
  assert.equal(env.records.length, 1);
  assert.equal(env.records[0].action, "handoff");
  assert.equal(env.records[0].reason, "manual_takeover");
  assert.equal(env.host.store.get(env.ref.id).ownership, "agentDelegatedToUser");
  const e = env.controls.find((c) => c.to === "agentDelegatedToUser" && c.source === "system");
  assert.ok(e, "T6 control event");
  assert.equal(e.reason, "manual_takeover");
  assert.equal(e.stall?.kind, "input");
  assert.equal(e.stall?.method, "Input.dispatchMouseEvent");
  assert.equal(logAtEvent, from, "control event before release commands");
  await tick(30);
  const released = sentSince(env.chrome, from).filter((m) => m.method === "Input.dispatchMouseEvent" && m.params?.type === "mouseReleased");
  assert.ok(released.length >= 1, "unmatched mouseReleased");
  await env.host.dispose();
});

test("stall: S2/S3 on — navigate under limit stays; past limit hands off with navigation stall", async () => {
  const env = await setup({ mode: "on" });
  env.send("Page.navigate", { url: "https://a.test/" });
  await tick(220);
  assert.equal(env.records.length, 0, "answered navigation");
  assert.equal(env.host.store.get(env.ref.id).ownership, "agent");
  env.hold.add("Page.navigate");
  env.send("Page.navigate", { url: "https://b.test/" });
  await tick(100);
  assert.equal(env.records.length, 0, "not yet past 160 ms");
  await tick(150);
  assert.equal(env.records.length, 1);
  assert.equal(env.records[0].kind, "navigation");
  assert.equal(env.records[0].action, "handoff");
  const e = env.controls.find((c) => c.source === "system");
  assert.equal(e?.stall?.kind, "navigation");
  assert.equal(env.host.store.get(env.ref.id).ownership, "agentDelegatedToUser");
  await env.host.dispose();
});

test("stall: S4/S5/S6 on — permission prompt hands off; granted/plain async do not", async () => {
  const prompt = await setup({ mode: "on", permission: "prompt" });
  prompt.hold.add("requestPermission");
  prompt.send("Runtime.evaluate", { expression: "(async () => Notification.requestPermission())()", awaitPromise: true, returnByValue: true });
  await tick(200);
  assert.equal(prompt.records.length, 1);
  assert.equal(prompt.records[0].kind, "permission");
  assert.equal(prompt.records[0].reason, "notifications");
  assert.equal(prompt.host.store.get(prompt.ref.id).ownership, "agentDelegatedToUser");
  assert.equal(prompt.host.store.get(prompt.ref.id).reason, "notifications");
  const blocked = await prompt.c.try("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 }, prompt.sid);
  assert.equal(blocked.sendError?.code, "BTWIN_TASK_SPACE_USER_IN_CONTROL");
  assert.equal(blocked.sendError?.message, "notifications");
  assert.deepEqual(await prompt.sdk.setAgentTaskState("Waiting for the user"), { error: "notifications", error_code: "BTWIN_TASK_SPACE_USER_IN_CONTROL" });
  await prompt.host.dispose();

  const granted = await setup({ mode: "on", permission: "granted" });
  granted.hold.add("requestPermission");
  granted.send("Runtime.evaluate", { expression: "Notification.requestPermission()", awaitPromise: true });
  await tick(200);
  assert.equal(granted.records.length, 0, "already decided: not a prompt");
  assert.equal(granted.host.store.get(granted.ref.id).ownership, "agent");
  await granted.host.dispose();

  const plain = await setup({ mode: "on" });
  plain.hold.add("slowFetch");
  plain.send("Runtime.evaluate", { expression: "slowFetch()", awaitPromise: true });
  await tick(250);
  assert.equal(plain.records.length, 0, "ordinary async evaluation is never recorded");
  assert.equal(plain.host.store.get(plain.ref.id).ownership, "agent");
  await plain.host.dispose();
});

test("stall: S7 interceptor-answered and JS-dialog tabs are not watched", async () => {
  const env = await setup({ mode: "on" });
  await env.c.send("Target.activateTarget", { targetId: env.targetId });
  await env.c.send("btwinAutomation.ping", {}, env.sid);
  assert.equal(env.host.stall.size, 0, "interceptor-answered commands never reach the watcher");
  await env.c.send("Page.enable", {}, env.sid);
  env.chrome.emit({ method: "Page.javascriptDialogOpening", params: { url: "about:blank", message: "hi", type: "alert", hasBrowserHandler: false, defaultPrompt: "" }, sessionId: env.sid });
  await tick(10);
  env.hold.add("Input.dispatchMouseEvent");
  env.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 });
  await tick(200);
  assert.equal(env.records.length, 0, "the SDK handles JS dialogs");
  assert.equal(env.host.store.get(env.ref.id).ownership, "agent");
  await env.host.dispose();
});

test("stall: S8 on — after giveBack, cooldown suppresses a second T6", async () => {
  const env = await setup({ mode: "on" });
  env.hold.add("Input.dispatchMouseEvent");
  env.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 });
  await tick(200);
  assert.equal(env.records.filter((r) => r.action === "handoff").length, 1);
  assert.equal(env.host.store.get(env.ref.id).ownership, "agentDelegatedToUser");
  await env.host.ownership.giveBack(env.ref.id, "window-button");
  assert.equal(env.host.store.get(env.ref.id).ownership, "agent");
  env.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 2, y: 2 });
  await tick(200);
  assert.equal(env.records.filter((r) => r.action === "handoff").length, 1, "no second T6");
  const suppressed = env.records.filter((r) => r.action === "suppressed");
  assert.equal(suppressed.length, 1);
  assert.equal(suppressed[0].suppressed, "cooldown");
  assert.equal(env.host.store.get(env.ref.id).ownership, "agent");
  assert.ok(env.logs.some((l) => /stall \(suppressed:cooldown\)/.test(l)));
  await env.host.dispose();
});

test("stall: S9 on — late Chrome reply still reaches SDK; no auto reclaim", async () => {
  const env = await setup({ mode: "on" });
  env.hold.add("DOM.describeNode");
  const pending = env.c.send("DOM.describeNode", { backendNodeId: 99 }, env.sid);
  await tick(200);
  assert.equal(env.host.store.get(env.ref.id).ownership, "agentDelegatedToUser");
  const cmd = [...env.chrome.log].reverse().find((m) => m.method === "DOM.describeNode");
  assert.ok(cmd);
  env.chrome.reply({ id: cmd.id, result: { node: { backendNodeId: 99 } }, sessionId: cmd.sessionId });
  const reply = await Promise.race([pending, tick(500).then(() => null)]);
  assert.ok(reply?.result?.node, "late reply delivered to SDK");
  assert.equal(env.host.store.get(env.ref.id).ownership, "agentDelegatedToUser", "no automatic reclaim");
  await env.host.dispose();
});

test("stall: S10 on — window-button giveBack and takeOverTaskSpace restore agent", async () => {
  const env = await setup({ mode: "on" });
  env.hold.add("Input.dispatchMouseEvent");
  env.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 });
  await tick(200);
  await env.host.ownership.giveBack(env.ref.id, "window-button");
  assert.equal(env.host.store.get(env.ref.id).ownership, "agent");

  // past cooldown so a fresh T6 can run for the takeOverTaskSpace path
  await tick(450);
  env.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 3, y: 3 });
  await tick(200);
  assert.equal(env.host.store.get(env.ref.id).ownership, "agentDelegatedToUser");
  await env.sdk.takeOverTaskSpace();
  assert.equal(env.host.store.get(env.ref.id).ownership, "agent");
  await env.host.dispose();
});

test("stall: S11 on — non-agent Spaces are not watched", async () => {
  const env = await setup({ mode: "on" });
  env.hold.add("Input.dispatchMouseEvent");
  env.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 });
  await env.host.ownership.takeOver(env.ref.id, "app");
  await tick(200);
  assert.equal(env.records.filter((r) => r.action === "handoff").length, 0);
  assert.equal(env.host.store.get(env.ref.id).ownership, "agentDelegatedToUser");
  assert.ok(!env.controls.some((c) => c.source === "system"));
  await env.host.dispose();
});

test("stall: observe cooldown + normal traffic + off mode", async () => {
  const env = await setup({ mode: "observe" });
  env.hold.add("DOM.describeNode");
  env.send("DOM.describeNode", { backendNodeId: 1 });
  env.send("DOM.describeNode", { backendNodeId: 2 });
  await tick(200);
  assert.equal(env.records.filter((r) => r.action === "would_handoff").length, 1);
  // observe still records suppressed during cooldown (task-log path)
  assert.ok(env.records.some((r) => r.action === "suppressed"));
  await tick(350);
  env.send("DOM.describeNode", { backendNodeId: 3 });
  await tick(200);
  assert.equal(env.records.filter((r) => r.action === "would_handoff").length, 2);
  await env.host.dispose();

  const traffic = await setup({ mode: "observe" });
  for (let i = 0; i < 20; i++) {
    await traffic.c.send("Runtime.evaluate", { expression: String(i) }, traffic.sid);
    await traffic.c.send("DOM.describeNode", { backendNodeId: i + 1 }, traffic.sid);
    await traffic.c.send("Page.navigate", { url: `https://n.test/${i}` }, traffic.sid);
    await traffic.c.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: i, y: i }, traffic.sid);
  }
  await tick(250);
  assert.equal(traffic.records.length, 0);
  assert.equal(traffic.host.stall.size, 0);
  await traffic.host.dispose();

  const off = await setup({ mode: "off" });
  off.hold.add("Input.dispatchMouseEvent");
  off.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 });
  await tick(200);
  assert.equal(off.records.length, 0);
  assert.equal(off.host.stall.size, 0);
  await off.host.dispose();
});

test("stall: on — the hand-off ends the command still waiting in the Space at once with the user-control error", async () => {
  const env = await setup({ mode: "on", permission: "prompt" });
  env.hold.add("requestPermission");
  const before = env.c.sendErrors.length;
  env.send("Runtime.evaluate", { expression: "(async () => Notification.requestPermission())()", awaitPromise: true, returnByValue: true });
  await tick(40);
  assert.equal(env.c.sendErrors.length, before, "nothing ended before the limit");
  await tick(160);
  assert.equal(env.host.store.get(env.ref.id).ownership, "agentDelegatedToUser");
  const ended = env.c.sendErrors.slice(before);
  assert.equal(ended.length, 1, "one error for the client (the SDK rejects all its pending commands)");
  assert.deepEqual(ended[0], { message: "notifications", code: "BTWIN_TASK_SPACE_USER_IN_CONTROL" }, "same error as a new command under user control");
  assert.equal(env.host.stall.size, 0, "nothing left watched in the Space");
  await env.host.dispose();
});

test("stall: observe — nothing is ended (ownership unchanged)", async () => {
  const env = await setup({ mode: "observe", permission: "prompt" });
  env.hold.add("requestPermission");
  const before = env.c.sendErrors.length;
  env.send("Runtime.evaluate", { expression: "(async () => Notification.requestPermission())()", awaitPromise: true, returnByValue: true });
  await tick(200);
  assert.equal(env.records[0]?.action, "would_handoff");
  assert.equal(env.c.sendErrors.length, before);
  await env.host.dispose();
});
