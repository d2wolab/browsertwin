/**
 * hostapi: JSON-RPC surface, notification order, Screencaster,
 * InputRelay (coordinates, T1d), WindowControl, profiles — over the
 * SdkHost on FakeMux/FakeChrome. No real Chrome.
 * Run: npm test -w @wwt/daemon -- --test-name-pattern="hostapi"
 */
import test from "node:test";
import assert from "node:assert/strict";

import { HOSTAPI_ERROR, HOSTAPI_METHODS } from "@wwt/protocol";

import { HostApiService, imageToViewport, jpegSize, viewportToDocument, virtualKeyCode, isPassiveKey, hostApiCommands } from "../dist/hostapi/index.js";
import { MemoryConnection, fakeJpeg, setupHostApi, tick } from "./hostapi-helpers.mjs";

const FOCUS_CHANGING = ["Target.activateTarget", "Page.bringToFront", "Browser.setWindowBounds"];
const EMULATION = /^Emulation\./;

async function waitFor(pred, ms = 1000) {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > ms) throw new Error("timed out waiting");
    await tick(5);
  }
}

// ---------------------------------------------------------------- pure helpers

test("hostapi: jpegSize reads SOF dimensions", () => {
  assert.deepEqual(jpegSize(fakeJpeg(1280, 720)), { width: 1280, height: 720 });
  assert.equal(jpegSize(Buffer.from([1, 2, 3, 4])), undefined);
});

test("hostapi: image→viewport conversion at device scale 1, 1.25 and 2", () => {
  // CSS viewport 1000×600. The image is deviceWidth × DPR, unless maxWidth shrinks it.
  for (const dpr of [1, 1.25, 2]) {
    const g = { imageWidth: 1000 * dpr, imageHeight: 600 * dpr, deviceWidth: 1000, deviceHeight: 600, offsetTop: 0, scrollX: 0, scrollY: 0, pageScale: 1 };
    assert.deepEqual(imageToViewport(g, 100 * dpr, 50 * dpr), { x: 100, y: 50 }, `dpr ${dpr}`);
    assert.deepEqual(imageToViewport(g, 999 * dpr, 599 * dpr), { x: 999, y: 599 }, `dpr ${dpr} corner`);
  }
  // DPR 2 with maxWidth 1280 shrinking a 2000px image: 1280/2000 = 0.64.
  const shrunk = { imageWidth: 1280, imageHeight: 768, deviceWidth: 1000, deviceHeight: 600, offsetTop: 0, scrollX: 0, scrollY: 0, pageScale: 1 };
  assert.deepEqual(imageToViewport(shrunk, 640, 384), { x: 500, y: 300 });
  // Out of range clamps into the viewport.
  assert.deepEqual(imageToViewport(shrunk, -5, 5000), { x: 0, y: 599.99 });
});

test("hostapi: scroll offset does not change input coordinates, only the document position", () => {
  const g = { imageWidth: 1280, imageHeight: 800, deviceWidth: 1280, deviceHeight: 800, offsetTop: 0, scrollX: 30, scrollY: 2400, pageScale: 1 };
  const p = imageToViewport(g, 200, 100);
  assert.deepEqual(p, { x: 200, y: 100 }, "Input.dispatchMouseEvent is viewport-relative");
  assert.deepEqual(viewportToDocument(g, p), { x: 230, y: 2500 });
  assert.deepEqual(viewportToDocument({ ...g, pageScale: 2 }, p), { x: 130, y: 2450 });
});

test("hostapi: key codes and passive keys", () => {
  assert.equal(virtualKeyCode("Enter", "Enter"), 13);
  assert.equal(virtualKeyCode("KeyA", "a"), 65);
  assert.equal(virtualKeyCode("Digit7", "7"), 55);
  assert.equal(virtualKeyCode("F5", "F5"), 116);
  assert.equal(virtualKeyCode("", "Backspace"), 8);
  assert.equal(isPassiveKey("Shift", 8), true);
  assert.equal(isPassiveKey("c", 2), true, "Ctrl+C");
  assert.equal(isPassiveKey("c", 4), true, "⌘C");
  assert.equal(isPassiveKey("v", 2), false, "paste is a take-over");
  assert.equal(isPassiveKey("a", 0), false);
});

// ---------------------------------------------------------------- JSON-RPC

test("hostapi: JSON-RPC envelope errors and method table", async () => {
  const { conn, service } = await setupHostApi();
  conn.raw([1, 2]);
  conn.raw({ id: 7, method: "spaces.list" });
  await tick(5);
  assert.equal(conn.sent[0].error.code, HOSTAPI_ERROR.INVALID_REQUEST);
  assert.equal(conn.sent[0].id, null);
  assert.equal(conn.sent[1].error.code, HOSTAPI_ERROR.INVALID_REQUEST);
  assert.equal(conn.sent[1].id, 7);
  assert.equal((await conn.call("nope.method")).error.code, HOSTAPI_ERROR.METHOD_NOT_FOUND);
  assert.equal((await conn.call("toString")).error.code, HOSTAPI_ERROR.METHOD_NOT_FOUND);
  assert.equal((await conn.call("window.show", { spaceId: "x" })).error.code, HOSTAPI_ERROR.INVALID_PARAMS);
  assert.equal((await conn.call("window.show", { spaceId: 999 })).error.code, HOSTAPI_ERROR.SPACE_NOT_FOUND);
  assert.equal((await conn.call("screencast.ack", { streamId: "zz", seq: 1 })).error.code, HOSTAPI_ERROR.STREAM_NOT_FOUND);
  assert.equal((await conn.call("setup.start")).error.code, HOSTAPI_ERROR.NOT_AVAILABLE);
  assert.equal((await conn.call("profiles.list")).error.code, HOSTAPI_ERROR.NOT_AVAILABLE);
  const hello = await conn.ok("hostapi.hello");
  assert.equal(hello.version, "hostapi/1");
  assert.deepEqual(hello.methods, [...HOSTAPI_METHODS]);
  for (const m of HOSTAPI_METHODS) {
    const r = await conn.call(m, {});
    assert.notEqual(r.error?.code, HOSTAPI_ERROR.METHOD_NOT_FOUND, `${m} is served`);
  }
  await service.dispose();
});

