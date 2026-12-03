// ChromeHost, discovery, profile lock (names start with "chrome").
// Uses a fake browser process (test/fixtures/fake-browser.mjs) on the real pipe layout.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { buildChromeArgs, CHROME_FORBIDDEN_FLAGS } from "@wwt/protocol";
import {
  CHROME_VERIFIED_MAJORS,
  ChromeHostImpl,
  checkChromeVersion,
  createVersionNotices,
  checkProfileLock,
  chromeMajor,
  chromeCandidates,
  expandPath,
  findChromeExecutable,
  parseRegDefault,
  watchNoPages,
} from "../dist/chrome/index.js";
import { CdpMuxImpl } from "../dist/cdp/index.js";

const FAKE = fileURLToPath(new URL("./fixtures/fake-browser.mjs", import.meta.url));

const made = [];
function tempDir() {
  const d = mkdtempSync(join(tmpdir(), "wwt4-chrome-"));
  made.push(d);
  return d;
}
test.after(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

/** Host whose spawner runs the fake browser with `env`. */
function fakeHost(env = {}, extra = {}) {
  const argsFile = join(tempDir(), "argv.json");
  const host = new ChromeHostImpl({
    findExecutable: async () => "fake-chrome",
    spawn: (exe, args, transport) =>
      spawn(process.execPath, [FAKE, ...args], {
        stdio: transport === "pipe" ? ["ignore", "ignore", "pipe", "pipe", "pipe"] : ["ignore", "ignore", "pipe"],
        env: { ...process.env, FAKE_BROWSER_ARGS_FILE: argsFile, ...env },
      }),
    closeGraceMs: 2000,
    ...extra,
  });
  return { host, argsFile };
}

test("chrome: parseRegDefault reads App Paths output in any UI language", () => {
  const en = "\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\...\\chrome.exe\r\n    (Default)    REG_SZ    C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe\r\n";
  const ko = "\r\nHKEY_CURRENT_USER\\...\r\n    (기본값)    REG_SZ    C:\\Users\\u\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe\r\n";
  assert.equal(parseRegDefault(en), "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe");
  assert.equal(parseRegDefault(ko), "C:\\Users\\u\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe");
  assert.equal(parseRegDefault("ERROR: The system was unable to find the specified registry key or value."), undefined);
});

test("chrome: expandPath expands %VAR% case-insensitively and ~", () => {
  assert.equal(expandPath("%ProgramFiles%\\x.exe", { PROGRAMFILES: "C:\\PF" }, "C:\\Users\\u"), "C:\\PF\\x.exe");
  assert.equal(expandPath("%Nope%\\x.exe", {}, "/h"), undefined);
  assert.equal(expandPath("~/Applications/A.app", {}, "/Users/u/"), "/Users/u/Applications/A.app");
});

test("chrome: discovery order on win32 — env override, registry HKCU/HKLM, then candidates", async () => {
  const env = { WWT_CHROME_PATH: "D:\\custom\\chrome.exe", ProgramFiles: "C:\\Program Files", "ProgramFiles(x86)": "C:\\Program Files (x86)", LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local" };
  const reg = async (key) => (key.startsWith("HKLM") ? "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" : undefined);
  const list = await chromeCandidates({ platform: "win32", env, home: "C:\\Users\\u", readRegistryDefault: reg });
  assert.equal(list[0], "D:\\custom\\chrome.exe");
  assert.equal(list[1], "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe");
  assert.ok(list.includes("C:\\Users\\u\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe"));
  const found = await findChromeExecutable({ platform: "win32", env: { ...env, WWT_CHROME_PATH: undefined }, readRegistryDefault: reg, exists: (p) => p.includes("AppData") });
  assert.equal(found, "C:\\Users\\u\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe");
  const edge = await chromeCandidates({ platform: "win32", browser: "edge", env, readRegistryDefault: async () => undefined });
  assert.ok(edge.some((p) => p.endsWith("msedge.exe")));
});

test("chrome: discovery on darwin — /Applications then ~/Applications", async () => {
  const list = await chromeCandidates({ platform: "darwin", env: {}, home: "/Users/u" });
  assert.deepEqual(list, [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Users/u/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ]);
  const found = await findChromeExecutable({ platform: "darwin", env: {}, home: "/Users/u", exists: (p) => p.startsWith("/Users/u") });
  assert.equal(found, list[1]);
  await assert.rejects(findChromeExecutable({ platform: "darwin", env: {}, home: "/Users/u", exists: () => false }), (e) => e.code === "CHROME_NOT_FOUND");
});

test("chrome: discovery on linux (dev/test only) — env override, install paths, then PATH commands", async () => {
  const env = { PATH: "/usr/local/bin:relative/bin:/opt/tools/bin" };
  const list = await chromeCandidates({ platform: "linux", env, home: "/home/u" });
  assert.deepEqual(list.slice(0, 5), ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/opt/google/chrome/chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"]);
  assert.ok(list.includes("/usr/local/bin/google-chrome"));
  assert.ok(list.includes("/opt/tools/bin/chromium-browser"));
  assert.ok(!list.some((p) => p.startsWith("relative")), "relative PATH entries are ignored");
  assert.ok(list.indexOf("/usr/bin/chromium") < list.indexOf("/usr/local/bin/google-chrome"), "fixed paths come first");
  const withOverride = await chromeCandidates({ platform: "linux", env: { ...env, WWT_CHROME_PATH: "/x/chrome" } });
  assert.equal(withOverride[0], "/x/chrome");
  assert.equal(await findChromeExecutable({ platform: "linux", env, exists: (p) => p === "/usr/bin/chromium" }), "/usr/bin/chromium");
  assert.equal(await findChromeExecutable({ platform: "linux", env, exists: (p) => p === "/opt/tools/bin/google-chrome-stable" }), "/opt/tools/bin/google-chrome-stable");
  await assert.rejects(findChromeExecutable({ platform: "linux", env: {}, exists: () => false }), (e) => e.code === "CHROME_NOT_FOUND" && /\/usr\/bin\/google-chrome/.test(e.message));
  const edge = await chromeCandidates({ platform: "linux", browser: "edge", env: {} });
  assert.ok(edge.includes("/usr/bin/microsoft-edge"));
  assert.ok(!edge.some((p) => /chrom/.test(p)));
});

test("chrome: profile lock — win32 lockfile busy, darwin SingletonLock host-pid", () => {
  const busy = Object.assign(new Error("busy"), { code: "EBUSY" });
  const missing = Object.assign(new Error("nope"), { code: "ENOENT" });
  assert.equal(checkProfileLock("C:\\p", { platform: "win32", probeOpen: () => { throw busy; } }).inUse, true);
  assert.equal(checkProfileLock("C:\\p", { platform: "win32", probeOpen: () => { throw missing; } }).inUse, false);
  assert.equal(checkProfileLock("C:\\p", { platform: "win32", probeOpen: () => {} }).inUse, false);
  const mac = (link, alive) => checkProfileLock("/p", { platform: "darwin", readlink: () => link, host: "mac1", alive: () => alive });
  assert.deepEqual(mac("mac1-4242", true), { inUse: true, pid: 4242, host: "mac1", lockPath: join("/p", "SingletonLock") });
  assert.equal(mac("mac1-4242", false).inUse, false);
  assert.equal(mac("other-host-17", false).inUse, true);
  assert.equal(checkProfileLock("/p", { platform: "darwin", readlink: () => { throw missing; } }).inUse, false);
});

test("chrome: launch over the pipe with the canonical flags; version; same instance on relaunch; close is expected", async () => {
  const { host, argsFile } = fakeHost();
  const dir = tempDir();
  const exits = [];
  host.onExit((i) => exits.push(i));
  try {
    const [a, b] = await Promise.all([host.launch({ id: "p1", userDataDir: dir }), host.launch({ id: "p1", userDataDir: dir })]);
    assert.equal(a, b, "concurrent launches share one instance");
    assert.equal(a.version, "157.0.0.1");
    assert.equal(a.transport, "pipe");
    assert.ok(a.pid > 0);
    assert.ok(a.mux instanceof CdpMuxImpl);
    assert.equal(host.get("p1"), a);
    const argv = JSON.parse(readFileSync(argsFile, "utf8"));
    assert.deepEqual(argv, buildChromeArgs({ userDataDir: dir, transport: "pipe" }));
    assert.ok(argv.includes("--remote-debugging-pipe"));
    for (const f of CHROME_FORBIDDEN_FLAGS) assert.ok(!argv.some((x) => x.split("=")[0] === f), f);
    assert.ok(!argv.includes("--enable-automation"));
    assert.equal(await host.launch({ id: "p1", userDataDir: dir }), a);
    const r = await a.mux.browserCall("Test.echo", { hi: 1 });
    assert.deepEqual(r, { echo: { hi: 1 } });
    await host.close("p1");
    assert.equal(host.get("p1"), undefined);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(exits.length, 1);
    assert.equal(exits[0].expected, true);
    assert.equal(exits[0].profileId, "p1");
  } finally {
    await host.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("chrome: abnormal exit is detected (expected=false) and pending work fails", async () => {
  const { host } = fakeHost({ FAKE_BROWSER_MODE: "crash", FAKE_BROWSER_CRASH_MS: "400" });
  const dir = tempDir();
  try {
    const exited = new Promise((resolve) => host.onExit(resolve));
    const inst = await host.launch({ id: "p2", userDataDir: dir });
    const disconnected = new Promise((resolve) => inst.mux.onDisconnect(resolve));
    const info = await exited;
    assert.equal(info.expected, false);
    assert.equal(info.code, 7);
    await disconnected;
    assert.equal(host.get("p2"), undefined);
    await assert.rejects(inst.mux.browserCall("Browser.getVersion"), /Browser connection closed/);
  } finally {
    await host.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("chrome: launch errors — PROFILE_IN_USE, LAUNCH_TIMEOUT, LAUNCH_FAILED, CHROME_NOT_FOUND", async () => {
  const dir = tempDir();
  try {
    const inUse = fakeHost({}, { checkLock: () => ({ inUse: true, lockPath: "x" }) }).host;
    await assert.rejects(inUse.launch({ id: "a", userDataDir: dir }), (e) => e.code === "PROFILE_IN_USE");

    const silent = fakeHost({ FAKE_BROWSER_MODE: "silent" }).host;
    await assert.rejects(silent.launch({ id: "b", userDataDir: dir }, { timeoutMs: 500 }), (e) => e.code === "LAUNCH_TIMEOUT");

    const exits = fakeHost({ FAKE_BROWSER_MODE: "exit" }).host;
    await assert.rejects(exits.launch({ id: "c", userDataDir: dir }, { timeoutMs: 5000 }), (e) => e.code === "LAUNCH_FAILED");

    const missing = new ChromeHostImpl({ findExecutable: () => findChromeExecutable({ platform: "darwin", env: {}, home: "/x", exists: () => false }) });
    await assert.rejects(missing.launch({ id: "d", userDataDir: dir }), (e) => e.code === "CHROME_NOT_FOUND");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("chrome: extra flags cannot smuggle forbidden ones", () => {
  assert.throws(() => new ChromeHostImpl({ extraArgs: ["--enable-automation"] }).launch && buildChromeArgs({ userDataDir: "x", extra: ["--enable-automation"] }), RangeError);
});

test("chrome: watchNoPages fires after the last page has been gone for graceMs", async () => {
  let deliver;
  const mux = new CdpMuxImpl({ send() {}, onMessage: (l) => ((deliver = l), () => {}) });
  let idle = 0;
  const stop = watchNoPages(mux, { graceMs: 30, onIdle: () => idle++ });
  deliver(JSON.stringify({ method: "Target.targetCreated", params: { targetInfo: { targetId: "T1", type: "page", url: "about:blank" } } }));
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(idle, 0);
  deliver(JSON.stringify({ method: "Target.targetDestroyed", params: { targetId: "T1" } }));
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(idle, 1);
  stop();
});

/** Child whose `exit` event never reaches listeners and whose exitCode stays null (Windows). */
function noExitEvent(child) {
  return new Proxy(child, {
    get(t, k) {
      if (k === "once" || k === "on" || k === "addListener") return (ev, fn) => (ev === "exit" ? t : t[k](ev, fn));
      if (k === "exitCode" || k === "signalCode") return null;
      const v = Reflect.get(t, k, t);
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
}

function noExitHost(env, extra = {}) {
  return new ChromeHostImpl({
    findExecutable: async () => "fake-chrome",
    spawn: (exe, args, transport) =>
      noExitEvent(
        spawn(process.execPath, [FAKE, ...args], {
          stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"],
          env: { ...process.env, ...env },
        }),
      ),
    closeGraceMs: 500,
    lockWaitMs: 300,
    ...extra,
  });
}

test("chrome: close() releases the entry even when Node never reports exit (browser exits by itself)", async () => {
  const host = noExitHost({});
  const dir = tempDir();
  const exits = [];
  host.onExit((i) => exits.push(i));
  const inst = await host.launch({ id: "nx", userDataDir: dir });
  const t0 = Date.now();
  await host.close("nx");
  assert.ok(Date.now() - t0 < 4000, `close took ${Date.now() - t0} ms`);
  assert.equal(host.get("nx"), undefined);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(exits.length, 1);
  assert.equal(exits[0].expected, true);
  const again = await host.launch({ id: "nx", userDataDir: dir });
  assert.notEqual(again.pid, inst.pid, "a new Chrome is launched");
  await host.close();
});

test("chrome: close() kills a browser that answers Browser.close but keeps running, with no exit event", async () => {
  const host = noExitHost({ FAKE_BROWSER_MODE: "stubborn" });
  const dir = tempDir();
  const inst = await host.launch({ id: "st", userDataDir: dir });
  const t0 = Date.now();
  await host.close("st");
  assert.ok(Date.now() - t0 < 5000, `close took ${Date.now() - t0} ms`);
  assert.equal(host.get("st"), undefined);
  let alive = true;
  try { process.kill(inst.pid, 0); } catch { alive = false; }
  assert.equal(alive, false, "our pid was killed");
});

test("chrome: a crash with no exit event is still detected (pipe closed, pid gone) as unexpected", async () => {
  const host = noExitHost({ FAKE_BROWSER_MODE: "crash", FAKE_BROWSER_CRASH_MS: "300" });
  const dir = tempDir();
  const exited = new Promise((r) => host.onExit(r));
  await host.launch({ id: "cr", userDataDir: dir });
  const info = await Promise.race([exited, new Promise((r) => setTimeout(() => r("timeout"), 8000))]);
  assert.notEqual(info, "timeout");
  assert.equal(info.expected, false);
  assert.equal(host.get("cr"), undefined);
});

test("chrome: launch waits (bounded) for a profile lock held by a closing Chrome, then fails clearly", async () => {
  const dir = tempDir();
  let calls = 0;
  const briefly = fakeHost({}, { checkLock: () => ({ inUse: ++calls < 3, lockPath: "x" }), lockWaitMs: 2000 }).host;
  const inst = await briefly.launch({ id: "lk", userDataDir: dir });
  assert.ok(inst.pid > 0);
  await briefly.close();
  const stuck = fakeHost({}, { checkLock: () => ({ inUse: true, lockPath: "x" }), lockWaitMs: 300 }).host;
  const t0 = Date.now();
  await assert.rejects(stuck.launch({ id: "lk2", userDataDir: dir }), (e) => e.code === "PROFILE_IN_USE" && /after waiting 300 ms/.test(e.message));
  assert.ok(Date.now() - t0 >= 300);
});

test("chrome: launch() during close() waits and starts a new Chrome; get() is empty while closing (idle-close race)", async () => {
  const host = noExitHost({ FAKE_BROWSER_MODE: "stubborn" });
  const dir = tempDir();
  const first = await host.launch({ id: "rc", userDataDir: dir });
  const closing = host.close("rc");
  assert.equal(host.get("rc"), undefined, "closing Chrome is not handed out");
  const next = await host.launch({ id: "rc", userDataDir: dir });
  await closing;
  assert.notEqual(next.pid, first.pid);
  assert.equal(host.get("rc"), next);
  const v = await next.mux.browserCall("Browser.getVersion");
  assert.ok(v.product);
  await host.close();
});

test("chrome: version check — verified majors are one constant; others warn", () => {
  assert.deepEqual([...CHROME_VERIFIED_MAJORS], [157, 158]);
  assert.equal(chromeMajor("158.0.8127.36"), 158);
  assert.equal(chromeMajor("HeadlessChrome/157.0.8103.78"), 157);
  assert.equal(chromeMajor("Google Chrome for Testing 153.0.8010.12"), 153);
  assert.equal(chromeMajor("garbage"), undefined);
  assert.deepEqual(checkChromeVersion("157.0.8103.79"), { major: 157, verified: true });
  assert.deepEqual(checkChromeVersion("158.0.8127.36"), { major: 158, verified: true });
  const old = checkChromeVersion("153.0.8010.12");
  assert.equal(old.verified, false);
  assert.match(old.warning, /153\.0\.8010\.12 is outside the verified versions \(157, 158\)/);
  assert.match(checkChromeVersion("159.0.1.2").warning, /outside/);
  assert.match(checkChromeVersion("").warning, /could not be read/);
  assert.equal(checkChromeVersion("160.0.0.0", [160]).verified, true);
});

test("chrome: launch warns once for an unverified Chrome version and still runs; no warning in range", async () => {
  const warnings = [];
  const onVersionWarning = (m, info) => warnings.push({ m, info });
  const dir = tempDir();
  const ok = fakeHost({}, { onVersionWarning }).host;
  await ok.launch({ id: "v1", userDataDir: dir });
  await ok.close();
  assert.equal(warnings.length, 0);
  const odd = fakeHost({ FAKE_BROWSER_PRODUCT: "Chrome/153.0.8010.12" }, { onVersionWarning }).host;
  const inst = await odd.launch({ id: "v2", userDataDir: dir });
  assert.equal(inst.version, "153.0.8010.12");
  assert.deepEqual(await inst.mux.browserCall("Test.echo", { a: 1 }), { echo: { a: 1 } }, "the launch continues");
  assert.equal(warnings.length, 1);
  assert.match(warnings[0].m, /^warning: Chrome 153\.0\.8010\.12 is outside the verified versions \(157, 158\)/);
  assert.deepEqual(warnings[0].info, { profileId: "v2", version: "153.0.8010.12", executable: "fake-chrome" });
  await odd.close();
});

test("chrome: version notices — every warning logged, each version queued once for the user", () => {
  const lines = [];
  const n = createVersionNotices((l) => lines.push(l));
  n.onVersionWarning("warning: A", { profileId: "default", version: "153.0.1" });
  n.onVersionWarning("warning: A", { profileId: "work", version: "153.0.1" });
  n.onVersionWarning("warning: B", { profileId: "default", version: "160.0.1" });
  assert.deepEqual(lines, ["chrome default: warning: A", "chrome work: warning: A", "chrome default: warning: B"]);
  assert.deepEqual(n.take(), ["warning: A", "warning: B"]);
  assert.deepEqual(n.take(), []);
  n.onVersionWarning("warning: A", { profileId: "default", version: "153.0.1" });
  assert.deepEqual(n.take(), [], "a relaunch of the same version is not shown again");
});

test("chrome: Edge discovery — WWT_CHROME_PATH, App Paths msedge.exe, Program Files and per-user install; macOS app bundles; Linux", async () => {
  const env = { ProgramFiles: "C:\\Program Files", "ProgramFiles(x86)": "C:\\Program Files (x86)", LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local" };
  const keys = [];
  const reg = async (key) => (keys.push(key), key.startsWith("HKLM") ? "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe" : undefined);
  const win = await chromeCandidates({ platform: "win32", browser: "edge", env, readRegistryDefault: reg });
  assert.ok(keys.every((k) => k.endsWith("App Paths\\msedge.exe")), keys.join(";"));
  assert.equal(win[0], "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe");
  assert.ok(win.includes("C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe"));
  assert.ok(win.includes("C:\\Users\\u\\AppData\\Local\\Microsoft\\Edge\\Application\\msedge.exe"));
  assert.ok(!win.some((p) => /chrome\.exe$/i.test(p)), "no Chrome paths for Edge");
  const override = await chromeCandidates({ platform: "win32", browser: "edge", env: { ...env, WWT_CHROME_PATH: "D:\\e\\msedge.exe" }, readRegistryDefault: async () => undefined });
  assert.equal(override[0], "D:\\e\\msedge.exe", "WWT_CHROME_PATH overrides for Edge too");
  const mac = await chromeCandidates({ platform: "darwin", browser: "edge", env: {}, home: "/Users/u" });
  assert.deepEqual(mac, ["/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge", "/Users/u/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"]);
  await assert.rejects(findChromeExecutable({ platform: "darwin", browser: "edge", env: {}, home: "/Users/u", exists: () => false }), (e) => e.code === "CHROME_NOT_FOUND" && /Microsoft Edge not found/.test(e.message));
  const linux = await chromeCandidates({ platform: "linux", browser: "edge", env: { PATH: "/usr/bin" } });
  assert.ok(linux.includes("/usr/bin/microsoft-edge") && linux.includes("/opt/microsoft/msedge/msedge"));
});

test("chrome: Edge version follows the Chromium major — Edg/158 is verified, the warning names Edge", async () => {
  assert.equal(chromeMajor("Edg/158.0.3179.54"), 158);
  assert.equal(checkChromeVersion("158.0.3179.54").verified, true);
  assert.match(checkChromeVersion("160.0.3200.1", undefined, "Microsoft Edge").warning, /^warning: Microsoft Edge 160\.0\.3200\.1 is outside/);
  const asked = [];
  const warnings = [];
  const dir = tempDir();
  const { host } = fakeHost({ FAKE_BROWSER_PRODUCT: "Edg/160.0.3200.1" }, { findExecutable: async (b) => (asked.push(b), "fake-edge"), onVersionWarning: (m) => warnings.push(m) });
  const inst = await host.launch({ id: "edge1", userDataDir: dir }, { browser: "edge" });
  assert.deepEqual(asked, ["edge"], "the browser family reaches discovery");
  assert.equal(inst.version, "160.0.3200.1");
  assert.match(warnings[0], /Microsoft Edge 160\.0\.3200\.1 is outside the verified versions/);
  await host.close();
});

test("chrome: exitPending is set from the lost connection until the exit listeners ran", async () => {
  // The pid answers "alive" for a while after the pipe closed (Windows reports the exit late).
  const born = Date.now();
  const host = noExitHost({ FAKE_BROWSER_MODE: "crash", FAKE_BROWSER_CRASH_MS: "200" }, { pidAlive: () => Date.now() - born < 700 });
  const dir = tempDir();
  const order = [];
  host.onExit(() => order.push("exit-listener"));
  await host.launch({ id: "lp", userDataDir: dir });
  assert.equal(host.exitPending(), undefined, "a healthy Chrome is not pending");
  await new Promise((r) => setTimeout(r, 400)); // pipe closed at ~200 ms, pid still "alive"
  const pending = host.exitPending();
  assert.ok(pending, "lost but not yet handled");
  await pending;
  order.push("pending-resolved");
  assert.deepEqual(order, ["exit-listener", "pending-resolved"], "resolves after the listeners ran");
  assert.equal(host.exitPending(), undefined);
});
