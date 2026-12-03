import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";

import { acquireRealBrowserLock, defaultDataRoot, defaultLockDir, legacyLockPath, lockStatus, machineLockStatus, realBrowserLockPath, withRealBrowserLock } from "./realbrowser-lock.mjs";

function tempRoot(t) {
  const dir = mkdtempSync(join(tmpdir(), "wwt-lock-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("realbrowser-lock: path lives in the data root, not the worktree", () => {
  assert.equal(
    defaultDataRoot({ LOCALAPPDATA: "C:/Users/a/AppData/Local" }, "win32", "C:/Users/a").replace(/\\/g, "/"),
    "C:/Users/a/AppData/Local/wwt-lite",
  );
  assert.equal(defaultDataRoot({}, "darwin", "/Users/a").replace(/\\/g, "/"), "/Users/a/Library/Application Support/wwt-lite");
  assert.equal(defaultDataRoot({ WWT_DATA_ROOT: "/x" }, "darwin", "/Users/a"), "/x");
  assert.match(realBrowserLockPath("/d").replace(/\\/g, "/"), /\/d\/run\/realbrowser\.lock$/);
});

test("realbrowser-lock: exclusive, waits, then times out", async (t) => {
  const dataRoot = tempRoot(t);
  const first = await acquireRealBrowserLock({ dataRoot, owner: "first" });
  assert.equal(lockStatus({ dataRoot }).owner.owner, "first");
  await assert.rejects(acquireRealBrowserLock({ dataRoot, owner: "second", timeoutMs: 300, pollMs: 50 }), (e) => e.code === "ELOCKTIMEOUT");
  const waiting = acquireRealBrowserLock({ dataRoot, owner: "third", timeoutMs: 5000, pollMs: 20 });
  setTimeout(() => first.release(), 100);
  const third = await waiting;
  assert.equal(lockStatus({ dataRoot }).owner.owner, "third");
  await third.release();
  assert.equal(lockStatus({ dataRoot }).held, false);
});

test("realbrowser-lock: reclaims a lock whose owner process is dead", async (t) => {
  const dataRoot = tempRoot(t);
  const child = spawn(process.execPath, ["-e", "0"]);
  const deadPid = await new Promise((resolve) => child.on("exit", () => resolve(child.pid)));
  const path = realBrowserLockPath(dataRoot);
  mkdirSync(join(dataRoot, "run"), { recursive: true });
  writeFileSync(path, JSON.stringify({ owner: "ghost", pid: deadPid, host: hostname(), heartbeatAt: Date.now(), acquiredAt: Date.now() }));
  const lock = await acquireRealBrowserLock({ dataRoot, owner: "heir", timeoutMs: 2000, pollMs: 20 });
  assert.equal(lockStatus({ dataRoot }).owner.owner, "heir");
  await lock.release();
});

test("realbrowser-lock: reclaims a lock with an old heartbeat (other host / pid reuse)", async (t) => {
  const dataRoot = tempRoot(t);
  const path = realBrowserLockPath(dataRoot);
  mkdirSync(join(dataRoot, "run"), { recursive: true });
  writeFileSync(path, JSON.stringify({ owner: "remote", pid: 1, host: "elsewhere", heartbeatAt: Date.now() - 120_000 }));
  await withRealBrowserLock({ dataRoot, owner: "new", timeoutMs: 2000, pollMs: 20, staleMs: 60_000 }, async () => {
    assert.equal(lockStatus({ dataRoot }).owner.owner, "new");
  });
  assert.ok(!existsSync(path));
});

test("realbrowser-lock: a live holder is never reclaimed", async (t) => {
  const dataRoot = tempRoot(t);
  const holder = await acquireRealBrowserLock({ dataRoot, owner: "live", heartbeatMs: 20 });
  await assert.rejects(acquireRealBrowserLock({ dataRoot, owner: "x", timeoutMs: 300, pollMs: 20, staleMs: 2000 }), (e) => e.code === "ELOCKTIMEOUT");
  await holder.release();
});

// This test has no timing margin to tune: it only fails when two processes really hold
// the lock at once (or a waiter gives up after 30 s). Under CPU load it caught a real
// defect on Windows: a lock file that could be neither read nor stat-ed for a moment
// was judged infinitely old and reclaimed from a live owner (main code: 2/12 runs failed
// with all 16 cores busy; fixed code: 0/36). Keep it strict.
test("realbrowser-lock: many processes contend (with a stale lock to reclaim) without errors or overlap", async (t) => {
  const dataRoot = tempRoot(t);
  const path = realBrowserLockPath(dataRoot);
  mkdirSync(join(dataRoot, "run"), { recursive: true });
  writeFileSync(path, JSON.stringify({ owner: "stale", pid: 1, host: "elsewhere", heartbeatAt: Date.now() - 120_000 }));
  const lockUrl = new URL("./realbrowser-lock.mjs", import.meta.url).href;
  const log = join(dataRoot, "events.log");
  const worker = `
    import { appendFileSync } from "node:fs";
    const { withRealBrowserLock } = await import(${JSON.stringify(lockUrl)});
    for (let i = 0; i < 3; i++) {
      await withRealBrowserLock({ dataRoot: process.argv[1], owner: "w" + process.pid, timeoutMs: 30000, pollMs: 5 }, async () => {
        appendFileSync(process.argv[2], "in " + process.pid + String.fromCharCode(10));
        await new Promise((r) => setTimeout(r, 15));
        appendFileSync(process.argv[2], "out " + process.pid + String.fromCharCode(10));
      });
    }`;
  const runs = Array.from({ length: 6 }, () =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", worker, dataRoot, log], { stdio: ["ignore", "ignore", "pipe"] });
      let err = "";
      child.stderr.on("data", (c) => (err += c));
      child.on("exit", (code) => resolve({ code, err }));
    }),
  );
  const results = await Promise.all(runs);
  for (const r of results) assert.equal(r.code, 0, r.err);
  const lines = (await import("node:fs")).readFileSync(log, "utf8").trim().split("\n");
  assert.equal(lines.length, 6 * 3 * 2);
  for (let i = 0; i < lines.length; i += 2) {
    const [a, pa] = lines[i].split(" ");
    const [b, pb] = lines[i + 1].split(" ");
    assert.deepEqual([a, b, pa], ["in", "out", pb], `overlap at line ${i + 1}`);
  }
  assert.ok(!existsSync(path));
});