test("hostapi: spaces.list reports tabs, ownership, resumePending and real active tab", async () => {
  const { conn, space, service } = await setupHostApi();
  const r = await conn.ok("spaces.list");
  assert.equal(r.version, "hostapi/1");
  const s = r.spaces.find((x) => x.id === space.id);
  assert.equal(s.name, "work");
  assert.equal(s.createdBy, "agent");
  assert.equal(s.ownership, "agent");
  assert.equal(s.resumePending, false);
  assert.equal(s.profileId, "default");
  assert.equal(s.tabs.length, 1);
  assert.equal(s.realActiveTargetId, s.tabs[0].targetId);
  assert.equal(typeof s.tabs[0].url, "string");
  await service.dispose();
});

// ---------------------------------------------------------------- notifications

test("hostapi: notification order on app take-over and give-back (waiters == 0 → resumePending, control.ack clears)", async () => {
  const { conn, space, service } = await setupHostApi();
  await conn.ok("spaces.subscribe", {});
  const take = await conn.ok("ownership.takeOver", { spaceId: space.id });
  assert.equal(take.ownership, "agentDelegatedToUser");
  await tick(5);
  let names = conn.notifications().map((n) => n.method);
  assert.deepEqual(names.slice(0, 2), ["control.changed", "space.changed"]);
  const changed = conn.notifications("control.changed")[0].params;
  assert.equal(changed.spaceId, space.id);
  assert.equal(changed.ownership, "agentDelegatedToUser");
  assert.equal(changed.reason, "manual_takeover");
  assert.equal(changed.source, "app");
  assert.equal(typeof changed.at, "number");

  conn.sent.length = 0;
  const back = await conn.ok("ownership.giveBack", { spaceId: space.id });
  assert.deepEqual(back, { ownership: "agent", waiters: 0 });
  await tick(5);
  names = conn.notifications().map((n) => n.method);
  assert.deepEqual(names, ["control.changed", "control.returned", "space.changed", "space.changed"]);
  const ret = conn.notifications("control.returned")[0].params;
  assert.equal(ret.by, "user");
  assert.equal(ret.waiters, 0);
  assert.equal(ret.changes.activeChanged, false);
  const last = conn.notifications("space.changed").at(-1).params;
  assert.equal(last.space.resumePending, true, "resume signal kept for an app that missed it");
  assert.equal((await conn.ok("spaces.list")).spaces.find((s) => s.id === space.id).resumePending, true);

  conn.sent.length = 0;
  await conn.ok("control.ack", { spaceId: space.id });
  await tick(5);
  assert.equal(conn.notifications("space.changed").at(-1).params.space.resumePending, false);
  assert.equal((await conn.ok("spaces.list")).spaces.find((s) => s.id === space.id).resumePending, false);

  // "다 했어요" on a Space already in agent control: only control.returned again.
  conn.sent.length = 0;
  await conn.ok("ownership.giveBack", { spaceId: space.id });
  await tick(5);
  assert.deepEqual(conn.notifications().map((n) => n.method).filter((m) => m.startsWith("control.")), ["control.returned"]);
  await service.dispose();
});

test("hostapi: a waiting script makes waiters > 0 and no resumePending", async () => {
  const { conn, space, sdk, service } = await setupHostApi();
  await conn.ok("spaces.subscribe", {});
  await sdk.handOffTaskSpace();
  await tick(5);
  const handoff = conn.notifications("control.changed").at(-1).params;
  assert.equal(handoff.source, "agent");
  assert.equal(handoff.ownership, "agentDelegatedToUser");
  // SDK waitForControl probe
  await sdk.snapshot({ maxResultLength: 1 }).catch(() => {});
  const back = await conn.ok("ownership.giveBack", { spaceId: space.id });
  assert.equal(back.waiters, 1);
  await tick(5);
  assert.equal(conn.notifications("control.returned").at(-1).params.waiters, 1);
  assert.equal((await conn.ok("spaces.list")).spaces.find((s) => s.id === space.id).resumePending, false);
  await service.dispose();
});

test("hostapi: subscription filter by spaceIds and no notifications before subscribe", async () => {
  const { conn, space, service, env, host } = await setupHostApi();
  await conn.ok("ownership.takeOver", { spaceId: space.id });
  await tick(5);
  assert.equal(conn.notifications().length, 0, "nothing before spaces.subscribe");
  await conn.ok("ownership.giveBack", { spaceId: space.id });
  await conn.ok("spaces.subscribe", { spaceIds: [space.id + 100] });
  await conn.ok("ownership.takeOver", { spaceId: space.id });
  await tick(5);
  assert.equal(conn.notifications().length, 0, "other Space filtered out");
  assert.equal(service.hasSubscriber(), true);
  conn.close();
  assert.equal(service.hasSubscriber(), false);
  await service.dispose();
});

test("hostapi: dialog.opened and download.started from observed CDP events", async () => {
  const { conn, space, chrome, mux, service } = await setupHostApi();
  await conn.ok("spaces.subscribe", {});
  const targetId = space.tabs?.[0]?.targetId ?? (await conn.ok("spaces.list")).spaces[0].tabs[0].targetId;
  const s = await mux.internalSession(targetId);
  chrome.emit({ method: "Page.javascriptDialogOpening", sessionId: s.sessionId, params: { url: "x", message: "Leave?", type: "confirm", hasBrowserHandler: true } });
  chrome.emit({ method: "Page.javascriptDialogOpening", sessionId: s.sessionId, params: { url: "x", message: "Leave?", type: "confirm", hasBrowserHandler: true } });
  chrome.emit({ method: "Browser.downloadWillBegin", params: { frameId: targetId, guid: "g1", url: "https://example.test/a.pdf", suggestedFilename: "a.pdf" } });
  await tick(10);
  const d = conn.notifications("dialog.opened");
  assert.equal(d.length, 1, "same open dialog reported once");
  assert.deepEqual(d[0].params, { spaceId: space.id, targetId, type: "confirm", message: "Leave?" });
  const dl = conn.notifications("download.started");
  assert.deepEqual(dl[0].params, { spaceId: space.id, targetId, url: "https://example.test/a.pdf", suggestedFilename: "a.pdf", guid: "g1" });
  await service.dispose();
});

