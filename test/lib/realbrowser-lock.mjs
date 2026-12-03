#!/usr/bin/env node
/**
 * Machine-wide "one real-Chrome test at a time" lock.
 *
 * The lock lives in a folder of its own, not in a worktree, so sessions in different worktrees share it:
 *   macOS    `~/Library/Application Support/btwin-test-locks/realbrowser.lock`
 *   Windows  `%LOCALAPPDATA%\btwin-test-locks\realbrowser.lock`
 *   Linux    `$XDG_STATE_HOME or ~/.local/state` + `/btwin-test-locks/realbrowser.lock`
 * (`BTWIN_LOCK_DIR` / `WWT_LOCK_DIR` overrides the folder). It used to be `<data root>/run/realbrowser.lock`,
 * which (a) followed `WWT_DATA_ROOT`, so a test that set a temporary data root before taking the lock got a lock of its
 * own that nobody else saw, and (b) sat in the `wwt-lite` folder the installer moves (`btwin upgrade`) and cleans up,
 * so the lock file could vanish under a holder and crash the waiters. The installer never touches `btwin-test-locks`.
 *
 * Transition (until every open branch has this file): a default acquire also takes the old lock
 * (`<app data>/wwt-lite/run/realbrowser.lock`, never following `WWT_DATA_ROOT`), so a session on an older copy of this
 * file and a session on this one still exclude each other. `legacy: false` or an explicit `path` / `dataRoot` /
 * folder override leaves the old one out.
 *
 * A vanished folder or lock file is survived: a waiter makes the folder again and goes on; a holder puts its lock file
 * back at the next heartbeat (and says so), or, when somebody took the lock meanwhile, says loudly that it lost it
 * (`lock.isHeld()` turns false).
 *
 * - Acquire = exclusive create (`wx`) of the lock file holding JSON owner info.
 * - Waiting: polls until `timeoutMs`, then throws `code = 'ELOCKTIMEOUT'`. While waiting it
 *   logs who holds the lock and for how long (first poll, then every `waitLogMs`).
 * - Heartbeat: a small helper process (forked, IPC channel) rewrites `heartbeatAt` every
 *   `heartbeatMs`, so a holder whose event loop is blocked (sync work, waiting on a child)
 *   still looks alive. When the holder dies the IPC channel closes and the helper removes
 *   the lock at once (if it still belongs to that holder).
 * - Reclaim (somebody else's lock is taken away) only when the owner is really gone:
 *     same host:  owner pid dead                                   → reclaim
 *                 owner pid alive, heartbeat fresh                 → never
 *                 owner pid alive, heartbeat stale, helper alive   → never
 *                 owner pid alive, heartbeat stale, helper dead    → only after `maxHoldMs`
 *                   since `acquiredAt` (covers pid reuse after a crash that also killed
 *                   the helper); logged loudly
 *     other host / unreadable file: heartbeat (or file mtime) older than `staleMs`
 *   Reclaiming is serialized by a short-lived `realbrowser.lock.reclaim` file.
 * - Upper bound: the holder logs a warning once it has held the lock for `warnAfterMs`
 *   and every 5 minutes after. `lock.isHeld()` turns false if the lock was taken away.
 *
 * API:
 *   const lock = await acquireRealBrowserLock({ owner: 'my-script', timeoutMs })
 *   ... run real Chrome ...
 *   await lock.release()
 *   await withRealBrowserLock({ owner }, async () => { ... })
 *
 * CLI: node test/lib/realbrowser-lock.mjs status | run <owner> -- <command...>
 */
