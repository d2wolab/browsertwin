/**
 * Contract adapter: the real SdkHost on a real Chrome (pipe, temporary
 * profile), under the real-browser lock (test/lib/realbrowser-lock.mjs).
 *
 * Opt-in: WWT_CONTRACT_REAL=1 (and `npm run build -w @wwt/daemon`). Example:
 *   WWT_CONTRACT_REAL=1 WWT_CONTRACT_ADAPTERS=daemon-real node --test test/contract/
 *
 * This adapter wires the pieces itself instead of composing the whole daemon:
 * - mux: the daemon's `CdpMuxImpl` when `packages/daemon/dist/cdp/index.js` exports it
 *   (after merge; without the humanizer), else the reference FakeMux over the real pipe;
 * - snapshot: `@wwt/snapshot` `createSnapshotEngine()` when present, else a
 *   grammar-valid stand-in (item 10 then only checks the host plumbing);
 * - runScript (items 11, 12): script processes host their own SdkHost over
 *   FakeChrome (packages/daemon/test/sdk-script-host.mjs) — process mechanics
 *   are covered by the daemon tests.
 * No extension is loaded, so createTab uses the D-TAB 2nd plan.
 * Windows: small (640x480), inside the work area, background (no focus).
 */
import { spawn, fork } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { buildChromeArgs, CHROME_EXECUTABLE_CANDIDATES } from "@wwt/protocol";
import { cannedSnapshot } from "@wwt/protocol/testing";
import { acquireRealBrowserLock } from "../../lib/realbrowser-lock.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..", "..", "..");
const daemonDist = join(repo, "packages", "daemon", "dist");
let counter = 0;

function chromePath() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const list = CHROME_EXECUTABLE_CANDIDATES[process.platform] ?? [];
  for (const raw of list) {
    const p = raw.replace(/%([^%]+)%/g, (_, v) => process.env[v] ?? "");
    if (existsSync(p)) return p;
  }
  return undefined;
}

/** Raw CDP over --remote-debugging-pipe (fd 3 in, fd 4 out, NUL-separated). */
function pipeTransport(proc, log) {
  const listeners = new Set();
  let buf = Buffer.alloc(0);
  proc.stdio[4].on("data", (d) => {
    buf = Buffer.concat([buf, d]);
    let i;
    while ((i = buf.indexOf(0)) >= 0) {
      const text = buf.subarray(0, i).toString("utf8");
      buf = buf.subarray(i + 1);
      for (const l of listeners) l(text);
    }
  });
  return {
    send(payload) {
      try {
        const m = JSON.parse(payload);
        log.push({ method: m.method, sessionId: m.sessionId });
      } catch {}
      proc.stdio[3].write(payload + "\0");
    },
    onMessage(l) {
      listeners.add(l);
      return () => listeners.delete(l);
    },
  };
}