// ---------------------------------------------------------------- screencast

async function startStream(env, extra = {}) {
  const r = await env.conn.ok("screencast.start", { spaceId: env.space.id, maxWidth: 1280, maxHeight: 800, format: "jpeg", quality: 60, fps: 15, ...extra });
  await waitFor(() => [...env.chrome.casts.values()].some((c) => c.targetId === r.targetId && !c.stopped));
  return r;
}

test("hostapi: screencast streams the real active tab with flow control and no emulation", async () => {
  const env = await setupHostApi();
  const { conn, chrome, service } = env;
  const before = chrome.log.length;
  const { streamId, targetId } = await startStream(env);
  const cast = [...chrome.casts.values()].find((c) => c.targetId === targetId);
  assert.equal(cast.params.format, "jpeg");
  assert.equal(cast.params.maxWidth, 1280);
  assert.equal(cast.params.everyNthFrame, 4, "60/15");

  const [{ ackId }] = chrome.pushFrame(targetId, { deviceWidth: 1280, deviceHeight: 800, scrollY: 50 });
  await waitFor(() => conn.frames.length === 1);
  const f = conn.frames[0];
  assert.equal(f.header.streamId, streamId);
  assert.equal(f.header.seq, 1);
  assert.equal(f.header.deviceWidth, 1280);
  assert.equal(f.header.scrollY, 50);
  assert.deepEqual(jpegSize(f.jpeg), { width: 1280, height: 800 });
  assert.deepEqual(cast.acks, [], "Chrome is not acked before the app acks");
  await conn.ok("screencast.ack", { streamId, seq: 1 });
  await waitFor(() => cast.acks.length === 1);
  assert.deepEqual(cast.acks, [ackId]);

  // fps limit: a second frame right away is dropped and acked at once.
  chrome.pushFrame(targetId);
  await waitFor(() => cast.acks.length === 2);
  assert.equal(conn.frames.length, 1);

  const sent = chrome.log.slice(before).map((c) => c.method);
  assert.equal(sent.filter((m) => EMULATION.test(m)).length, 0, "no emulation for watching");
  assert.equal(sent.filter((m) => FOCUS_CHANGING.includes(m)).length, 0, "no focus change for watching");
  assert.ok(!sent.includes("Runtime.enable"));

  await conn.ok("screencast.stop", { streamId });
  assert.equal(cast.stopped, true);
  assert.equal((await conn.call("screencast.ack", { streamId, seq: 2 })).error.code, HOSTAPI_ERROR.STREAM_NOT_FOUND);
  await service.dispose();
});

test("hostapi: stream follows the real active tab; background tab shows its last frame", async () => {
  const env = await setupHostApi();
  const { conn, chrome, sdk, service, host } = env;
  await conn.ok("spaces.subscribe", {});
  const { streamId, targetId: first } = await startStream(env, { fps: 60 });
  chrome.pushFrame(first, { imageWidth: 640, imageHeight: 400 });
  await waitFor(() => conn.frames.length === 1);
  await conn.ok("screencast.ack", { streamId, seq: 1 });

  // Agent opens a new tab in front → stream moves.
  const tab = await sdk.createTab("https://example.test/b");
  const second = tab.targetId ?? tab.id ?? tab;
  await waitFor(() => conn.notifications("screencast.changed").length >= 1);
  const moved = conn.notifications("screencast.changed")[0].params;
  assert.equal(moved.streamId, streamId);
  assert.notEqual(moved.targetId, first);
  await waitFor(() => [...chrome.casts.values()].some((c) => c.targetId === moved.targetId && !c.stopped));
  assert.ok([...chrome.casts.values()].filter((c) => c.targetId === first).every((c) => c.stopped), "old tab no longer cast");
  // The fps limit (60 → ~15 ms) drops a frame that follows the last one too
  // soon; on a fast machine the steps above can take less than that.
  await tick(25);
  chrome.pushFrame(moved.targetId, { imageWidth: 1280, imageHeight: 800 });
  await waitFor(() => conn.frames.length === 2);
  await conn.ok("screencast.ack", { streamId, seq: 2 });

  // User switches back to the first tab inside the window → the cached frame comes first.
  const record = host.store.get(env.space.id);
  await env.bridge.activateTab(first);
  host.store.setRealActive?.(record, first);
  if (host.store.get(env.space.id).realActiveTargetId !== first) {
    env.bridge.fire({ kind: "activated", targetId: first, windowId: record.windowId, at: Date.now() });
  }
  await waitFor(() => conn.notifications("screencast.changed").length >= 2);
  await waitFor(() => conn.frames.length === 3);
  const cached = conn.frames[2];
  assert.equal(cached.header.seq, 3);
  assert.deepEqual(jpegSize(cached.jpeg), { width: 640, height: 400 }, "last frame of the background tab");
  await waitFor(() => [...chrome.casts.values()].some((c) => c.targetId === first && !c.stopped));
  await tick(20);
  assert.equal([...chrome.casts.values()].filter((c) => !c.stopped).length, 1, "one live cast per stream, no leak");
  void second;
  await service.dispose();
});

test("hostapi: Space close ends its streams; connection close stops them", async () => {
  const env = await setupHostApi();
  const { conn, chrome, sdk, service } = env;
  const { streamId, targetId } = await startStream(env);
  await sdk.closeTaskSpace();
  await waitFor(() => conn.notifications("screencast.changed").some((n) => n.params.ended));
  const end = conn.notifications("screencast.changed").find((n) => n.params.ended).params;
  assert.deepEqual(end, { streamId, ended: true, reason: "space-closed" });

  const env2 = await setupHostApi();
  const r = await startStream(env2);
  env2.conn.close();
  await waitFor(() => [...env2.chrome.casts.values()].every((c) => c.stopped));
  assert.equal(env2.service.screencaster.counts().live, 0);
  void r;
  void targetId;
  void chrome;
  await service.dispose();
  await env2.service.dispose();
});

