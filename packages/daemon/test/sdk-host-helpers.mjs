/**
 * Test helpers: the real SdkHost over FakeMux/FakeChrome
 * (+ FakeExtensionBridge or none). Not a test file itself.
 */
import { FakeChrome, FakeExtensionBridge, FakeMux, FakeAgentInputLog, cannedSnapshot, createFakeSdkRuntime } from "@wwt/protocol/testing";

import { SdkHost, staticBrowsers, staticProfiles } from "../dist/sdk-host/index.js";

export const WORK_AREA = { left: 0, top: 0, width: 1920, height: 1040 };

/** Adds the CDP bits FakeChrome lacks: isolated worlds, screen, window.open, permissions. */
export function teachChrome(chrome) {
  const worlds = new Map();
  let nextCtx = 100;
  chrome.permissionCalls = [];
  chrome.handle("Browser.setPermission", (params) => {
    chrome.permissionCalls.push(params);
    return {};
  });
  chrome.handle("Page.createIsolatedWorld", (params, ctx) => {
    const id = nextCtx++;
    worlds.set(id, ctx.targetId);
    return { executionContextId: id };
  });
  chrome.handle("Runtime.evaluate", (params, ctx) => {
    const expr = String(params.expression ?? "");
    if (params.contextId === undefined) return undefined; // main world: built-in model
    if (expr.includes("screen.availWidth")) return { result: { type: "object", value: WORK_AREA } };
    const m = /window\.open\("([^"]*)"/.exec(expr);
    if (m) {
      const opener = chrome.targets.get(ctx.targetId);
      if (params.userGesture && opener) chrome.openTab(opener.windowId, m[1], { openerId: opener.targetId, active: true });
      return { result: { type: "undefined" } };
    }
    return { result: { type: "undefined" } };
  });
  chrome.windowBounds = [];
  chrome.handle("Browser.setWindowBounds", (params) => {
    chrome.windowBounds.push(params);
    return {};
  });
  return chrome;
}

/** Snapshot engine stand-in (grammar-valid canned snapshot of the captured tab). */
export function cannedEngine(chrome) {
  const calls = [];
  return {
    calls,
    async capture(ctx, options) {
      calls.push({ ctx, options });
      const tab = chrome.targets.get(ctx.targetId);
      return cannedSnapshot(tab ?? { url: "about:blank", title: "" });
    },
  };
}

/**
 * Builds a host. `bridge: true` (default) uses FakeExtensionBridge; `false` = no extension.
 * Returns { chrome, mux, bridge, host, logs, inputLog, engine }.
 */
export async function makeHost(options = {}) {
  const chrome = teachChrome(options.chrome ?? new FakeChrome());
  const mux = options.mux ?? new FakeMux(chrome);
  const bridge = options.bridge === false ? undefined : new FakeExtensionBridge(chrome);
  const logs = [];
  const inputLog = new FakeAgentInputLog();
  const engine = cannedEngine(chrome);
  const host = new SdkHost({
    profiles: staticProfiles(options.profiles ?? [{ id: "default", name: "Default", isDefault: true }]),
    browsers: staticBrowsers({ default: { mux, bridge } }),
    snapshotEngine: engine,
    inputLog,
    productVersion: "0.1.0-test",
    log: (m, e) => logs.push(`${m} ${e ? String(e?.message ?? e) : ""}`),
    ...(options.host ?? {}),
  });
  await host.attachBrowser("default");
  return { chrome, mux, bridge, host, logs, inputLog, engine };
}

/** A simulated script process (`globalThis.btwinRuntime`) on the host. */
let counter = 0;
export function connect(host, label = "client") {
  return createFakeSdkRuntime(host, `${label}-${++counter}`, { pid: process.pid });
}

/** CDP helper over an SDK runtime. */
export function cdp(sdk) {
  let nextId = 1;
  const waiting = new Map();
  const messages = [];
  const sendErrors = [];
  sdk.onCDPMessage = (payload) => {
    const msg = JSON.parse(payload);
    messages.push(msg);
    if (typeof msg.id === "number" && waiting.has(msg.id)) {
      waiting.get(msg.id)(msg);
      waiting.delete(msg.id);
    }
  };
  sdk.onSendCDPMessageError = (message, code) => sendErrors.push({ message, code });
  return {
    messages,
    sendErrors,
    send(method, params = {}, sessionId) {
      const id = nextId++;
      return new Promise((resolve) => {
        waiting.set(id, resolve);
        sdk.sendCDPMessage(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      });
    },
    /** Sends and resolves with the reply or the next send error (whichever first). */
    async try(method, params = {}, sessionId, timeoutMs = 500) {
      const before = sendErrors.length;
      const reply = this.send(method, params, sessionId);
      const start = Date.now();
      for (;;) {
        const r = await Promise.race([reply, new Promise((res) => setTimeout(() => res(undefined), 10))]);
        if (r) return { reply: r };
        if (sendErrors.length > before) return { sendError: sendErrors[sendErrors.length - 1] };
        if (Date.now() - start > timeoutMs) return {};
      }
    },
  };
}

export const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

/** Commands that reached Chrome after index `from`. */
export function sentSince(chrome, from) {
  return chrome.log.slice(from);
}