import { fork, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, closeSync, existsSync, fstatSync, ftruncateSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import { homedir, hostname, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const DEFAULTS = {
  timeoutMs: 30 * 60_000,
  pollMs: 500,
  staleMs: 60_000,
  heartbeatMs: 5_000,
  maxHoldMs: 2 * 60 * 60_000,
  warnAfterMs: 20 * 60_000,
  waitLogMs: 60_000,
};

const LOCK_FOLDER = "btwin-test-locks";

/** Environment override of the lock folder (tests of tools that must not touch the real one). */
function lockDirOverride(env = process.env) {
  return env.BTWIN_LOCK_DIR || env.WWT_LOCK_DIR || undefined;
}

/** Folder of the machine-wide lock: independent of `WWT_DATA_ROOT` and of the installer's folders. */
export function defaultLockDir(env = process.env, platform = process.platform, home = homedir()) {
  const explicit = lockDirOverride(env);
  if (explicit) return explicit;
  if (platform === "win32") return join(env.LOCALAPPDATA || join(home, "AppData", "Local"), LOCK_FOLDER);
  if (platform === "darwin") return join(home, "Library", "Application Support", LOCK_FOLDER);
  return join(env.XDG_STATE_HOME || join(home, ".local", "state"), LOCK_FOLDER);
}

/** Same rule as @wwt/protocol paths.dataRoot of the first pre-release (kept dependency-free on purpose). */
export function defaultDataRoot(env = process.env, platform = process.platform, home = homedir()) {
  if (env.WWT_DATA_ROOT) return env.WWT_DATA_ROOT;
  if (platform === "win32") return join(env.LOCALAPPDATA || join(home, "AppData", "Local"), "wwt-lite");
  if (platform === "darwin") return join(home, "Library", "Application Support", "wwt-lite");
  return join(env.XDG_DATA_HOME || join(home, ".local", "share"), "wwt-lite");
}

/**
 * Absolute lock file path. Without `dataRoot`: the machine-wide lock in {@link defaultLockDir}. With `dataRoot`: that
 * folder's `run/realbrowser.lock` (the lock's own tests, and tests written before the lock moved that pass the app data root).
 */
export function realBrowserLockPath(dataRoot) {
  if (dataRoot !== undefined) return join(dataRoot, "run", "realbrowser.lock");
  return join(defaultLockDir(), "realbrowser.lock");
}

/** The lock's earlier place (app data folder `wwt-lite`, ignoring `WWT_DATA_ROOT`): the transition lock. */
export function legacyLockPath(env = process.env, platform = process.platform, home = homedir()) {
  return realBrowserLockPath(defaultDataRoot({ LOCALAPPDATA: env.LOCALAPPDATA, XDG_DATA_HOME: env.XDG_DATA_HOME }, platform, home));
}

function pidAlive(pid) {
  if (typeof pid !== "number" || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

function readOwner(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

/**
 * Updates the lock in place only if it still carries `token`. Read, check and
 * write all go through one file handle, so a lock that was released and
 * re-created by someone else in between is never overwritten (POSIX: the handle
 * points at the old, unlinked file; Windows: the new owner cannot create the
 * file while the handle is open and retries). Never recreates a deleted file.
 * @returns {"updated" | "not-mine" | "gone" | "busy"}
 */
function updateIfMine(path, token, mutate) {
  let fd;
  try {
    fd = openSync(path, "r+");
  } catch (error) {
    return error.code === "ENOENT" ? "gone" : "busy";
  }
  try {
    const size = fstatSync(fd).size;
    const buf = Buffer.alloc(Math.max(size, 0));
    readSync(fd, buf, 0, buf.length, 0);
    let current;
    try {
      current = JSON.parse(buf.toString("utf8"));
    } catch {
      return "busy";
    }
    if (current.token !== token) return "not-mine";
    mutate(current);
    const out = Buffer.from(JSON.stringify(current, null, 2));
    writeSync(fd, out, 0, out.length, 0);
    ftruncateSync(fd, out.length);
    return "updated";
  } catch {
    return "busy";
  } finally {
    closeSync(fd);
  }
}

/**
 * Decides whether a lock may be taken away from its owner.
 * @returns {{stale: boolean, reason: string}}
 */
export function judgeLock(owner, path, opts = {}) {
  const staleMs = opts.staleMs ?? DEFAULTS.staleMs;
  const maxHoldMs = opts.maxHoldMs ?? DEFAULTS.maxHoldMs;
  const now = opts.now ?? Date.now();
  if (!owner || typeof owner !== "object") {
    // Unreadable = being created/rewritten, or (Windows) briefly locked or pending deletion.
    // Only a file we can stat and that has not changed for staleMs counts as abandoned;
    // a failed stat is never treated as "old".
    let age;
    try {
      age = now - statSync(path).mtimeMs;
    } catch {
      return { stale: false, reason: "lock file not accessible right now" };
    }
    return age > staleMs ? { stale: true, reason: "unreadable lock file, not modified recently" } : { stale: false, reason: "lock file being written" };
  }
  const beatAge = now - (owner.heartbeatAt ?? owner.acquiredAt ?? 0);
  if (owner.host === hostname()) {
    if (!pidAlive(owner.pid)) return { stale: true, reason: `owner pid ${owner.pid} is gone` };
    if (beatAge <= staleMs) return { stale: false, reason: "owner alive, heartbeat fresh" };
    if (pidAlive(owner.helperPid)) return { stale: false, reason: "owner alive, heartbeat helper alive" };
    const held = now - (owner.acquiredAt ?? 0);
    if (held > maxHoldMs) {
      return { stale: true, reason: `pid ${owner.pid} alive but heartbeat ${Math.round(beatAge / 1000)}s old, helper gone and held ${Math.round(held / 60000)} min > maxHoldMs (pid reuse or stuck owner)` };
    }
    return { stale: false, reason: "owner pid alive (heartbeat stale, helper gone): not reclaimed before maxHoldMs" };
  }
  return beatAge > staleMs
    ? { stale: true, reason: `heartbeat ${Math.round(beatAge / 1000)}s old (other host)` }
    : { stale: false, reason: "other host, heartbeat fresh" };
}

/** Current holder info. */
export function lockStatus(options = {}) {
  const path = options.path ?? realBrowserLockPath(options.dataRoot);
  const owner = readOwner(path);
  if (!owner) return { path, held: false };
  const verdict = judgeLock(owner, path, options);
  return { path, held: true, owner, heldForMs: Date.now() - (owner.acquiredAt ?? Date.now()), stale: verdict.stale, reason: verdict.reason };
}

/** Whether a default acquire also takes the old lock (see the header). */
function wantsLegacy(options) {
  return options.path === undefined && options.dataRoot === undefined && options.legacy !== false && !lockDirOverride();
}

/** {@link lockStatus} of the machine-wide lock, with the transition lock when somebody holds it (`status` CLI). */
export function machineLockStatus(options = {}) {
  const status = lockStatus(options);
  if (!wantsLegacy(options)) return status;
  const legacy = lockStatus({ ...options, path: legacyLockPath() });
  return legacy.held ? { ...status, legacy } : status;
}

// Windows reports EPERM/EACCES/EBUSY when a file is being deleted or is opened by
// another process at the same moment (e.g. two waiters racing on .reclaim).
// These are transient: treat them like "someone else has it" and retry next poll.
// ENOENT: the lock's folder vanished (moved, cleaned up); the acquire loop makes it again.
const TRANSIENT = new Set(["EEXIST", "EPERM", "EACCES", "EBUSY", "ENOENT"]);

function tryCreate(path, info) {
  try {
    const fd = openSync(path, "wx");
    try {
      writeSync(fd, JSON.stringify(info, null, 2));
    } finally {
      closeSync(fd);
    }
    return true;
  } catch (error) {
    if (TRANSIENT.has(error.code)) return false;
    throw error;
  }
}

function removeQuietly(path) {
  try {
    rmSync(path, { force: true });
  } catch {}
}

/**
 * Removes the lock only if it carries `token`: move it aside first, then check
 * what was moved. If it turned out to be someone else's, put it back.
 */
function removeIfMine(path, token) {
  if (readOwner(path)?.token !== token) return false;
  const grave = `${path}.release-${randomUUID()}`;
  try {
    renameSync(path, grave);
  } catch {
    return false;
  }
  if (readOwner(grave)?.token === token) {
    removeQuietly(grave);
    return true;
  }
  try {
    if (!existsSync(path)) renameSync(grave, path);
    else removeQuietly(grave);
  } catch {}
  return false;
}

function tryReclaim(path, opts, log) {
  const guard = `${path}.reclaim`;
  // a crashed reclaimer leaves the guard behind; it is only ever held for a moment
  try {
    if (Date.now() - statSync(guard).mtimeMs > 10_000) removeQuietly(guard);
  } catch {}
  if (!tryCreate(guard, { pid: process.pid, at: Date.now() })) return false;
  try {
    const owner = readOwner(path);
    const verdict = judgeLock(owner, path, opts);
    if (!verdict.stale) return false;
    const grave = `${path}.stale-${randomUUID()}`;
    try {
      renameSync(path, grave);
    } catch (error) {
      if (error.code === "ENOENT") return true;
      if (TRANSIENT.has(error.code)) return false;
      throw error;
    }
    // Re-check what was actually moved: if it is a live lock (it changed between the
    // judgement and the rename), put it back.
    const moved = readOwner(grave);
    if (moved && (moved.token !== owner?.token || !judgeLock(moved, grave, opts).stale)) {
      try {
        if (!existsSync(path)) renameSync(grave, path);
      } catch {}
      return false;
    }
    removeQuietly(grave);
    log(`reclaimed real-browser lock from ${owner?.owner ?? "?"} (pid ${owner?.pid ?? "?"}): ${verdict.reason}`);
    return true;
  } finally {
    removeQuietly(guard);
  }
}

function startHeartbeatHelper(path, token, heartbeatMs) {
  try {
    const child = fork(SELF, ["__heartbeat", path, token, String(heartbeatMs)], {
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      windowsHide: true,
      execArgv: [],
    });
    child.unref();
    child.channel?.unref?.();
    child.on("error", () => {});
    return child;
  } catch {
    return undefined;
  }
}

/** Makes the lock's folder (private to this user: the CLI only trusts a `run/` that is the user's own). */
function ensureLockDir(dir) {
  if (existsSync(dir)) return;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    try {
      chmodSync(dir, 0o700);
    } catch {}
  }
}

/**
 * Waits for and takes ONE lock file.
 * @returns {Promise<{path: string, info: object, isHeld: () => boolean, release: () => Promise<void>}>}
 */
async function acquireOne(path, options, deadline, label = "") {
  const opts = { ...DEFAULTS, ...options };
  const log = options.log ?? (() => {});
  const what = `real-browser lock${label ? ` (${label})` : ""}`;
  const dir = dirname(path);
  ensureLockDir(dir);
  let user = "";
  try {
    user = userInfo().username;
  } catch {}
  const info = {
    owner: options.owner ?? "unknown",
    pid: process.pid,
    host: hostname(),
    user,
    cwd: process.cwd(),
    token: randomUUID(),
    acquiredAt: Date.now(),
    heartbeatAt: Date.now(),
  };
  let lastWaitLog = 0;
  for (;;) {
    ensureLockDir(dir); // the folder may vanish while we wait (installer move, clean-up): make it again, go on
    info.acquiredAt = Date.now();
    info.heartbeatAt = info.acquiredAt;
    if (tryCreate(path, info)) break;
    if (tryReclaim(path, opts, log)) continue;
    const holder = readOwner(path);
    if (Date.now() >= deadline) {
      const error = new Error(`timed out after ${opts.timeoutMs} ms waiting for ${path} (held by ${holder?.owner ?? "?"} pid ${holder?.pid ?? "?"})`);
      error.code = "ELOCKTIMEOUT";
      error.holder = holder;
      throw error;
    }
    if (Date.now() - lastWaitLog >= opts.waitLogMs) {
      const heldFor = holder?.acquiredAt ? `${Math.round((Date.now() - holder.acquiredAt) / 1000)}s` : "?";
      log(`waiting for ${what} held by ${holder?.owner ?? "?"} (pid ${holder?.pid ?? "?"}, held ${heldFor})`);
      lastWaitLog = Date.now();
    }
    await new Promise((r) => setTimeout(r, opts.pollMs));
  }

  let released = false;
  let lost = false;
  const mine = () => readOwner(path)?.token === info.token;
  const helper = options.helper === false ? undefined : startHeartbeatHelper(path, info.token, opts.heartbeatMs);
  if (helper?.pid) {
    info.helperPid = helper.pid;
    updateIfMine(path, info.token, (o) => {
      o.helperPid = helper.pid;
    });
  }
  const markLost = (why) => {
    if (lost || released) return;
    lost = true;
    log(`LOST the ${what} (${path}): ${why}. Another real-Chrome run may be going on now; stop and run again when the lock is free.`);
  };
  // In-process heartbeat as well (covers a helper that failed to start) + hold warnings.
  let nextWarn = info.acquiredAt + opts.warnAfterMs;
  const beat = setInterval(() => {
    const r = updateIfMine(path, info.token, (o) => (o.heartbeatAt = Date.now()));
    if (r === "not-mine") return markLost("it belongs to somebody else now");
    if (r === "gone" && !released && !lost) {
      // The file (or its whole folder) vanished under us: put it back unless somebody took the lock meanwhile.
      try {
        ensureLockDir(dir);
        info.heartbeatAt = Date.now();
        if (tryCreate(path, info)) log(`the ${what} file ${path} vanished (its folder was moved or deleted); put it back`);
        else markLost("its file vanished and somebody else took the lock before it was put back");
      } catch (error) {
        log(`the ${what} file ${path} vanished and could not be put back: ${error.message}`);
      }
      return;
    }
    if (Date.now() >= nextWarn) {
      log(`still holding the ${what} after ${Math.round((Date.now() - info.acquiredAt) / 60000)} min (owner ${info.owner}); release it when done`);
      nextWarn = Date.now() + 5 * 60_000;
    }
  }, opts.heartbeatMs);
  beat.unref();
  const releaseSync = () => {
    if (released) return;
    released = true;
    clearInterval(beat);
    if (helper) {
      try {
        helper.disconnect();
      } catch {}
    }
    removeIfMine(path, info.token);
    process.off("exit", releaseSync);
  };
  process.on("exit", releaseSync);
  return { path, info, isHeld: () => !released && !lost && mine(), release: async () => releaseSync() };
}

/**
 * Waits for and takes the lock (and, in the transition, the old lock too: see the header).
 * @param {{owner?: string, dataRoot?: string, path?: string, legacy?: boolean, timeoutMs?: number, pollMs?: number,
 *          staleMs?: number, heartbeatMs?: number, maxHoldMs?: number, warnAfterMs?: number,
 *          waitLogMs?: number, helper?: boolean, log?: (msg: string) => void}} options
 * @returns {Promise<{path: string, legacyPath?: string, info: object, isHeld: () => boolean, release: () => Promise<void>}>}
 */
export async function acquireRealBrowserLock(options = {}) {
  const timeoutMs = options.timeoutMs ?? DEFAULTS.timeoutMs;
  const deadline = Date.now() + timeoutMs;
  const path = options.path ?? realBrowserLockPath(options.dataRoot);
  const primary = await acquireOne(path, options, deadline);
  if (!wantsLegacy(options)) return primary;
  let second;
  try {
    second = await acquireOne(legacyLockPath(), options, deadline, "old place");
  } catch (error) {
    await primary.release();
    throw error;
  }
  return {
    path,
    legacyPath: second.path,
    info: primary.info,
    isHeld: () => primary.isHeld() && second.isHeld(),
    release: async () => {
      await second.release();
      await primary.release();
    },
  };
}

/** Runs `fn` while holding the lock. */
export async function withRealBrowserLock(options, fn) {
  const lock = await acquireRealBrowserLock(options);
  try {
    return await fn(lock);
  } finally {
    await lock.release();
  }
}

// ------------------------------------------------------------------ heartbeat helper
// Runs as a forked child. Keeps `heartbeatAt` fresh independent of the owner's event
// loop; when the owner exits (IPC disconnect) it removes the lock if it is still the owner's.
function runHeartbeatHelper([path, token, ms]) {
  const interval = Math.max(50, Number(ms) || DEFAULTS.heartbeatMs);
  const update = () => {
    const r = updateIfMine(path, token, (o) => {
      o.heartbeatAt = Date.now();
      o.helperPid = process.pid;
    });
    if (r === "not-mine") finish(false); // released and taken by someone else; a vanished file ("gone") is put back by the holder
  };
  const finish = (remove) => {
    clearInterval(timer);
    if (remove) removeIfMine(path, token);
    process.exit(0);
  };
  const timer = setInterval(update, interval);
  update();
  process.on("disconnect", () => finish(true));
}

// ------------------------------------------------------------------ CLI
const isMain = process.argv[1] && SELF === process.argv[1];
if (isMain) {
  const [cmd, ...args] = process.argv.slice(2);
  if (cmd === "__heartbeat") {
    runHeartbeatHelper(args);
  } else if (cmd === "status") {
    console.log(JSON.stringify(machineLockStatus(), null, 2));
  } else if (cmd === "run") {
    const sep = args.indexOf("--");
    const owner = sep > 0 ? args[0] : "cli";
    const command = sep >= 0 ? args.slice(sep + 1) : args;
    if (!command.length) {
      console.error("usage: realbrowser-lock.mjs run <owner> -- <command> [args...]");
      process.exit(2);
    }
    const code = await withRealBrowserLock({ owner, log: (m) => console.error(`[realbrowser-lock] ${m}`) }, () =>
      new Promise((resolve) => {
        const child = spawn(command[0], command.slice(1), { stdio: "inherit" });
        child.on("exit", (c) => resolve(c ?? 1));
        child.on("error", () => resolve(127));
      }),
    );
    process.exit(code);
  } else {
    console.log("usage: node test/lib/realbrowser-lock.mjs status | run <owner> -- <command...>");
  }
}