test("hostapi: more than maxConcurrent streams fall back to 2 s screenshot polling and get promoted", async () => {
  const env = await setupHostApi({ screencast: { maxConcurrent: 1, pollIntervalMs: 40 } });
  const { conn, chrome, service } = env;
  const a = await startStream(env);
  const b = await conn.ok("screencast.start", { spaceId: env.space.id, maxWidth: 640, maxHeight: 400, format: "jpeg", quality: 50, fps: 10 });
  assert.deepEqual(service.screencaster.counts(), { live: 1, poll: 1 });
  await waitFor(() => conn.frames.some((f) => f.header.streamId === b.streamId));
  const pf = conn.frames.find((f) => f.header.streamId === b.streamId);
  assert.equal(pf.header.deviceWidth, 800);
  assert.equal(pf.header.scrollY, 120);
  const shots = chrome.log.filter((c) => c.method === "Page.captureScreenshot");
  assert.ok(shots.length >= 1);
  assert.ok(shots.every((c) => c.params.clip === undefined), "no clip (clip may emulate metrics)");
  await conn.ok("screencast.stop", { streamId: a.streamId });
  await waitFor(() => service.screencaster.counts().live === 1);
  assert.deepEqual(service.screencaster.counts(), { live: 1, poll: 0 });
  await service.dispose();
});

test("hostapi: minimized window is reported (no frames expected)", async () => {
  const env = await setupHostApi();
  const { conn, chrome, service, host } = env;
  await conn.ok("spaces.subscribe", {});
  await startStream(env);
  chrome.minimized.add(host.store.get(env.space.id).windowId);
  await service.screencaster.checkWindows();
  await tick(5);
  assert.equal(conn.notifications("space.changed").at(-1).params.space.minimized, true);
  await service.dispose();
});

// ---------------------------------------------------------------- input

test("hostapi: first viewer press takes control (viewer-input) before the input reaches the page", async () => {
  const env = await setupHostApi();
  const { conn, chrome, service, viewerInputs } = env;
  await conn.ok("spaces.subscribe", {});
  const { streamId, targetId } = await startStream(env);
  // DPR 1.25: CSS 1024×640 → image 1280×800.
  chrome.pushFrame(targetId, { imageWidth: 1280, imageHeight: 800, deviceWidth: 1024, deviceHeight: 640 });
  await waitFor(() => conn.frames.length === 1);

  // Hover while the agent is in control: dropped, no take-over.
  const before = chrome.log.length;
  await conn.ok("input.mouse", { streamId, type: "mouseMoved", x: 10, y: 10, button: "none", clickCount: 0, modifiers: 0 });
  assert.equal(chrome.log.slice(before).filter((c) => c.method.startsWith("Input.")).length, 0);
  assert.equal(conn.notifications("control.changed").length, 0);

  // Wheel: relayed, not a take-over.
  await conn.ok("input.wheel", { streamId, x: 640, y: 400, deltaX: 0, deltaY: 120, modifiers: 0 });
  assert.equal(conn.notifications("control.changed").length, 0);
  const wheel = chrome.log.find((c) => c.method === "Input.dispatchMouseEvent" && c.params.type === "mouseWheel");
  assert.deepEqual([wheel.params.x, wheel.params.y, wheel.params.deltaY], [512, 320, 120]);

  // Press: take-over first, then the event, at CSS coordinates.
  const mark = chrome.log.length;
  conn.order.length = 0;
  await conn.ok("input.mouse", { streamId, type: "mousePressed", x: 640, y: 400, button: "left", clickCount: 1, modifiers: 0 });
  const takeover = conn.notifications("control.changed")[0].params;
  assert.equal(takeover.source, "viewer-input");
  assert.equal(takeover.ownership, "agentDelegatedToUser");
  assert.equal(takeover.userScrolled, true, "earlier wheel is reported on the next control event");
  const press = chrome.log.slice(mark).find((c) => c.method === "Input.dispatchMouseEvent");
  assert.deepEqual([press.params.type, press.params.x, press.params.y, press.params.button, press.params.buttons], ["mousePressed", 512, 320, "left", 1]);
  assert.ok(conn.order.indexOf("n:control.changed") < conn.order.findLastIndex((o) => o.startsWith("r:")), "notification before the reply");
  assert.equal(env.host.store.get(env.space.id).ownership, "agentDelegatedToUser");

  await conn.ok("input.mouse", { streamId, type: "mouseReleased", x: 640, y: 400, button: "left", clickCount: 1, modifiers: 0 });
  const rel = chrome.log.filter((c) => c.method === "Input.dispatchMouseEvent").at(-1);
  assert.equal(rel.params.buttons, 0);

  // Hover now goes through (user has control).
  await conn.ok("input.mouse", { streamId, type: "mouseMoved", x: 0, y: 0, button: "none", clickCount: 0, modifiers: 0 });
  assert.equal(chrome.log.filter((c) => c.method === "Input.dispatchMouseEvent").at(-1).params.type, "mouseMoved");

  assert.equal(conn.notifications("control.changed").length, 1, "one take-over only");
  assert.ok(viewerInputs.length >= 3);
  assert.ok(viewerInputs.every((v) => v.record.targetId === targetId && v.spaceId === env.space.id));
  await service.dispose();
});