export default {
  name: "daemon-real",
  async available() {
    if (process.env.WWT_CONTRACT_REAL !== "1") return "set WWT_CONTRACT_REAL=1 to run on a real Chrome (takes the real-browser lock)";
    if (!existsSync(join(daemonDist, "sdk-host", "index.js"))) return "packages/daemon is not built (npm run build -w @wwt/daemon)";
    if (!chromePath()) return "Chrome not found (set CHROME_PATH)";
    return true;
  },
  async setup() {
    const lock = await acquireRealBrowserLock({ owner: "contract daemon-real", timeoutMs: 20 * 60_000 });
    const dir = mkdtempSync(join(tmpdir(), "wwt-contract-real-"));
    const userDataDir = join(dir, "profile");
    const proc = spawn(chromePath(), buildChromeArgs({ userDataDir, transport: "pipe" }), { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] });
    const exited = new Promise((r) => proc.on("exit", r));
    const log = [];
    const transport = pipeTransport(proc, log);
    const { SdkHost, staticBrowsers, staticProfiles } = await import(pathToFileURL(join(daemonDist, "sdk-host", "index.js")).href);
    let mux;
    const cdpIndex = join(daemonDist, "cdp", "index.js");
    if (existsSync(cdpIndex)) {
      const cdpMod = await import(pathToFileURL(cdpIndex).href);
      if (typeof cdpMod.CdpMuxImpl === "function") {
        mux = new cdpMod.CdpMuxImpl(transport); // the real mux (no humanizer here: input goes direct)
        await mux.start?.();
      } else if (typeof cdpMod.createCdpMux === "function") mux = cdpMod.createCdpMux(transport);
    }
    if (!mux) {
      const { FakeMux } = await import("@wwt/protocol/testing");
      mux = new FakeMux(transport);
    }
    await mux.browserCall("Browser.getVersion");
    let snapshotEngine;
    try {
      const snap = await import("@wwt/snapshot");
      if (typeof snap.createSnapshotEngine === "function") snapshotEngine = snap.createSnapshotEngine();
    } catch {}
    snapshotEngine ??= {
      async capture(ctx) {
        const info = await ctx.cdp("Target.getTargetInfo", { targetId: ctx.targetId }, null).catch(() => undefined);
        return cannedSnapshot(info?.targetInfo ?? { url: "about:blank", title: "" });
      },
    };
    const logs = [];
    const host = new SdkHost({
      profiles: staticProfiles([{ id: "default", name: "Default", isDefault: true }]),
      browsers: staticBrowsers({ default: { mux } }),
      snapshotEngine,
      productVersion: "0.0.0-contract",
      windowSize: { width: 640, height: 480 },
      log: (m, e) => logs.push(`${m} ${e ? String(e?.message ?? e) : ""}`),
    });
    await host.attachBrowser("default");
    return { dir, proc, exited, mux, host, log, logs, lock };
  },
  async connect(env, label = "client") {
    const { createFakeSdkRuntime } = await import("@wwt/protocol/testing");
    return createFakeSdkRuntime(env.host, `${label}-${++counter}`, { pid: process.pid });
  },
  async disconnect(env, rt) {
    await rt.close();
  },
  async createUserSpace(env, name) {
    // A window opened outside the SDK API = a window the user opened.
    const { targetId } = await env.mux.browserCall("Target.createTarget", { url: "about:blank", newWindow: true, background: true, left: 80, top: 80, width: 640, height: 480 });
    for (let i = 0; i < 100; i++) {
      await env.host.settle();
      const s = env.host.store.spaceOfTarget(targetId);
      if (s) {
        env.host.store.record(s.id).name = name;
        return s.id;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error("user window was not tracked");
  },
  chromeCommands(env) {
    return env.log;
  },
  async runScript(env, source, { sdkPath } = {}) {
    const file = join(env.dir, `run-${++counter}.mjs`);
    writeFileSync(file, source);
    const child = fork(join(repo, "packages", "daemon", "test", "sdk-script-host.mjs"), [file, ...(sdkPath ? ["--sdk", sdkPath] : [])], {
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    const code = await new Promise((resolve) => child.on("exit", (c) => resolve(c ?? 1)));
    return { code, stdout, stderr };
  },
  async teardown(env) {
    try {
      await env.host.dispose();
      await Promise.race([env.mux.browserCall("Browser.close").catch(() => {}), new Promise((r) => setTimeout(r, 3000))]);
      await Promise.race([env.exited, new Promise((r) => setTimeout(r, 5000))]);
      try {
        env.proc.kill();
      } catch {}
      for (let i = 0; i < 10; i++) {
        try {
          rmSync(env.dir, { recursive: true, force: true });
          break;
        } catch {
          await new Promise((r) => setTimeout(r, 500));
        }
      }
      if (env.logs.length) process.stderr.write(`[daemon-real] host log:\n  ${env.logs.join("\n  ")}\n`);
    } finally {
      await env.lock.release();
    }
  },
};
