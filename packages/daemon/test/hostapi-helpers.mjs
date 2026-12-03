/**
 * Test helpers: HostApiService over the SdkHost on
 * FakeMux/FakeChrome, with a fake screencast model in FakeChrome. Not a test file.
 */
import { decodeScreenFrame } from "@wwt/protocol";

import { HostApiService } from "../dist/hostapi/index.js";
import { connect, makeHost, tick } from "./sdk-host-helpers.mjs";

/** Smallest JPEG-looking buffer `jpegSize` accepts (SOI + SOF0 + EOI). */
export function fakeJpeg(width, height) {
  return Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 255, width >> 8, width & 255, 0x03, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1, 0xff, 0xd9]);
}

/** Teaches FakeChrome screencast/screenshot and window state. */
export function teachScreencast(chrome) {
  chrome.casts = new Map(); // sessionId -> { params, acks: [] }
  chrome.minimized = new Set(); // windowIds
  let frameAck = 0;
  chrome.handle("Page.startScreencast", (params, ctx) => {
    chrome.casts.set(ctx.sessionId, { targetId: ctx.targetId, params, acks: [], stopped: false });
    return {};
  });
  chrome.handle("Page.stopScreencast", (_p, ctx) => {
    const c = chrome.casts.get(ctx.sessionId);
    if (c) c.stopped = true;
    return {};
  });
  chrome.handle("Page.screencastFrameAck", (params, ctx) => {
    chrome.casts.get(ctx.sessionId)?.acks.push(params.sessionId);
    return {};
  });
  chrome.handle("Page.getLayoutMetrics", () => ({
    cssVisualViewport: { offsetX: 0, offsetY: 0, pageX: 0, pageY: 120, clientWidth: 800, clientHeight: 600, scale: 1 },
  }));
  chrome.handle("Page.captureScreenshot", () => ({ data: fakeJpeg(1600, 1200).toString("base64") }));
  chrome.handle("Browser.getWindowForTarget", (params, ctx) => {
    const t = chrome.targets.get(String(params.targetId ?? ctx.targetId));
    if (!t) return { error: { code: -32000, message: "No target with given id found" } };
    return { windowId: t.windowId, bounds: { left: 40, top: 40, width: 1200, height: 800, windowState: chrome.minimized.has(t.windowId) ? "minimized" : "normal" } };
  });
  /** Emits one frame on every live cast of `targetId`. */
  chrome.pushFrame = (targetId, m = {}) => {
    const out = [];
    for (const [sessionId, c] of chrome.casts) {
      if (c.targetId !== targetId || c.stopped) continue;
      const id = ++frameAck;
      const w = m.imageWidth ?? 1280;
      const h = m.imageHeight ?? 800;
      chrome.emit({
        method: "Page.screencastFrame",
        sessionId,
        params: {
          data: fakeJpeg(w, h).toString("base64"),
          sessionId: id,
          metadata: {
            offsetTop: 0,
            pageScaleFactor: m.pageScale ?? 1,
            deviceWidth: m.deviceWidth ?? 1280,
            deviceHeight: m.deviceHeight ?? 800,
            scrollOffsetX: m.scrollX ?? 0,
            scrollOffsetY: m.scrollY ?? 0,
            timestamp: Date.now() / 1000,
          },
        },
      });
      out.push({ sessionId, ackId: id });
    }
    return out;
  };
  return chrome;
}

/** In-memory IpcConnection for one host API client. */
export class MemoryConnection {
  constructor() {
    this.client = "hostapi";
    this.open = true;
    this.sent = []; // JSON messages from the daemon
    this.frames = []; // decoded binary frames
    this.order = []; // "json:<method>" / "frame" in arrival order
    this.listeners = { request: undefined, binary: undefined, close: [] };
    this.nextId = 1;
    this.waiting = new Map();
  }
  send(message) {
    this.sent.push(message);
    this.order.push(message.method ? `n:${message.method}` : `r:${message.id}`);
    if (message.id !== undefined && this.waiting.has(message.id)) {
      this.waiting.get(message.id)(message);
      this.waiting.delete(message.id);
    }
  }
  sendBinary(data) {
    const f = decodeScreenFrame(data);
    this.frames.push(f);
    this.order.push("frame");
  }
  onRequest(l) {
    this.listeners.request = l;
  }
  onBinary(l) {
    this.listeners.binary = l;
  }
  onClose(l) {
    this.listeners.close.push(l);
  }
  close() {
    if (!this.open) return;
    this.open = false;
    for (const l of this.listeners.close) l();
  }
  /** Raw message from the app. */
  raw(msg) {
    this.listeners.request(msg);
  }
  /** JSON-RPC call; resolves the full response. */
  call(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve) => {
      this.waiting.set(id, resolve);
      this.listeners.request({ jsonrpc: "2.0", id, method, params });
    });
  }
  /** Call that throws on error. */
  async ok(method, params = {}) {
    const r = await this.call(method, params);
    if (r.error) throw Object.assign(new Error(r.error.message), { code: r.error.code });
    return r.result;
  }
  notifications(method) {
    return this.sent.filter((m) => m.method && (!method || m.method === method));
  }
}

/** Host + service + one connected app. */
export async function setupHostApi(options = {}) {
  const env = await makeHost(options.make ?? {});
  teachScreencast(env.chrome);
  const viewerInputs = [];
  const service = new HostApiService({
    registry: env.host.store,
    control: env.host.ownership,
    browser: (profileId) => (profileId === "default" ? { mux: env.mux, bridge: env.bridge, pid: 4242 } : undefined),
    onViewerInput: (spaceId, record) => viewerInputs.push({ spaceId, record }),
    screencast: { windowPollMs: 0, ...(options.screencast ?? {}) },
    foreground: options.foreground ?? (async () => {}),
    version: "0.1.0-test",
    ...(options.service ?? {}),
  });
  const conn = new MemoryConnection();
  service.handleConnection(conn);
  const sdk = connect(env.host, "agent");
  const space = await sdk.createTaskSpace("work");
  sdk.useTaskSpace(space.id);
  await tick(5);
  return { ...env, service, conn, sdk, space, viewerInputs };
}

export { connect, tick };