test("hostapi: keys and committed text (no IME composition relay)", async () => {
  const env = await setupHostApi();
  const { conn, chrome, service } = env;
  await conn.ok("spaces.subscribe", {});
  const { streamId, targetId } = await startStream(env);
  chrome.pushFrame(targetId);
  await waitFor(() => conn.frames.length === 1);

  // Modifier alone / copy while agent in control: dropped, no take-over.
  await conn.ok("input.key", { streamId, type: "keyDown", key: "Control", code: "ControlLeft", modifiers: 2 });
  await conn.ok("input.key", { streamId, type: "keyDown", key: "c", code: "KeyC", modifiers: 2 });
  assert.equal(conn.notifications("control.changed").length, 0);
  assert.equal(chrome.log.filter((c) => c.method === "Input.dispatchKeyEvent").length, 0);

  await conn.ok("input.text", { streamId, text: "한글 입력" });
  assert.equal(conn.notifications("control.changed")[0].params.source, "viewer-input");
  const ins = chrome.log.find((c) => c.method === "Input.insertText");
  assert.equal(ins.params.text, "한글 입력");
  assert.equal(chrome.log.filter((c) => c.method.startsWith("Input.ime")).length, 0);

  await conn.ok("input.key", { streamId, type: "keyDown", key: "Enter", code: "Enter", modifiers: 0 });
  await conn.ok("input.key", { streamId, type: "keyUp", key: "Enter", code: "Enter", modifiers: 0 });
  const keys = chrome.log.filter((c) => c.method === "Input.dispatchKeyEvent");
  assert.equal(keys[0].params.windowsVirtualKeyCode, 13);
  assert.equal(keys[0].params.text, "\r");
  assert.equal(keys[1].params.type, "keyUp");
  assert.equal(keys[1].params.text, undefined);
  assert.equal((await conn.call("input.key", { streamId, type: "press", key: "a" })).error.code, HOSTAPI_ERROR.INVALID_PARAMS);
  await service.dispose();
});

test("hostapi: input before the first frame is refused (no geometry)", async () => {
  const env = await setupHostApi();
  const { streamId } = await startStream(env);
  const r = await env.conn.call("input.mouse", { streamId, type: "mousePressed", x: 1, y: 1, button: "left", clickCount: 1, modifiers: 0 });
  assert.equal(r.error.code, HOSTAPI_ERROR.NOT_AVAILABLE);
  assert.equal(env.host.store.get(env.space.id).ownership, "agent", "no take-over either");
  await env.service.dispose();
});

// ---------------------------------------------------------------- windows

test("hostapi: window.show is the only command that sends Target.activateTarget", async () => {
  const env = await setupHostApi();
  const { conn, chrome, service, host } = env;
  const fg = [];
  const svc = new HostApiService({
    registry: host.store,
    control: host.ownership,
    browser: () => ({ mux: env.mux, bridge: env.bridge, pid: 4242 }),
    foreground: async (b) => void fg.push(b),
    screencast: { windowPollMs: 0 },
  });
  const c2 = new MemoryConnection();
  svc.handleConnection(c2);
  await c2.ok("spaces.subscribe", {});
  const mark = chrome.log.length;
  const { streamId, targetId } = await (async () => {
    const r = await c2.ok("screencast.start", { spaceId: env.space.id, maxWidth: 640, maxHeight: 400, format: "jpeg", quality: 50, fps: 10 });
    await waitFor(() => [...chrome.casts.values()].some((c) => c.targetId === r.targetId && !c.stopped));
    return r;
  })();
  chrome.pushFrame(targetId);
  await waitFor(() => c2.frames.length === 1);
  await c2.ok("spaces.list");
  await c2.ok("input.mouse", { streamId, type: "mousePressed", x: 5, y: 5, button: "left", clickCount: 1, modifiers: 0 });
  await c2.ok("input.mouse", { streamId, type: "mouseReleased", x: 5, y: 5, button: "left", clickCount: 1, modifiers: 0 });
  await c2.ok("ownership.giveBack", { spaceId: env.space.id });
  await c2.ok("ownership.takeOver", { spaceId: env.space.id });
  await c2.ok("control.ack", { spaceId: env.space.id });
  await c2.ok("screencast.stop", { streamId });
  let sent = chrome.log.slice(mark).map((c) => c.method);
  assert.deepEqual(sent.filter((m) => FOCUS_CHANGING.includes(m)), [], "no focus/window change before window.show");

  chrome.minimized.add(host.store.get(env.space.id).windowId);
  const mark2 = chrome.log.length;
  await c2.ok("window.show", { spaceId: env.space.id });
  sent = chrome.log.slice(mark2);
  assert.deepEqual(sent.filter((c) => FOCUS_CHANGING.includes(c.method)).map((c) => c.method), ["Browser.setWindowBounds", "Target.activateTarget"]);
  assert.deepEqual(sent.find((c) => c.method === "Browser.setWindowBounds").params.bounds, { windowState: "normal" });
  assert.equal(sent.find((c) => c.method === "Target.activateTarget").params.targetId, targetId);
  assert.deepEqual(fg, [{ profileId: "default", pid: 4242 }]);
  await svc.dispose();
  await service.dispose();
  void conn;
});

test("hostapi: tabs.activate switches without focus via the extension, taking control first", async () => {
  const env = await setupHostApi();
  const { conn, chrome, sdk, service, bridge } = env;
  await conn.ok("spaces.subscribe", {});
  const first = (await conn.ok("spaces.list")).spaces[0].tabs[0].targetId;
  await sdk.createTab("https://example.test/2");
  await tick(10);
  const mark = chrome.log.length;
  const calls = [];
  const orig = bridge.activateTab.bind(bridge);
  bridge.activateTab = async (t) => {
    calls.push({ t, ownership: env.host.store.get(env.space.id).ownership });
    return orig(t);
  };
  await conn.ok("tabs.activate", { spaceId: env.space.id, targetId: first });
  assert.deepEqual(calls, [{ t: first, ownership: "agentDelegatedToUser" }]);
  assert.equal(conn.notifications("control.changed").at(-1).params.source, "viewer-input");
  assert.deepEqual(chrome.log.slice(mark).filter((c) => FOCUS_CHANGING.includes(c.method)), []);
  assert.equal((await conn.call("tabs.activate", { spaceId: env.space.id, targetId: "NOPE" })).error.code, HOSTAPI_ERROR.TARGET_NOT_FOUND);
  await service.dispose();

  const noExt = await setupHostApi({ make: { bridge: false } });
  const r = await noExt.conn.call("tabs.activate", { spaceId: noExt.space.id, targetId: first });
  assert.ok([HOSTAPI_ERROR.NOT_AVAILABLE, HOSTAPI_ERROR.TARGET_NOT_FOUND].includes(r.error.code));
  await noExt.service.dispose();
});