// Regression: waiters polling while a live holder keeps the
// lock race on `.reclaim`; Windows answered EPERM (file pending deletion) and the
// waiter threw instead of retrying. Not deterministic: it failed the old code in
// about half of the runs.
test("realbrowser-lock: waiters hammering .reclaim under a live holder never throw", async (t) => {
  const dataRoot = tempRoot(t);
  const lockUrl = new URL("./realbrowser-lock.mjs", import.meta.url).href;
  const holder = await acquireRealBrowserLock({ dataRoot, owner: "holder" });
  const waiter = `
    const { acquireRealBrowserLock } = await import(${JSON.stringify(lockUrl)});
    const lock = await acquireRealBrowserLock({ dataRoot: process.argv[1], owner: "w" + process.pid, timeoutMs: 20000, pollMs: 1 });
    await lock.release();`;
  const runs = Array.from({ length: 8 }, () =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", waiter, dataRoot], { stdio: ["ignore", "ignore", "pipe"] });
      let err = "";
      child.stderr.on("data", (c) => (err += c));
      child.on("exit", (code) => resolve({ code, err }));
    }),
  );
  setTimeout(() => holder.release(), 3000);
  for (const r of await Promise.all(runs)) assert.equal(r.code, 0, r.err);
});

// ---- live-owner protection (a live owner is never reclaimed as stale)

/** Starts a child that takes the lock, prints READY, then runs `afterAcquire` (module code). */
function holderProcess(dataRoot, afterAcquire, extra = "") {
  const lockUrl = new URL("./realbrowser-lock.mjs", import.meta.url).href;
  const code = `
    const { acquireRealBrowserLock } = await import(${JSON.stringify(lockUrl)});
    const lock = await acquireRealBrowserLock({ dataRoot: process.argv[1], owner: "child", heartbeatMs: 100 ${extra} });
    process.stdout.write("READY" + String.fromCharCode(10));
    ${afterAcquire}`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", code, dataRoot], { stdio: ["ignore", "pipe", "pipe"] });
  const ready = new Promise((resolve, reject) => {
    let out = "";
    child.stdout.on("data", (c) => {
      out += c;
      if (out.includes("READY")) resolve();
    });
    child.on("exit", (c) => reject(new Error("holder exited early " + c)));
  });
  return { child, ready };
}

