// Minimal pipe-CDP Chrome launcher for the real-browser tests and probes.
// Not product code (the daemon owns ChromeHost). Uses the canonical flags from
// @wwt/protocol, a fresh temp --user-data-dir, and cleans up after itself.
// Must only be used while holding test/lib/realbrowser-lock.mjs.
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildChromeArgs } from "@wwt/protocol";

const DEFAULT_CHROME = {
  win32: "C:/Program Files/Google/Chrome/Application/chrome.exe",
  darwin: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  linux: "/usr/bin/google-chrome",
};

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function chromePath() {
  return process.env.CHROME_PATH || DEFAULT_CHROME[process.platform];
}

/**
 * Launches Chrome over a pipe. Returns {send, on, browserCall, close, pid, userDataDir}.
 * `send(method, params, sessionId)` resolves the result or rejects with Error(code).
 */
export async function launchPipeChrome({ extraFlags = [], label = "wwt8" } = {}) {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), `${label}-`));
  const args = [...buildChromeArgs({ userDataDir, transport: "pipe" }), ...extraFlags];
  const proc = spawn(chromePath(), args, { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] });
  const wr = proc.stdio[3];
  const rd = proc.stdio[4];
  let id = 0;
  const pending = new Map();
  const listeners = new Set();
  let buf = Buffer.alloc(0);
  rd.on("data", (d) => {
    buf = Buffer.concat([buf, d]);
    let i;
    while ((i = buf.indexOf(0)) >= 0) {
      const m = JSON.parse(buf.subarray(0, i).toString("utf8"));
      buf = buf.subarray(i + 1);
      if (m.id !== undefined && pending.has(m.id)) {
        const p = pending.get(m.id);
        pending.delete(m.id);
        if (m.error) {
          const e = new Error(m.error.message);
          e.code = m.error.code;
          p.rej(e);
        } else p.res(m.result);
      } else for (const l of listeners) l(m);
    }
  });
  rd.on("error", () => {});
  wr.on("error", () => {});
  function send(method, params = {}, sessionId) {
    const mid = ++id;
    wr.write(JSON.stringify({ id: mid, method, params, ...(sessionId ? { sessionId } : {}) }) + "\0");
    return new Promise((res, rej) => {
      pending.set(mid, { res, rej });
      setTimeout(() => {
        if (pending.has(mid)) {
          pending.delete(mid);
          rej(new Error(`timeout ${method}`));
        }
      }, 30000).unref();
    });
  }
  function on(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }
  const version = await send("Browser.getVersion");
  async function close() {
    try {
      await Promise.race([send("Browser.close"), sleep(3000)]);
    } catch {}
    await sleep(800);
    try {
      if (process.platform === "win32") execFileSync("taskkill", ["/PID", String(proc.pid), "/T", "/F"], { stdio: "ignore" });
      else proc.kill("SIGKILL");
    } catch {}
    for (let i = 0; i < 20; i++) {
      try {
        fs.rmSync(userDataDir, { recursive: true, force: true });
        break;
      } catch {
        await sleep(500);
      }
    }
  }
  return { send, on, close, pid: proc.pid, userDataDir, version, proc };
}

/** Opens a small background window (on screen, behind the user's windows). */
export async function openWindow(c, url = "about:blank", bounds = { left: 60, top: 60, width: 900, height: 700 }) {
  const { targetId } = await c.send("Target.createTarget", { url, newWindow: true, background: true });
  const { windowId } = await c.send("Browser.getWindowForTarget", { targetId });
  await c.send("Browser.setWindowBounds", { windowId, bounds: { ...bounds, windowState: "normal" } });
  return { targetId, windowId };
}