test("hostapi: window.show CLI command handler", async () => {
  const env = await setupHostApi();
  const cmds = hostApiCommands(env.service);
  const out = [];
  const io = { stdout: (t) => out.push(["o", t]), stderr: (t) => out.push(["e", t]) };
  assert.equal(await cmds["window.show"]({ spaceId: env.space.id }, io), 0);
  assert.match(out[0][1], /window shown/);
  assert.equal(await cmds["window.show"]({ spaceId: 999 }, io), 1);
  assert.equal(await cmds["window.show"]({}, io), 2);
  await env.service.dispose();
});

// ---------------------------------------------------------------- profiles

test("hostapi: profiles.list / setRetention / remove call the ProfileStore", async () => {
  const removed = [];
  let retention = "keep";
  const store = {
    list: async () => [
      { id: "default", name: "Default", isDefault: true, userDataDir: "x", createdAt: 1 },
      { id: "spare", name: "Spare", isDefault: false, userDataDir: "y", createdAt: 2 },
    ],
    retention: async () => retention,
    setRetention: async (v) => void (retention = v),
    remove: async (id, opts) => (removed.push({ id, opts }), opts.backup ? { backupPath: `/b/${id}` } : {}),
    signinState: async (id) => (id === "default" ? { account: "someone@example.test", accountStorage: true } : { accountStorage: false }),
  };
  const closed = [];
  const env = await setupHostApi({
    service: { profiles: store, profileRunning: (id) => id === "spare" || id === "default", closeProfileBrowser: async (id) => void closed.push(id) },
  });
  const { conn } = env;
  const list = await conn.ok("profiles.list");
  assert.equal(list.retention, "keep");
  assert.deepEqual(list.profiles[0], { id: "default", name: "Default", isDefault: true, signinState: { account: "someone@example.test", accountStorage: true }, running: true });
  assert.equal(JSON.stringify(list).includes("userDataDir"), false, "no paths");
  assert.deepEqual(await conn.ok("profiles.setRetention", { mode: "deleteOnUninstall" }), { retention: "deleteOnUninstall" });
  assert.equal((await conn.call("profiles.setRetention", { mode: "delete" })).error.code, HOSTAPI_ERROR.INVALID_PARAMS);
  const busy = await conn.call("profiles.remove", { id: "default" });
  assert.equal(busy.error.code, HOSTAPI_ERROR.PROFILE_IN_USE, "agent Space open");
  assert.equal((await conn.call("profiles.remove", { id: "ghost" })).error.code, HOSTAPI_ERROR.PROFILE_NOT_FOUND);
  assert.deepEqual(await conn.ok("profiles.remove", { id: "spare", backup: true }), { removed: "spare", backupPath: "/b/spare" });
  assert.deepEqual(closed, ["spare"], "Chrome closed first");
  assert.deepEqual(removed, [{ id: "spare", opts: { backup: true } }]);
  await env.service.dispose();
});

test("hostapi: setup.start / setup.completed go through the injected setup service", async () => {
  let fire;
  const env = await setupHostApi({
    service: {
      setup: {
        start: async (p) => ({ spaceId: 77, echo: p }),
        onCompleted: (l) => ((fire = l), () => {}),
      },
    },
  });
  const r = await env.conn.ok("setup.start", { profileId: "default", sites: ["https://example.test"] });
  assert.equal(r.spaceId, 77);
  await env.conn.ok("spaces.subscribe", {});
  fire({ profileId: "default", account: "someone@example.test" });
  assert.deepEqual(env.conn.notifications("setup.completed")[0].params, { profileId: "default", account: "someone@example.test" });
  await env.service.dispose();
});

test("hostapi: profiles.* and setup.start delegate to the ProfilesService, keeping its error codes", async () => {
  const { ProfilesError } = await import("../dist/profiles/index.js");
  const calls = [];
  const svc = {
    list: async () => (calls.push(["list"]), { profiles: [{ id: "default", name: "Default", isDefault: true, signinState: { accountStorage: true } }], retention: "keep" }),
    setRetention: async (m) => (calls.push(["setRetention", m]), { retention: m }),
    remove: async (id, backup) => {
      calls.push(["remove", id, backup]);
      throw new ProfilesError(HOSTAPI_ERROR.PROFILE_IN_USE, "busy");
    },
    startSetup: async (p) => (calls.push(["startSetup", p]), { spaceId: 5, profileId: "default" }),
  };
  const env = await setupHostApi({ service: { profilesService: svc } });
  const { conn } = env;
  assert.equal((await conn.ok("profiles.list")).retention, "keep");
  assert.deepEqual(await conn.ok("profiles.setRetention", { mode: "deleteOnUninstall" }), { retention: "deleteOnUninstall" });
  assert.equal((await conn.call("profiles.remove", { id: "default", backup: true })).error.code, HOSTAPI_ERROR.PROFILE_IN_USE);
  assert.deepEqual(await conn.ok("setup.start", { sites: ["https://example.test"] }), { spaceId: 5 });
  assert.deepEqual(calls.map((c) => c[0]), ["list", "setRetention", "remove", "startSetup"]);
  assert.deepEqual(calls[2], ["remove", "default", true]);
  await conn.ok("spaces.subscribe", {});
  env.service.notifySetupCompleted({ profileId: "default" });
  assert.deepEqual(conn.notifications("setup.completed")[0].params, { profileId: "default" });
  await env.service.dispose();
});

