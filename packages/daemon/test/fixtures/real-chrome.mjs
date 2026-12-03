// Helpers for tests and benches that drive a real Chrome through ChromeHostImpl.
// Only call inside withRealBrowserLock (test/lib/realbrowser-lock.mjs).
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Temp profile folder (never the user's profile). */
export function tempProfileDir() {
  return mkdtempSync(join(tmpdir(), "wwt4-real-"));
}

/** Removes a profile folder; Chrome may hold files briefly after exit. */
export async function removeDir(dir) {
  for (let i = 0; i < 20; i++) {
    try {
      rmSync(dir, { recursive: true, force: true });
      return true;
    } catch {
      await sleep(500);
    }
  }
  return false;
}

/** Promise-based SDK-like client on a mux. */
export function sdkClient(mux, id, kind = "sdk") {
  let next = 1;
  const waiting = new Map();
  const events = [];
  const errors = [];
  const handle = mux.openClient(
    id,
    {
      message(p) {
        const m = JSON.parse(p);
        if (typeof m.id === "number" && waiting.has(m.id)) {
          const w = waiting.get(m.id);
          waiting.delete(m.id);
          if (m.error) w.reject(Object.assign(new Error(m.error.message), { code: m.error.code }));
          else w.resolve(m.result);
        } else events.push(m);
      },
      sendError(message, error_code) {
        errors.push({ message, error_code });
        for (const w of waiting.values()) w.reject(Object.assign(new Error(message), { code: error_code }));
        waiting.clear();
      },
    },
    { kind },
  );
  return {
    handle,
    events,
    errors,
    send(method, params = {}, sessionId) {
      const cid = next++;
      return new Promise((resolve, reject) => {
        waiting.set(cid, { resolve, reject });
        handle.send(JSON.stringify(sessionId ? { id: cid, method, params, sessionId } : { id: cid, method, params }));
      });
    },
    close: () => handle.close(),
  };
}

/**
 * Opens a small, on-screen, background window (not activated, not minimized)
 * and attaches `client` to it. Returns { targetId, sessionId, windowId }.
 */
export async function openTestWindow(mux, client, url, bounds = { left: 80, top: 80, width: 820, height: 640 }) {
  const { targetId } = await mux.browserCall("Target.createTarget", { url, newWindow: true, background: true, ...bounds });
  const { sessionId } = await client.send("Target.attachToTarget", { targetId, flatten: true });
  const { windowId } = await mux.browserCall("Browser.getWindowForTarget", { targetId });
  return { targetId, sessionId, windowId };
}

/** Evaluates in the page (test page only). */
export async function evaluate(client, sessionId, expression) {
  const r = await client.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, sessionId);
  if (r.exceptionDetails) throw new Error("evaluate: " + JSON.stringify(r.exceptionDetails).slice(0, 300));
  return r.result.value;
}

/** Waits for `document.readyState === 'complete'`. */
export async function waitLoaded(client, sessionId) {
  for (let i = 0; i < 100; i++) {
    try {
      if ((await evaluate(client, sessionId, "document.readyState")) === "complete") return;
    } catch {
      /* navigating */
    }
    await sleep(100);
  }
  throw new Error("page did not load");
}

/** Command line of a process. */
export function processCommandLine(pid) {
  if (process.platform === "win32") {
    return execFileSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`],
      { encoding: "utf8", windowsHide: true },
    ).trim();
  }
  return execFileSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" }).trim();
}

/** SDK-style click: move, press, release (each awaited, like pointer.ts). Returns per-command ms. */
export async function sdkClick(client, sessionId, x, y) {
  const times = [];
  const step = async (params) => {
    const t0 = performance.now();
    await client.send("Input.dispatchMouseEvent", params, sessionId);
    times.push(performance.now() - t0);
  };
  await step({ type: "mouseMoved", x, y, button: "none", buttons: 0, modifiers: 0 });
  await step({ type: "mousePressed", x, y, button: "left", buttons: 1, modifiers: 0, clickCount: 1 });
  await step({ type: "mouseReleased", x, y, button: "left", buttons: 0, modifiers: 0, clickCount: 1 });
  return times;
}

/** SDK-style typing: keyDown(text) + keyUp per character. Returns per-command ms. */
export async function sdkType(client, sessionId, text) {
  const times = [];
  for (const ch of text) {
    const code = /[a-z]/i.test(ch) ? "Key" + ch.toUpperCase() : ch === " " ? "Space" : "";
    for (const params of [
      { type: "keyDown", key: ch, code, text: ch, unmodifiedText: ch },
      { type: "keyUp", key: ch, code },
    ]) {
      const t0 = performance.now();
      await client.send("Input.dispatchKeyEvent", params, sessionId);
      times.push(performance.now() - t0);
    }
  }
  return times;
}

/** SDK-style wheel (same easing as the SDK's scroll-motion.ts). Returns { times, total }. */
export async function sdkWheel(client, sessionId, x, y, deltaY) {
  const steps = Math.abs(deltaY) <= 120 ? 1 : Math.min(12, Math.ceil(Math.abs(deltaY) / 80));
  let emitted = 0;
  const times = [];
  const t0 = performance.now();
  for (let s = 1; s <= steps; s++) {
    const p = s / steps;
    const cum = s === steps ? deltaY : deltaY * p * p * (3 - 2 * p);
    const t = performance.now();
    await client.send("Input.dispatchMouseEvent", { type: "mouseWheel", x, y, modifiers: 0, deltaX: 0, deltaY: cum - emitted }, sessionId);
    times.push(performance.now() - t);
    emitted = cum;
    if (s < steps) await sleep(8);
  }
  return { times, total: performance.now() - t0 };
}