test("realbrowser-lock: judgeLock never reclaims a live same-host owner before maxHoldMs", async (t) => {
  const { judgeLock } = await import("./realbrowser-lock.mjs");
  const now = Date.now();
  const base = { owner: "x", pid: process.pid, host: hostname(), acquiredAt: now - 10 * 60_000, heartbeatAt: now - 5 * 60_000 };
  assert.equal(judgeLock(base, "/nonexistent", { staleMs: 60_000, maxHoldMs: 60 * 60_000, now }).stale, false, "alive pid, stale heartbeat, no helper");
  assert.equal(judgeLock({ ...base, helperPid: process.pid }, "/nonexistent", { staleMs: 60_000, now }).stale, false, "helper alive");
  assert.equal(judgeLock({ ...base, acquiredAt: now - 3 * 60 * 60_000 }, "/nonexistent", { staleMs: 60_000, maxHoldMs: 2 * 60 * 60_000, now }).stale, true, "past maxHoldMs");
  assert.equal(judgeLock({ ...base, pid: 999999999 }, "/nonexistent", { now }).stale, true, "dead pid");
  assert.equal(judgeLock({ ...base, host: "elsewhere" }, "/nonexistent", { staleMs: 60_000, now }).stale, true, "other host, stale");
});

test("realbrowser-lock: an owner with a blocked event loop keeps the lock (helper heartbeat)", async (t) => {
  const dataRoot = tempRoot(t);
  // Block the owner's event loop for 2.5 s right after acquiring.
  const { child, ready } = holderProcess(dataRoot, "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2500); await lock.release();");
  t.after(() => child.kill());
  await ready;
  const before = lockStatus({ dataRoot }).owner.heartbeatAt;
  await assert.rejects(
    acquireRealBrowserLock({ dataRoot, owner: "thief", timeoutMs: 1500, pollMs: 20, staleMs: 400 }),
    (e) => e.code === "ELOCKTIMEOUT",
    "a live owner must not be reclaimed",
  );
  const during = lockStatus({ dataRoot });
  assert.equal(during.owner.owner, "child");
  assert.ok(during.owner.heartbeatAt > before, "helper kept the heartbeat moving while the owner was blocked");
  assert.ok(during.owner.helperPid, "helper pid recorded");
  await new Promise((r) => child.on("exit", r));
  const next = await acquireRealBrowserLock({ dataRoot, owner: "next", timeoutMs: 3000, pollMs: 20 });
  await next.release();
});

test("realbrowser-lock: a killed owner's lock is removed by its helper right away", async (t) => {
  const dataRoot = tempRoot(t);
  const { child, ready } = holderProcess(dataRoot, "setInterval(() => {}, 1000);");
  await ready;
  assert.equal(lockStatus({ dataRoot }).owner.owner, "child");
  const started = Date.now();
  child.kill("SIGKILL");
  const next = await acquireRealBrowserLock({ dataRoot, owner: "next", timeoutMs: 5000, pollMs: 20, staleMs: 60_000 });
  assert.ok(Date.now() - started < 5000);
  assert.ok(next.isHeld());
  await next.release();
  assert.equal(next.isHeld(), false);
});

test("realbrowser-lock: holder logs a warning after warnAfterMs", async (t) => {
  const dataRoot = tempRoot(t);
  const logs = [];
  const lock = await acquireRealBrowserLock({ dataRoot, owner: "slow", heartbeatMs: 20, warnAfterMs: 50, log: (m) => logs.push(m) });
  await new Promise((r) => setTimeout(r, 150));
  await lock.release();
  assert.ok(logs.some((m) => m.includes("still holding the real-browser lock")), logs.join("\n"));
});

test("realbrowser-lock: an unreadable lock whose mtime cannot be read is not stale", async () => {
  // Windows can fail both read and stat for a moment while the file is replaced or
  // pending deletion; that once made a waiter reclaim a live lock (overlap seen under load).
  const { judgeLock } = await import("./realbrowser-lock.mjs");
  assert.equal(judgeLock(undefined, join(tmpdir(), "wwt-no-such-lock-" + Date.now())).stale, false);
});

