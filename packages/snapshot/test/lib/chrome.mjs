// Minimal real-Chrome harness for snapshot tests and benches.
// Installed Chrome + temporary --user-data-dir + --remote-debugging-pipe (fd3/fd4).
// Windows stay on screen, small, opened in the background (never off-screen, never minimized).
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { acquireRealBrowserLock } from "../../../../test/lib/realbrowser-lock.mjs";

const DEFAULT_CHROME = {
  win32: "C:/Program Files/Google/Chrome/Application/chrome.exe",
  darwin: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  linux: "/usr/bin/google-chrome",
};

export const CHROME_PATH = process.env.CHROME_PATH || DEFAULT_CHROME[os.platform()];

export function chromeAvailable() {
  try { return !!CHROME_PATH && fs.existsSync(CHROME_PATH); } catch { return false; }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Launches Chrome. Returns { cdp, events, newPage, close }.
 * cdp(method, params, sessionId) matches the I6 CdpCall shape.
 */
/** Removes temporary profiles of earlier runs that could not be deleted (older than 10 minutes). */
function sweepStaleProfiles() {
  const tmp = os.tmpdir();
  for (const name of fs.readdirSync(tmp)) {
    if (!name.startsWith("wwt-snap-")) continue;
    const p = path.join(tmp, name);
    try { if (Date.now() - fs.statSync(p).mtimeMs > 10 * 60 * 1000) fs.rmSync(p, { recursive: true, force: true }); } catch {}
  }
}

/**
 * Launches Chrome while holding the machine-wide real-browser lock (test/lib/realbrowser-lock.mjs).
 * The lock is released by close().
 */
export async function launchChrome({ extraFlags = [], owner = "[wwt] snapshot" } = {}) {
  const lock = await acquireRealBrowserLock({ owner, log: (m) => console.error(`[realbrowser-lock] ${m}`) });
  try {
    return await launchUnlocked(extraFlags, lock);
  } catch (e) {
    await lock.release();
    throw e;
  }
}

async function launchUnlocked(extraFlags, lock) {
  sweepStaleProfiles();
  const udd = fs.mkdtempSync(path.join(os.tmpdir(), "wwt-snap-"));
  const flags = [
    `--user-data-dir=${udd}`, "--remote-debugging-pipe", "--no-startup-window",
    "--no-first-run", "--no-default-browser-check",
    "--disable-blink-features=AutomationControlled",
    "--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding",
    "--disable-background-timer-throttling", "--disable-features=CalculateNativeWinOcclusion",
    ...extraFlags,
  ];
  const proc = spawn(CHROME_PATH, flags, { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] });
  let id = 0;
  const pending = new Map();
  const listeners = new Set();
  let buf = Buffer.alloc(0);
  proc.stdio[4].on("data", (d) => {
    buf = buf.length ? Buffer.concat([buf, d]) : d;
    let i;
    while ((i = buf.indexOf(0)) >= 0) {
      const m = JSON.parse(buf.subarray(0, i).toString("utf8"));
      buf = buf.subarray(i + 1);
      if (m.id && pending.has(m.id)) {
        const p = pending.get(m.id); pending.delete(m.id);
        if (m.error) { const e = new Error(`${p.method}: ${m.error.message}`); e.code = m.error.code; p.rej(e); } else p.res(m.result);
      } else for (const l of listeners) l(m);
    }
  });
  const wr = proc.stdio[3];
  const cdp = (method, params = {}, sessionId) => {
    const mid = ++id;
    wr.write(JSON.stringify({ id: mid, method, params, ...(sessionId ? { sessionId } : {}) }) + "\0");
    return new Promise((res, rej) => {
      pending.set(mid, { res, rej, method });
      setTimeout(() => { if (pending.has(mid)) { pending.delete(mid); rej(new Error("timeout " + method)); } }, 60000).unref();
    });
  };
  const waitEvent = (pred, ms = 20000) => new Promise((res, rej) => {
    const l = (m) => { if (pred(m)) { listeners.delete(l); clearTimeout(t); res(m); } };
    const t = setTimeout(() => { listeners.delete(l); rej(new Error("waitEvent timeout")); }, ms);
    listeners.add(l);
  });
  await cdp("Browser.getVersion");
  await cdp("Target.setDiscoverTargets", { discover: true });

  let windowIndex = 0;
  /** Opens a new background window, attaches, navigates. Returns { targetId, sessionId, frameSessions }. */
  async function newPage(url, { width = 900, height = 700 } = {}) {
    const { targetId } = await cdp("Target.createTarget", { url: "about:blank", newWindow: true, background: true });
    const k = windowIndex++;
    try {
      const w = await cdp("Browser.getWindowForTarget", { targetId });
      await cdp("Browser.setWindowBounds", { windowId: w.windowId, bounds: { left: 40 + (k % 10) * 20, top: 40 + (k % 10) * 20, width, height, windowState: "normal" } });
    } catch {}
    const { sessionId } = await cdp("Target.attachToTarget", { targetId, flatten: true });
    const frameSessions = new Map();
    // Auto-attach OOPIFs (flatten) without pausing; record frame-id -> session.
    const onAttach = (m) => {
      if (m.method === "Target.attachedToTarget" && m.sessionId === sessionId && m.params.targetInfo.type === "iframe") {
        frameSessions.set(m.params.targetInfo.targetId, m.params.sessionId);
      }
      if (m.method === "Target.detachedFromTarget" && m.sessionId === sessionId) {
        for (const [k2, v] of frameSessions) if (v === m.params.sessionId) frameSessions.delete(k2);
      }
    };
    listeners.add(onAttach);
    await cdp("Page.enable", {}, sessionId);
    await cdp("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, sessionId);
    if (url) await navigate(sessionId, url);
    return { targetId, sessionId, frameSessions };
  }

  async function navigate(sessionId, url, settleMs = 300) {
    const loaded = waitEvent((m) => m.sessionId === sessionId && m.method === "Page.loadEventFired", 30000);
    await cdp("Page.navigate", { url }, sessionId);
    await loaded;
    await sleep(settleMs);
  }

  async function close() {
    try { await cdp("Browser.close"); } catch {}
    const t0 = Date.now();
    while (proc.exitCode === null && proc.signalCode === null && Date.now() - t0 < 8000) await sleep(100);
    if (proc.exitCode === null && proc.signalCode === null) try { proc.kill(); } catch {}
    // Child processes can hold profile files for a few seconds after the browser exits (Windows).
    for (let i = 0; i < 60; i++) {
      try { fs.rmSync(udd, { recursive: true, force: true }); if (!fs.existsSync(udd)) break; } catch {}
      await sleep(250);
    }
    if (fs.existsSync(udd)) console.warn(`[chrome.mjs] could not remove ${udd}; it is swept on the next launch`);
    await lock.release();
  }

  return { cdp, newPage, navigate, close, waitEvent, listeners, proc, udd };
}