test("hostapi: thumbnail streams (fps < 2) poll screenshots at their own rate instead of a live screencast", async () => {
  const env = await setupHostApi({ screencast: { pollBelowFps: 2 } });
  const { conn, chrome, service } = env;
  const t = await conn.ok("screencast.start", { spaceId: env.space.id, maxWidth: 320, maxHeight: 240, format: "jpeg", quality: 50, fps: 1 });
  assert.deepEqual(service.screencaster.counts(), { live: 0, poll: 1 });
  await waitFor(() => conn.frames.some((f) => f.header.streamId === t.streamId));
  assert.equal([...chrome.casts.values()].length, 0, "no Page.startScreencast for a thumbnail");
  const m = await startStream(env);
  assert.deepEqual(service.screencaster.counts(), { live: 1, poll: 1 });
  void m;
  await service.dispose();
});

test("hostapi: a live stream on a static page (no repaint) still gets a first frame by one screenshot", async () => {
  const env = await setupHostApi({ screencast: { firstFrameMs: 30 } });
  const { conn, chrome, service } = env;
  const { streamId } = await startStream(env);
  await waitFor(() => conn.frames.some((f) => f.header.streamId === streamId));
  assert.equal(chrome.log.filter((c) => c.method === "Page.captureScreenshot").length, 1);
  assert.ok(chrome.log.filter((c) => c.method === "Page.captureScreenshot").every((c) => c.params.clip === undefined));
  await service.dispose();

  // A page that repaints gets no extra screenshot.
  const env2 = await setupHostApi({ screencast: { firstFrameMs: 60 } });
  const r = await startStream(env2);
  env2.chrome.pushFrame(r.targetId);
  await tick(120);
  assert.equal(env2.chrome.log.filter((c) => c.method === "Page.captureScreenshot").length, 0);
  await env2.service.dispose();
});

// ---------------------------------------------------------------- menu bar cards

test("hostapi: spaces.rename gives a label the menu bar shows; the agent's name stays; cleared by empty or same name", async () => {
  const { conn, space, service, sdk } = await setupHostApi();
  await conn.ok("spaces.subscribe", {});
  assert.deepEqual(await conn.ok("spaces.rename", { spaceId: space.id, label: "  관리자 주문 확인 " }), { label: "관리자 주문 확인" });
  let s = (await conn.ok("spaces.list")).spaces.find((x) => x.id === space.id);
  assert.equal(s.label, "관리자 주문 확인");
  assert.equal(s.name, "work", "name is the agent's and unchanged");
  assert.ok(conn.notifications("space.changed").some((n) => n.params.space.label === "관리자 주문 확인"), "space.changed carries the label");
  const listed = await sdk.listTaskSpaces();
  assert.ok(JSON.stringify(listed).includes('"work"') && !JSON.stringify(listed).includes("관리자"), "scripts never see the label");
  assert.deepEqual(await conn.ok("spaces.rename", { spaceId: space.id, label: "work" }), {});
  s = (await conn.ok("spaces.list")).spaces.find((x) => x.id === space.id);
  assert.equal(s.label, undefined);
  assert.equal((await conn.call("spaces.rename", { spaceId: space.id })).error.code, HOSTAPI_ERROR.INVALID_PARAMS);
  assert.equal((await conn.call("spaces.rename", { spaceId: 999, label: "x" })).error.code, HOSTAPI_ERROR.SPACE_NOT_FOUND);
  await service.dispose();
});

test("hostapi: labelOf / onNamesChanged follow spaces.rename", async () => {
  const { conn, space, service } = await setupHostApi();
  const seen = [];
  const off = service.onNamesChanged((id) => seen.push(id));
  await conn.ok("spaces.rename", { spaceId: space.id, label: "쇼핑" });
  assert.equal(service.labelOf(space.id), "쇼핑");
  await conn.ok("spaces.rename", { spaceId: space.id, label: "" });
  assert.equal(service.labelOf(space.id), undefined);
  assert.deepEqual(seen, [space.id, space.id]);
  off();
  await conn.ok("spaces.rename", { spaceId: space.id, label: "x" });
  assert.equal(seen.length, 2, "unsubscribed");
  await service.dispose();
});

test("hostapi: caller of the run that opened a Space is reported (setClientCaller), others have none", async () => {
  const { conn, space, service, host } = await setupHostApi({ service: {} });
  const svc = new HostApiService({ registry: host.store, control: host.ownership, browser: () => undefined, callerOf: (id) => host.callerOf(id) });
  const sink = { cdpMessage() {}, cdpSendError() {}, event() {} };
  host.openClient("cc-1", sink);
  host.setClientCaller("cc-1", " Claude Code ");
  const made = await host.createTaskSpace("cc-1", "from claude");
  host.setClientCaller("cc-1", undefined);
  const later = await host.createTaskSpace("cc-1", "after run");
  const list = (await svc.call("spaces.list")).spaces;
  assert.equal(list.find((s) => s.id === made.id).caller, "Claude Code");
  assert.equal(list.find((s) => s.id === later.id).caller, undefined);
  assert.equal(list.find((s) => s.id === space.id).caller, undefined);
  await host.closeClient("cc-1");
  await svc.dispose();
  await service.dispose();
  void conn;
});