// ------------------------------------------------------------------ where the lock lives, and a vanished folder

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(cond, ms = 3000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(10)) if (cond()) return true;
  return cond();
}
/** Runs `fn` with this user's home, app data and lock overrides pointed at a temp folder (the real ones stay untouched). */
async function isolatedHome(t, fn) {
  const home = tempRoot(t);
  const keys = ["HOME", "USERPROFILE", "LOCALAPPDATA", "XDG_STATE_HOME", "XDG_DATA_HOME", "WWT_DATA_ROOT", "BTWIN_LOCK_DIR", "WWT_LOCK_DIR"];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  for (const k of ["WWT_DATA_ROOT", "BTWIN_LOCK_DIR", "WWT_LOCK_DIR", "XDG_STATE_HOME", "XDG_DATA_HOME"]) delete process.env[k];
  Object.assign(process.env, { HOME: home, USERPROFILE: home, LOCALAPPDATA: join(home, "AppData", "Local") });
  try {
    return await fn(home);
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

test("realbrowser-lock: the lock folder is its own and ignores WWT_DATA_ROOT and the installer's folders", () => {
  const norm = (p) => p.replace(/\\/g, "/");
  assert.equal(norm(defaultLockDir({}, "darwin", "/Users/a")), "/Users/a/Library/Application Support/btwin-test-locks");
  assert.equal(norm(defaultLockDir({ LOCALAPPDATA: "C:/Users/a/AppData/Local" }, "win32", "C:/Users/a")), "C:/Users/a/AppData/Local/btwin-test-locks");
  assert.equal(norm(defaultLockDir({ XDG_STATE_HOME: "/s" }, "linux", "/home/a")), "/s/btwin-test-locks");
  assert.equal(norm(defaultLockDir({}, "linux", "/home/a")), "/home/a/.local/state/btwin-test-locks");
  assert.equal(defaultLockDir({ BTWIN_LOCK_DIR: "/x" }, "darwin", "/Users/a"), "/x");
  assert.equal(defaultLockDir({ WWT_LOCK_DIR: "/y" }, "darwin", "/Users/a"), "/y");
  assert.equal(defaultLockDir({ WWT_DATA_ROOT: "/tmp/a-test-root" }, "darwin", "/Users/a").includes("a-test-root"), false, "a test's temporary data root does not move the lock");
  const before = realBrowserLockPath();
  const saved = process.env.WWT_DATA_ROOT;
  process.env.WWT_DATA_ROOT = join(tmpdir(), "a-test-root");
  try {
    assert.equal(realBrowserLockPath(), before, "set WWT_DATA_ROOT first, take the lock later: still the machine-wide lock");
  } finally {
    if (saved === undefined) delete process.env.WWT_DATA_ROOT;
    else process.env.WWT_DATA_ROOT = saved;
  }
  assert.equal(norm(legacyLockPath({ WWT_DATA_ROOT: "/x" }, "darwin", "/Users/a")), "/Users/a/Library/Application Support/wwt-lite/run/realbrowser.lock", "the old place never follows WWT_DATA_ROOT");
  assert.match(norm(realBrowserLockPath("/d")), /\/d\/run\/realbrowser\.lock$/, "an explicit data root keeps the old layout");
});

test("realbrowser-lock: a waiter survives the lock's folder being deleted while it waits", async (t) => {
  const dataRoot = tempRoot(t);
  const holder = await acquireRealBrowserLock({ dataRoot, owner: "holder", heartbeatMs: 20 });
  const waiter = acquireRealBrowserLock({ dataRoot, owner: "waiter", timeoutMs: 10_000, pollMs: 15 });
  await sleep(80);
  rmSync(join(dataRoot, "run"), { recursive: true, force: true });
  await sleep(250);
  await holder.release();
  const lock = await waiter; // used to reject with ENOENT as soon as the folder was gone
  assert.equal(lockStatus({ dataRoot }).owner.owner, "waiter");
  await lock.release();
  assert.equal(lockStatus({ dataRoot }).held, false);
});

test("realbrowser-lock: a holder puts its lock file back when the folder vanishes, and keeps the lock", async (t) => {
  const dataRoot = tempRoot(t);
  const logs = [];
  const holder = await acquireRealBrowserLock({ dataRoot, owner: "holder", heartbeatMs: 20, log: (m) => logs.push(m) });
  const token = holder.info.token;
  rmSync(join(dataRoot, "run"), { recursive: true, force: true });
  assert.ok(await until(() => existsSync(holder.path)), "the lock file is back");
  assert.equal(lockStatus({ dataRoot }).owner.token, token, "with the holder's own token");
  assert.equal(holder.isHeld(), true);
  assert.ok(logs.some((m) => /vanished.*put it back/.test(m)), logs.join("\n"));
  await assert.rejects(acquireRealBrowserLock({ dataRoot, owner: "other", timeoutMs: 200, pollMs: 20 }), (e) => e.code === "ELOCKTIMEOUT");
  await holder.release();
  assert.equal(lockStatus({ dataRoot }).held, false);
});

test("realbrowser-lock: a holder says loudly that it lost the lock when somebody took it while the file was missing", async (t) => {
  const dataRoot = tempRoot(t);
  const logs = [];
  const holder = await acquireRealBrowserLock({ dataRoot, owner: "holder", heartbeatMs: 40, helper: false, log: (m) => logs.push(m) });
  const path = holder.path;
  rmSync(join(dataRoot, "run"), { recursive: true, force: true });
  mkdirSync(join(dataRoot, "run"), { recursive: true });
  writeFileSync(path, JSON.stringify({ owner: "thief", pid: process.pid, host: hostname(), token: "someone-else", acquiredAt: Date.now(), heartbeatAt: Date.now() }));
  assert.equal(holder.isHeld(), false, "isHeld() is false as soon as the file is somebody else's");
  assert.ok(await until(() => logs.some((m) => /LOST the real-browser lock/.test(m))), logs.join("\n"));
  assert.equal(lockStatus({ dataRoot }).owner.owner, "thief", "the other holder's lock is left alone");
  await holder.release();
  assert.equal(lockStatus({ dataRoot }).owner.owner, "thief", "release() does not remove somebody else's lock");
});

test("realbrowser-lock: the old place is held too, so a copy of this file from before the lock moved and this one exclude each other", async (t) => {
  await isolatedHome(t, async (home) => {
    const lock = await acquireRealBrowserLock({ owner: "new copy", heartbeatMs: 50 });
    assert.ok(lock.path.startsWith(home) && lock.path.includes("btwin-test-locks"), lock.path);
    assert.ok(lock.legacyPath.startsWith(home) && lock.legacyPath.includes("wwt-lite"), lock.legacyPath);
    assert.equal(lock.isHeld(), true);
    assert.equal(machineLockStatus().held, true);
    assert.equal(machineLockStatus().legacy.held, true, "status shows the old place too");
    // an older copy only knows the old place
    await assert.rejects(acquireRealBrowserLock({ path: legacyLockPath(), owner: "old copy", timeoutMs: 250, pollMs: 25 }), (e) => e.code === "ELOCKTIMEOUT");
    await lock.release();
    assert.equal(existsSync(lock.path), false);
    assert.equal(existsSync(lock.legacyPath), false);

    // and the other way round: an older copy holds, this one waits (and gives its own lock back when it times out)
    const old = await acquireRealBrowserLock({ path: legacyLockPath(), owner: "old copy" });
    await assert.rejects(acquireRealBrowserLock({ owner: "new copy", timeoutMs: 250, pollMs: 25 }), (e) => e.code === "ELOCKTIMEOUT");
    assert.equal(lockStatus({ path: realBrowserLockPath() }).held, false, "the new place is free again after the timeout");
    await old.release();
    const again = await acquireRealBrowserLock({ owner: "new copy", timeoutMs: 1000 });
    await again.release();

    // `legacy: false` and an overridden folder leave the old place out
    const lone = await acquireRealBrowserLock({ owner: "lone", legacy: false });
    assert.equal(lone.legacyPath, undefined);
    assert.equal(existsSync(legacyLockPath()), false);
    await lone.release();
    process.env.BTWIN_LOCK_DIR = join(home, "elsewhere");
    const over = await acquireRealBrowserLock({ owner: "over" });
    assert.equal(over.path, join(home, "elsewhere", "realbrowser.lock"));
    assert.equal(over.legacyPath, undefined);
    await over.release();
  });
});
