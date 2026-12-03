/**
 * Reference client against the real IPC server + HostApiService (the
 * SdkHost on FakeMux/FakeChrome). Checks the wire contract of the host API:
 * socket + token hello, JSON-RPC, notification order, binary frames, flow control,
 * coordinates, take-over on input, resumePending/ack. No real Chrome.
 * Run: npm test -w @wwt/hostapi-client
 */
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";

import { HOSTAPI_ERROR, currentPlatform, socketPath } from "@wwt/protocol";

import { HostApiCallError, HostApiClient, HostApiConnectError, PACKAGE_NAME, imageToViewport } from "../dist/index.js";
import { IpcServer } from "../../daemon/dist/ipc/index.js";
import { setupHostApi, tick } from "../../daemon/test/hostapi-helpers.mjs";

async function daemon(options) {
  const env = await setupHostApi(options);
  const token = randomBytes(32).toString("hex");
  const path = socketPath(currentPlatform(), `t16-${process.pid}-${randomBytes(3).toString("hex")}`);
  const server = new IpcServer({
    socketPath: path,
    token,
    version: "0.1.0-test",
    onConnection: (c) => {
      if (c.client === "hostapi") env.service.handleConnection(c);
      else c.close();
    },
  });
  await server.listen();
  return {
    ...env,
    path,
    token,
    connect: (extra = {}) => HostApiClient.connect({ socketPath: path, token, launch: false, ...extra }),
    async close() {
      await env.service.dispose();
      await server.close();
    },
  };
}

async function waitFor(pred, ms = 2000) {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > ms) throw new Error("timed out waiting");
    await tick(5);
  }
}

test("hostapi-client: package loads", () => {
  assert.equal(PACKAGE_NAME, "@wwt/hostapi-client");
});

test("hostapi-client: hello with the token; a wrong token is refused; nothing listening is 'unreachable'", async () => {
  const d = await daemon();
  const api = await d.connect({ version: "9.9.9" });
  assert.equal(api.welcome.type, "welcome");
  assert.equal(api.welcome.proto, "wwt-ipc/1");
  const hello = await api.call("hostapi.hello", {});
  assert.equal(hello.version, "hostapi/1");
  api.close();
  await assert.rejects(d.connect({ token: "0".repeat(64) }), (e) => e instanceof HostApiConnectError && e.reason === "auth");
  await assert.rejects(
    HostApiClient.connect({ socketPath: d.path + "-none", token: "x", launch: false, timeoutMs: 500 }),
    (e) => e instanceof HostApiConnectError && e.reason === "unreachable",
  );
  let launched = 0;
  await assert.rejects(
    HostApiClient.connect({ socketPath: d.path + "-none", token: "x", timeoutMs: 500, launch: async () => void launched++ }),
    (e) => e instanceof HostApiConnectError,
  );
  assert.equal(launched, 1, "custom launcher is called once when nobody listens");
  await d.close();
});

test("hostapi-client: calls, typed errors, notifications in order", async () => {
  const d = await daemon();
  const api = await d.connect();
  const { spaces, version } = await api.call("spaces.list", {});
  assert.equal(version, "hostapi/1");
  assert.equal(spaces.length, 1);
  await assert.rejects(api.call("window.show", { spaceId: 4242 }), (e) => e instanceof HostApiCallError && e.code === HOSTAPI_ERROR.SPACE_NOT_FOUND);

  const seen = [];
  for (const n of ["control.changed", "control.returned", "space.changed"]) api.on(n, (p) => seen.push([n, p]));
  await api.call("spaces.subscribe", {});
  await api.call("ownership.takeOver", { spaceId: d.space.id });
  const back = await api.call("ownership.giveBack", { spaceId: d.space.id });
  assert.equal(back.waiters, 0);
  await waitFor(() => seen.filter(([n]) => n === "space.changed").length >= 3);
  assert.deepEqual(
    seen.map(([n]) => n),
    ["control.changed", "space.changed", "control.changed", "control.returned", "space.changed", "space.changed"],
  );
  assert.equal(seen.at(-1)[1].space.resumePending, true);
  await api.call("control.ack", { spaceId: d.space.id });
  await waitFor(() => seen.at(-1)[1].space?.resumePending === false);
  api.close();
  await d.close();
});

test("hostapi-client: frames, auto-ack flow control, coordinates and T1d", async () => {
  const d = await daemon();
  const api = await d.connect();
  const frames = [];
  api.onFrame((h, jpeg) => frames.push({ h, size: jpeg.length }), { autoAck: true });
  const changes = [];
  api.on("control.changed", (p) => changes.push(p));
  await api.call("spaces.subscribe", {});
  const { streamId, targetId } = await api.call("screencast.start", { spaceId: d.space.id, maxWidth: 1280, maxHeight: 800, format: "jpeg", quality: 60, fps: 30 });
  await waitFor(() => [...d.chrome.casts.values()].some((c) => c.targetId === targetId && !c.stopped));
  const cast = [...d.chrome.casts.values()].find((c) => c.targetId === targetId && !c.stopped);
  // DPR 2 page of 640×400 CSS → 1280×800 image.
  const [{ ackId }] = d.chrome.pushFrame(targetId, { imageWidth: 1280, imageHeight: 800, deviceWidth: 640, deviceHeight: 400 });
  await waitFor(() => frames.length === 1);
  assert.equal(frames[0].h.streamId, streamId);
  assert.equal(frames[0].h.deviceWidth, 640);
  await waitFor(() => cast.acks.includes(ackId));
  assert.deepEqual(imageToViewport(frames[0].h, { width: 1280, height: 800 }, 300, 100), { x: 150, y: 50 });

  await api.call("input.mouse", { streamId, type: "mousePressed", x: 300, y: 100, button: "left", clickCount: 1, modifiers: 0 });
  const press = d.chrome.log.find((c) => c.method === "Input.dispatchMouseEvent" && c.params.type === "mousePressed");
  assert.deepEqual([press.params.x, press.params.y], [150, 50]);
  await waitFor(() => changes.length === 1);
  assert.equal(changes[0].source, "viewer-input");
  api.close();
  await waitFor(() => cast.stopped, 2000);
  await d.close();
});