test("hostapi bar.poll: spaces with their window, pid and extension; waits for a change; task.stop and bar presses are the window's button", async () => {
  const env = await setupHostApi();
  try {
    const first = await env.conn.ok("bar.poll", {});
    const s = first.spaces.find((x) => x.id === env.space.id);
    assert.equal(s.ownership, "agent");
    assert.equal(s.pid, 4242);
    assert.ok(s.extension === "connected" || s.extension === "missing");
    assert.deepEqual(s.window && { left: s.window.left, width: s.window.width, state: s.window.state }, { left: 40, width: 1200, state: "normal" }, "the first poll reads the window");
    assert.equal(s.windows.length, 1, "one window holding the space's tabs (one bar per window)");
    assert.equal(s.windows[0].windowId, s.window.windowId);
    assert.deepEqual(s.windows[0].tabs.map((t) => t.agent), [true], "the agent's tab marked");
    // nothing changes: the poll waits (here 150 ms) and returns the same seq
    const t0 = Date.now();
    const idle = await env.conn.ok("bar.poll", { seq: first.seq, waitMs: 150 });
    assert.ok(Date.now() - t0 >= 120 && idle.seq === first.seq);
    // a change ends the wait at once
    const waiting = env.conn.ok("bar.poll", { seq: first.seq, waitMs: 5000 });
    const events = [];
    env.host.store.events.on("control", (e) => events.push(e));
    const stopped = await env.conn.ok("task.stop", { spaceId: env.space.id });
    assert.equal(stopped.ownership, "agentDelegatedToUser");
    const changed = await waiting;
    assert.ok(changed.seq > first.seq);
    assert.equal(changed.spaces.find((x) => x.id === env.space.id).ownership, "agentDelegatedToUser");
    assert.equal(events.at(-1).source, "window-button");
    await env.conn.ok("ownership.giveBack", { spaceId: env.space.id, bar: true });
    assert.equal(events.at(-1).source, "window-button");
    await env.conn.ok("ownership.takeOver", { spaceId: env.space.id });
    assert.equal(events.at(-1).source, "app", "without bar: true it is the app, as before");
    const bad = await env.conn.call("bar.poll", { seq: "x" });
    assert.equal(bad.error.code, HOSTAPI_ERROR.INVALID_PARAMS);
  } finally {
    env.service.dispose();
    await env.host.dispose();
  }
});

test("hostapi bar.place: the bar's place in its window is kept for the page layer while a bar app polls", async () => {
  const env = await setupHostApi();
  try {
    const moved = [];
    env.service.bar.onSpot((id) => moved.push(id));
    const spot = { spaceId: env.space.id, windowId: 1, x: 300, y: 600, width: 308, height: 52, windowWidth: 1200, windowHeight: 700 };
    await env.conn.ok("bar.place", spot);
    assert.deepEqual(moved, [env.space.id]);
    assert.equal(env.service.bar.spotOf(env.space.id), undefined, "no bar app polling yet: no spot for the layer");
    await env.conn.ok("bar.poll", {});
    assert.deepEqual(env.service.bar.spotOf(env.space.id), { x: 300, y: 600, width: 308, height: 52, windowWidth: 1200, windowHeight: 700 });
    await env.conn.ok("bar.place", spot);
    assert.equal(moved.length, 1, "the same place again tells no one");
    const bad = await env.conn.call("bar.place", { ...spot, x: "left" });
    assert.equal(bad.error.code, HOSTAPI_ERROR.INVALID_PARAMS);
  } finally {
    env.service.dispose();
    await env.host.dispose();
  }
});

test("hostapi bar.poll carries the Space's activity lines from the action log", async () => {
  let push;
  const env = await setupHostApi({ service: { trust: { state: () => ({}), set: async () => ({ applied: true, loosens: [] }), recent: () => [], onEntry: (l) => ((push = l), () => {}) } } });
  try {
    const first = await env.conn.ok("bar.poll", {});
    const waiting = env.conn.ok("bar.poll", { seq: first.seq, waitMs: 5000 });
    push({ t: Date.now(), space: env.space.id, action: "click", target: 'button "등록"', result: "ok" });
    push({ t: Date.now(), space: env.space.id, action: "type", target: 'textbox "pw"', text: "•••(6)", result: "ok" });
    const r = await waiting;
    const lines = r.spaces.find((x) => x.id === env.space.id).activity;
    assert.deepEqual(lines.map((l) => l.key), ["act.clickButton", "act.secretIn"]);
    assert.equal(JSON.stringify(lines).includes("•••"), false, "no masked text either");
  } finally {
    env.service.dispose();
    await env.host.dispose();
  }
});

test("hostapi channel.post: the bar's words go to the agent with origin user; messages to the person come with bar.poll", async () => {
  const { ChannelHub } = await import("../dist/channel/hub.js");
  const hub = new ChannelHub();
  const env = await setupHostApi({ service: { channel: hub } });
  try {
    const { id } = await env.conn.ok("channel.post", { body: "금요일 3시 예약", spaceId: env.space.id });
    const got = await hub.receive(["agent"]);
    assert.deepEqual([got.id, got.from, got.origin, got.spaceId], [id, "user", "user", env.space.id]);
    for (const bad of [{ body: "" }, { body: "x", to: "user" }, { body: "x", to: "nobody" }]) {
      assert.equal((await env.conn.call("channel.post", bad)).error.code, HOSTAPI_ERROR.INVALID_PARAMS);
    }
    const first = await env.conn.ok("bar.poll", {});
    const waiting = env.conn.ok("bar.poll", { seq: first.seq, waitMs: 5000 });
    hub.post({ from: `space:${env.space.id}`, to: "user", origin: "agent", body: "3개 찾았어요", spaceId: env.space.id });
    const r = await waiting;
    assert.deepEqual(r.messages.map((m) => [m.from, m.body]), [["user", "금요일 3시 예약"], [`space:${env.space.id}`, "3개 찾았어요"]], "the conversation: the person's words too");
  } finally {
    env.service.dispose();
    await env.host.dispose();
  }
});

test("hostapi task.stop: the app's stop works with the extension gone (the person can always stop the agent)", async () => {
  let env;
  const gone = (b) => new Proxy(b, { get: (o, k) => (k === "available" ? () => false : typeof o[k] === "function" ? o[k].bind(o) : o[k]) });
  env = await setupHostApi({ service: { browser: (profileId) => (profileId === "default" && env ? { mux: env.mux, bridge: gone(env.bridge), pid: 4242 } : undefined) } });
  try {
    const first = await env.conn.ok("bar.poll", {});
    const s = first.spaces.find((x) => x.id === env.space.id);
    assert.equal(s.extension, "missing", "no extension (no in-page layer, no in-page stop)");
    assert.equal(s.ownership, "agent");
    const stopped = await env.conn.ok("task.stop", { spaceId: env.space.id });
    assert.equal(stopped.ownership, "agentDelegatedToUser", "stopped all the same");
    assert.equal(env.host.store.get(env.space.id).ownership, "agentDelegatedToUser", "the person has control");
  } finally {
    env.service.dispose();
    await env.host.dispose();
  }
});
