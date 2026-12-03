#!/usr/bin/env node
/**
 * BrowserTwin install / uninstall logic for the unpacked bundle (and the base of the
 * Inno Setup / pkg flows). Standalone ESM: runs with the bundled Node
 * (`node/node(.exe) install/install.mjs install`).
 *
 * Rename (0.1.0-beta.2): the folders are `BrowserTwin`, the command `btwin` (plus the old name
 * `wwt-browser` as an alias: a link on macOS, a hard link or copy on Windows), the skill `btwin`.
 * An install of 0.1.0-beta.1 (`wwt-lite` folders) is moved on the first install of this version,
 * also when `wwt-lite`'s own `upgrade` runs this script with `--install-root <…>/wwt-lite`:
 * processes of the old install are stopped, the data root (dedicated Chrome profiles, sign-ins,
 * settings) is renamed in place, links / shortcuts / PATH / login item / skills are replaced, and
 * the old program folder is removed (on Windows later, if a running program still holds it).
 *
 * Every target is injectable so tests never touch the real user profile:
 *   --install-root <dir>   (default: %LOCALAPPDATA%\Programs\BrowserTwin | ~/Library/Application Support/BrowserTwin;
 *                          a folder named `wwt-lite` means its `BrowserTwin` sibling, and the old one is moved)
 *   --data-root <dir>      (default: %LOCALAPPDATA%\BrowserTwin | ~/Library/Application Support/BrowserTwin;
 *                          env BTWIN_DATA_ROOT / WWT_DATA_ROOT; `wwt-lite` handled like --install-root)
 *   --home <dir>           (default: the user's home; agent skill folders and ~/.local/bin live below it)
 *   --path-mode user|none  (default none: PATH is changed only with --add-path; `user` edits the user PATH)
 *   --skill-targets auto|agents,claude,codex|none   (or --no-skills; a re-install keeps the previous choice,
 *                          and `none` removes skill folders an earlier install made)
 *   --leave-program-files 1  (uninstall only: keep version folders, an installer removes them)
 *   --purge                (uninstall only: also delete the data root - dedicated Chrome profiles,
 *                          sign-ins, settings; asks to type "delete" on the terminal unless --yes)
 *   --yes                  (uninstall only: confirms --purge / retention=deleteOnUninstall without asking)
 *   --setup yes|no|ask     (run `btwin setup` as the last step; default ask on a terminal, else no)
 *   --menubar yes|no       (or --no-menubar) install the menu bar / tray app when the bundle has one
 *   --restart-menubar      a menu bar / tray app that ran from this install root before is started again on the
 *                          new version as the last step (one that was not running is started only when it opens at
 *                          login; the one that ran this install, `btwin upgrade` from its menu, restarts itself).
 *                          The daemon is not touched.
 *   --start-menubar        Windows: start the tray app as the last step (a tray app already running from this
 *                          install root is stopped first, so the new version shows). Not with --menubar no.
 *                          (default yes; a re-install keeps the previous choice)
 *   --update-base <url>    download location recorded in install.json for `btwin upgrade`
 *                          (set by the one-line install scripts; kept across re-installs)
 *   --updates on|off       off: `btwin upgrade` installs nothing (an app that ships the engine manages its version).
 *                          Recorded in install.json, kept across re-installs (default on)
 *
 * Uninstall removes only paths inside the install root / data root (checked after path
 * normalisation, links are never followed). On macOS both roots are the same folder: only the
 * program entries in it go (version folders, `current`, `install.json`, staging leftovers), the
 * data in it stays. Profiles are deleted only when asked for (`--purge`, or `"retention":
 * "deleteOnUninstall"` in `<data>/config.json`) AND confirmed (typed "delete", or `--yes`);
 * without the confirmation they are kept and the uninstall says how to delete them.
 *
 * @module
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, cpSync, createReadStream, createWriteStream, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, platform as osPlatform, tmpdir } from "node:os";
import { basename, delimiter, dirname, join, resolve, win32, posix } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

import { assertDeletable, existsNoFollow, isLink, removeTree, removeTreeRetry } from "./tree.mjs";

const FOLDER = "BrowserTwin";
/** Folder name of 0.1.0-beta.1. */
const LEGACY_FOLDER = "wwt-lite";
const CLI = "btwin";
/** Other names of the CLI executable (the 0.1.0-beta.1 command keeps working). */
const CLI_ALIASES = ["wwt-browser"];
const SKILL = "btwin";
/** Skill folder name of 0.1.0-beta.1 (removed when it is ours). */
const LEGACY_SKILL = "wwt-browser";
const STATE_FILE = "install.json";
const SKILL_MARKER = ".wwt-installed";
/** Menu bar app inside a version folder (only in bundles built with --with-menubar). */
const MENUBAR_APP = "BrowserTwin.app";
/** Menu bar app name of 0.1.0-beta.1 (its ~/Applications link is replaced). */
const LEGACY_MENUBAR_APP = "wwt-lite.app";

/** Tray app of a Windows bundle. The file name is unchanged by the rename. */
const MENUBAR_EXE_WIN = "wwt-lite-menubar.exe";

/** Login item of the menu bar app (apps/menubar/src/autostart.rs): new names, and those of 0.1.0-beta.1 (moved). */
const LAUNCH_AGENT_LABEL = "com.d2wolab.browsertwin.menubar";
const LEGACY_LAUNCH_AGENT_LABEL = "com.d2wolab.wwt-lite.menubar";
const RUN_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
const RUN_VALUE = "BrowserTwin";
const LEGACY_RUN_VALUE = "wwt-lite";

/**
 * Update locations that were official once: the releases repository before the installers moved to the
 * source repository (0.1.0-beta.9). An install that recorded one (0.1.0-beta.7 / beta.8 one-line installs)
 * forgets it, so `btwin upgrade` follows the official location again.
 */
export const RETIRED_UPDATE_BASES = ["https://github.com/d2wolab/wwt-lite-releases/releases/latest/download"];
const isRetiredBase = (b) => typeof b === "string" && RETIRED_UPDATE_BASES.includes(b.replace(/\/+$/, ""));

/** True when `dir`'s last part is one of our folder names (new or 0.1.0-beta.1). */
const isOurFolderName = (dir) => [FOLDER, LEGACY_FOLDER].map((n) => n.toLowerCase()).includes(basename(dir).toLowerCase());
/** The name `dir` carries (for assertDeletable), FOLDER when it is neither. */
const folderNameOf = (dir) => (basename(dir).toLowerCase() === LEGACY_FOLDER.toLowerCase() ? LEGACY_FOLDER : FOLDER);

/** @typedef {{ list(): string[], add(entry: string): void, remove(entry: string): void }} PathAdapter */

/** Per-user Start menu Programs folder (below the given home, so tests never touch the real one). */
function startMenuDir(o) {
  if (o.startMenuDir) return o.startMenuDir;
  const roaming = o.env.APPDATA && resolve(o.home).toLowerCase() === resolve(homedir()).toLowerCase() ? o.env.APPDATA : join(o.home, "AppData", "Roaming");
  return join(roaming, "Microsoft", "Windows", "Start Menu", "Programs");
}

/** Creates a .lnk with WScript.Shell (paths passed through the environment, not the command line). */
function createWindowsShortcut(lnk, targetPath) {
  mkdirSync(dirname(lnk), { recursive: true });
  const script = "$s=(New-Object -ComObject WScript.Shell).CreateShortcut($env:WWT_LNK);$s.TargetPath=$env:WWT_LNK_TARGET;$s.WorkingDirectory=(Split-Path -Parent $env:WWT_LNK_TARGET);$s.Description='BrowserTwin';$s.Save()";
  const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", windowsHide: true, env: { ...process.env, WWT_LNK: lnk, WWT_LNK_TARGET: targetPath } });
  if (r.status !== 0) throw new Error((r.stderr || r.stdout || "powershell failed").trim());
}

function defaults(env, platform, home) {
  const local = env.LOCALAPPDATA || join(home, "AppData", "Local");
  return {
    installRoot: platform === "win32" ? join(local, "Programs", FOLDER) : join(home, "Library", "Application Support", FOLDER),
    dataRoot: env.BTWIN_DATA_ROOT || env.WWT_DATA_ROOT || (platform === "win32" ? join(local, FOLDER) : join(home, "Library", "Application Support", FOLDER)),
  };
}

/**
 * New-name folder for `dir` plus the 0.1.0-beta.1 folder to move from: `…/wwt-lite` becomes
 * `…/BrowserTwin` (legacy `…/wwt-lite`), `…/BrowserTwin` keeps its `wwt-lite` sibling as the
 * legacy candidate; any other name has no legacy folder.
 */
export function withLegacyFolder(dir) {
  const name = basename(dir).toLowerCase();
  if (name === LEGACY_FOLDER.toLowerCase()) return { dir: join(dirname(dir), FOLDER), legacy: dir };
  if (name === FOLDER.toLowerCase()) return { dir, legacy: join(dirname(dir), LEGACY_FOLDER) };
  return { dir, legacy: undefined };
}

/** Resolves option defaults. */
export function resolveOptions(o = {}) {
  const env = o.env ?? process.env;
  const platform = o.platform ?? osPlatform();
  const home = resolve(o.home ?? homedir());
  const d = defaults(env, platform, home);
  const ir = withLegacyFolder(resolve(o.installRoot ?? d.installRoot));
  const dr = withLegacyFolder(resolve(o.dataRoot ?? d.dataRoot));
  return {
    platform,
    env,
    home,
    installRoot: ir.dir,
    dataRoot: dr.dir,
    /** 0.1.0-beta.1 folders to move from (may not exist). */
    legacyInstallRoot: ir.legacy,
    legacyDataRoot: dr.legacy,
    pathMode: o.pathMode ?? "none",
    skillTargets: o.skillTargets, // resolved in install(): given, else the previous install's, else auto
    setup: o.setup ?? "no",
    bundleDir: o.bundleDir ? resolve(o.bundleDir) : resolve(dirname(fileURLToPath(import.meta.url)), ".."),
    log: o.log ?? ((m) => console.log(m)),
    pathAdapter: o.pathAdapter,
    listProcesses: o.listProcesses,
    killProcess: o.killProcess,
    prompt: o.prompt,
    listProfileProcesses: o.listProfileProcesses,
    leaveProgramFiles: o.leaveProgramFiles === true,
    /** uninstall: also delete the data root (profiles); needs `yes` or `confirm()` too */
    purge: o.purge === true,
    yes: o.yes === true,
    confirm: o.confirm,
    menubar: o.menubar === "no" || o.menubar === false ? "no" : o.menubar === "yes" || o.menubar === true ? "yes" : undefined,
    updateBase: o.updateBase || undefined,
    /** Windows: start the tray app at the end of install (`--start-menubar`). */
    startMenubar: o.startMenubar === true,
    /** Start again a tray app that ran before the install (`--restart-menubar`). */
    restartMenubar: o.restartMenubar === true,
    /** Processes with their parent: `{ pid, ppid, exe }` (replaceable in tests). */
    listProcessTree: o.listProcessTree,
    /** macOS: opens an app bundle (replaceable in tests). */
    openApp: o.openApp,
    /** Whether a process still runs (replaceable in tests). */
    isAlive: o.isAlive,
    /** This process (tests: the pid whose parents are "the app that ran this install"). */
    selfPid: o.selfPid ?? process.pid,
    /** Starts a program detached (replaceable in tests). */
    startProcess: o.startProcess,
    /** Renames the version folder being replaced (tests: a rename that fails as on Windows). */
    renameDir: o.renameDir,
    /** Where `current` points, lower case (tests). */
    currentTarget: o.currentTarget,
    /** Deletes a replaced version folder (tests: a delete that fails as on Windows). */
    removeOld: o.removeOld,
    /** Creates the `current` link (tests). */
    makeLink: o.makeLink,
    createShortcut: o.createShortcut,
    startMenuDir: o.startMenuDir,
    registry: o.registry,
    launchAgentsDir: o.launchAgentsDir,
    sleep: o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
  };
}

/* ----------------------------- bundle verification ----------------------------- */

function sha256(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

/** Files below `dir` (relative, `/`-separated); links are entries, never followed. */
function bundleFiles(dir) {
  const out = [];
  const walk = (d) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      const st = lstatSync(p);
      if (st.isDirectory() && !st.isSymbolicLink()) walk(p);
      else out.push(p.slice(dir.length + 1).split(/[\\/]/).join("/"));
    }
  };
  walk(dir);
  return out;
}

/**
 * Reads and verifies `wwt-bundle.json` against the files. Returns the manifest.
 * Every file of the folder must be listed with its SHA-256 (an unlisted file is refused, so nothing
 * can be added next to a valid manifest), the list must not be empty, and paths stay inside the folder.
 * The manifest itself is trusted because the archive it came in matched a signed SHA256SUMS.
 */
export function verifyBundle(bundleDir) {
  const manifestFile = join(bundleDir, "wwt-bundle.json");
  if (!existsSync(manifestFile)) throw new Error(`not a BrowserTwin bundle (no wwt-bundle.json in ${bundleDir})`);
  const manifest = JSON.parse(readFileSync(manifestFile, "utf8"));
  if (manifest.product !== FOLDER && manifest.product !== LEGACY_FOLDER) throw new Error("wwt-bundle.json is not for BrowserTwin");
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) throw new Error("wwt-bundle.json lists no files");
  const listed = new Set();
  for (const f of manifest.files) {
    if (typeof f?.path !== "string" || !/^[0-9a-f]{64}$/.test(f.sha256 ?? "")) throw new Error("wwt-bundle.json has a bad file entry");
    const parts = f.path.split("/");
    if (f.path.startsWith("/") || /^[A-Za-z]:/.test(f.path) || parts.some((x) => x === ".." || x === "" || x === ".") || f.path.includes("\\")) throw new Error(`bundle file path leaves the bundle: ${f.path}`);
    const p = join(bundleDir, ...parts);
    if (!existsSync(p)) throw new Error(`bundle file missing: ${f.path}`);
    if (sha256(p) !== f.sha256) throw new Error(`bundle file changed (hash mismatch): ${f.path}`);
    listed.add(f.path);
  }
  // the CLI's second name is made by the installer itself (always replaced from the main binary)
  const aliases = new Set(CLI_ALIASES.flatMap((a) => [a, `${a}.exe`]));
  const extra = bundleFiles(bundleDir).filter((rel) => rel !== "wwt-bundle.json" && !listed.has(rel) && !aliases.has(rel));
  if (extra.length) throw new Error(`bundle has files that wwt-bundle.json does not list: ${extra.slice(0, 3).join(", ")}${extra.length > 3 ? ", ..." : ""}`);
  return manifest;
}

/* --------------------------------- PATH adapters --------------------------------- */

/** PATH adapter that only records (tests, `--path-mode none`). */
export function memoryPathAdapter(initial = []) {
  const entries = [...initial];
  return {
    entries,
    list: () => [...entries],
    add(e) {
      if (!entries.includes(e)) entries.push(e);
    },
    remove(e) {
      const i = entries.indexOf(e);
      if (i !== -1) entries.splice(i, 1);
    },
  };
}

/**
 * Windows user PATH through PowerShell's `[Environment]` API (broadcasts the change, no 1024-char
 * limit). NOT executed by the verification on the development PC.
 */
export function windowsUserPathAdapter(env = process.env) {
  const ps = (script, extra = {}) => {
    const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", env: { ...env, ...extra }, windowsHide: true });
    if (r.status !== 0) throw new Error(`powershell failed: ${r.stderr || r.stdout}`);
    return r.stdout.trim();
  };
  const read = () => ps("[Environment]::GetEnvironmentVariable('Path','User')").split(";").filter(Boolean);
  const write = (list) => ps("[Environment]::SetEnvironmentVariable('Path',$env:WWT_NEW_PATH,'User')", { WWT_NEW_PATH: list.join(";") });
  return {
    list: read,
    add(e) {
      const cur = read();
      if (!cur.some((x) => x.toLowerCase() === e.toLowerCase())) write([...cur, e]);
    },
    remove(e) {
      const cur = read();
      const next = cur.filter((x) => x.toLowerCase() !== e.toLowerCase());
      if (next.length !== cur.length) write(next);
    },
  };
}

function pathAdapterFor(o, prev) {
  if (o.pathAdapter) return o.pathAdapter;
  // `user`, or an earlier install put its folder on the PATH (an upgrade must move that entry)
  if ((o.pathMode === "user" || prev?.pathEntry) && o.platform === "win32") return windowsUserPathAdapter(o.env);
  return undefined; // macOS: the bin link is the PATH entry (~/.local/bin); we only report
}

/* ------------------------------- agent skill folders ------------------------------- */

const AGENT_SKILL_PARENTS = {
  agents: (home) => join(home, ".agents", "skills"),
  claude: (home) => join(home, ".claude", "skills"),
  codex: (home) => join(home, ".codex", "skills"),
};

/** Skill destinations for the option (`auto` = agents always; claude/codex only when their folder exists). */
export function skillDestinations(o) {
  const spec = o.skillTargets ?? "auto";
  if (spec === "none") return [];
  let names;
  if (spec === "auto") {
    names = ["agents"];
    if (existsSync(join(o.home, ".claude"))) names.push("claude");
    if (existsSync(join(o.home, ".codex"))) names.push("codex");
  } else {
    names = String(spec).split(",").map((s) => s.trim()).filter(Boolean);
  }
  return names.map((n) => {
    if (!AGENT_SKILL_PARENTS[n]) throw new Error(`unknown skill target ${n} (agents, claude, codex)`);
    return { name: n, parent: AGENT_SKILL_PARENTS[n](o.home), dir: join(AGENT_SKILL_PARENTS[n](o.home), SKILL) };
  });
}

/* ---------------------------------- install ---------------------------------- */

function copyBundle(bundleDir, dest, { skipMenubar = false } = {}) {
  mkdirSync(dest, { recursive: true });
  const menubarDir = resolve(bundleDir, "menubar");
  cpSync(bundleDir, dest, {
    recursive: true,
    dereference: false,
    filter: (src) => !lstatSync(src).isSymbolicLink() && !(skipMenubar && resolve(src) === menubarDir),
  });
}

function readState(installRoot) {
  try {
    return JSON.parse(readFileSync(join(installRoot, STATE_FILE), "utf8"));
  } catch {
    return null;
  }
}

function pointCurrent(installRoot, versionDir, platform, makeLink = symlinkSync) {
  const link = join(installRoot, "current");
  const type = platform === "win32" ? "junction" : "dir";
  let before = null;
  if (existsNoFollow(link)) {
    assertDeletable(link, installRoot, { expectName: folderNameOf(installRoot) });
    if (!isLink(link)) throw new Error(`${link} exists and is not a link; refusing to replace`);
    try {
      before = readlinkSync(link);
    } catch {
      before = null;
    }
    // already there (the same version again): left as it is, so it never points at nothing
    if (before && resolve(installRoot, before).toLowerCase().replace(/[\\/]+$/, "") === resolve(versionDir).toLowerCase()) return link;
    removeTree(link, platform); // a link is removed as a link (junction: rmdir of the link itself)
  }
  try {
    makeLink(versionDir, link, type);
  } catch (e) {
    if (before && !existsNoFollow(link)) {
      try {
        makeLink(before, link, type);
      } catch {
        // nothing more to do; the error below says what failed
      }
    }
    throw e;
  }
  return link;
}

/** Deletes a replaced `<version>.old-<pid>` folder; a failure only warns (the next install tries again). */
function removeOldVersionDir(o, dir) {
  try {
    (o.removeOld ?? ((d) => removeTree(d, o.platform)))(dir);
  } catch (e) {
    o.log(`warning: could not delete the replaced folder ${dir} (${e.code ?? e.message}); it is deleted at the next install`);
  }
}

/** Replaced `<version>.old-<pid>` folders an earlier install could not delete. */
function removeLeftoverOldDirs(o) {
  let names = [];
  try {
    names = readdirSync(o.installRoot);
  } catch {
    return;
  }
  for (const name of names) if (/\.old-\d+$/.test(name)) removeOldVersionDir(o, join(o.installRoot, name));
}

/* ------------------------- move a 0.1.0-beta.1 install ------------------------- */

function sameDir(a, b) {
  return !!a && !!b && resolve(a).toLowerCase() === resolve(b).toLowerCase();
}

/** renameSync with retries: on Windows a just-stopped Chrome or daemon can hold files for a moment. */
async function renameRetry(from, to, o, tries = 20) {
  for (let i = 0; ; i += 1) {
    try {
      renameSync(from, to);
      return;
    } catch (e) {
      if (i >= tries - 1 || !["EBUSY", "EPERM", "EACCES", "ENOTEMPTY"].includes(e?.code)) throw e;
      await o.sleep(250);
    }
  }
}

/**
 * Stops what runs from the old install (daemon, menu bar app, worker) and the dedicated Chrome of its
 * profiles, then waits until they are gone. The process that started us (0.1.0-beta.1's `upgrade`
 * runs this script) is left alone.
 */
async function stopLegacyProcesses(o) {
  const list = () => {
    const inside = o.legacyInstallRoot && existsNoFollow(o.legacyInstallRoot) ? (o.listProcesses ?? ((root) => listProcessesInside(root, o.platform)))(o.legacyInstallRoot) : [];
    const profile = o.legacyDataRoot && existsNoFollow(o.legacyDataRoot) ? (o.listProfileProcesses ?? ((root) => listProfileProcesses(root, o.platform)))(o.legacyDataRoot) : [];
    const seen = new Set();
    return [...inside, ...profile].filter((p) => p.pid !== process.pid && p.pid !== process.ppid && !seen.has(p.pid) && seen.add(p.pid));
  };
  const kill = o.killProcess ?? ((pid) => process.kill(pid));
  let running = list();
  for (const p of running) {
    try {
      kill(p.pid);
      o.log(`stopped ${basename(p.exe)} (${p.pid}) of the old install`);
    } catch (e) {
      o.log(`could not stop process ${p.pid}: ${e.message}`);
    }
  }
  for (let i = 0; running.length > 0 && i < 40; i += 1) {
    await o.sleep(250);
    running = list();
  }
  if (running.length > 0) o.log(`still running: ${running.map((p) => p.pid).join(", ")} (the move may fail; close them and install again)`);
}

/**
 * A `run` folder that holds nothing but the test tools' real-Chrome lock (`realbrowser.lock` and its helper files). Such a folder is not a 0.1.0-beta.1 install: it is neither moved nor cleaned up, so a lock a running
 * test holds does not vanish under it.
 */
function isLockOnlyRun(dir) {
  try {
    const names = readdirSync(dir);
    return names.length > 0 && names.every((n) => /^realbrowser\.lock(\.|$)/.test(n));
  } catch {
    return false;
  }
}

/**
 * Moves the 0.1.0-beta.1 folders to the new names (`o`: resolved options). Returns what happened (recorded in install.json):
 * `{ from: {installRoot, dataRoot}, dataMoved, installMoved, leftover }`, or undefined when there was
 * nothing to move. The data root (profiles = sign-ins, settings, logs) is renamed as a whole, never
 * copied or merged: if the new data root already exists, the old one is left in place and reported.
 */
export async function migrateLegacy(o) {
  const oldInstall = o.legacyInstallRoot && existsNoFollow(o.legacyInstallRoot) && !isLink(o.legacyInstallRoot) ? o.legacyInstallRoot : undefined;
  const oldData = o.legacyDataRoot && existsNoFollow(o.legacyDataRoot) && !isLink(o.legacyDataRoot) ? o.legacyDataRoot : undefined;
  if (!oldInstall && !oldData) return undefined;
  // only a folder an earlier wwt-lite made: install.json, a `current` link, or a profiles folder
  const ours = (dir) => !!dir && (existsSync(join(dir, STATE_FILE)) || existsNoFollow(join(dir, "current")) || existsSync(join(dir, "profiles")) || (existsSync(join(dir, "run")) && !isLockOnlyRun(join(dir, "run"))));
  if (!ours(oldInstall) && !ours(oldData)) return undefined;
  const result = { from: { installRoot: oldInstall ?? null, dataRoot: oldData ?? null }, dataMoved: false, installMoved: false, leftover: [] };
  // the notice only when something is moved: an old folder kept next to an existing new one is no move, and this line
  // came first in every later install's output (a refused `upgrade --force` once read "installer failed: moving …")
  const willMove = (!!oldData && !existsNoFollow(o.dataRoot)) || (!!oldInstall && !sameDir(oldInstall, oldData) && !existsNoFollow(o.installRoot));
  if (willMove) o.log(`moving the ${LEGACY_FOLDER} install to ${FOLDER}`);
  await stopLegacyProcesses(o);

  // data first (macOS: the install root is the same folder and moves with it)
  if (oldData) {
    if (existsNoFollow(o.dataRoot)) {
      o.log(`kept ${oldData}: ${o.dataRoot} already exists (not merged)`);
      result.leftover.push(oldData);
    } else {
      mkdirSync(dirname(o.dataRoot), { recursive: true });
      await renameRetry(oldData, o.dataRoot, o);
      result.dataMoved = true;
      o.log(`moved data and profiles: ${oldData} -> ${o.dataRoot}`);
    }
  }
  if (oldInstall && !sameDir(oldInstall, oldData) && existsNoFollow(oldInstall)) {
    if (!existsNoFollow(o.installRoot)) {
      try {
        mkdirSync(dirname(o.installRoot), { recursive: true });
        await renameRetry(oldInstall, o.installRoot, o, 4);
        result.installMoved = true;
        o.log(`moved program files: ${oldInstall} -> ${o.installRoot}`);
      } catch (e) {
        // Windows: 0.1.0-beta.1's CLI runs from there during its `upgrade`. Install fresh; the old
        // folder goes after the install (or on the next install / uninstall).
        o.log(`program files stay in ${oldInstall} for now (${e.code ?? e.message}); a fresh copy goes to ${o.installRoot}`);
      }
    }
  } else if (oldInstall && sameDir(oldInstall, oldData)) result.installMoved = result.dataMoved;
  return result;
}

/** Removes the old program folder (best effort); returns true when it is gone. */
async function removeLegacyProgramFolder(dir, o) {
  if (!dir || !existsNoFollow(dir) || isLink(dir)) return true;
  if (basename(dir).toLowerCase() !== LEGACY_FOLDER.toLowerCase()) return false;
  try {
    let keptLock = false;
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (name === "run" && isLockOnlyRun(p)) {
        keptLock = true; // a running test's lock: left where it is
        continue;
      }
      assertDeletable(p, dir, { expectName: LEGACY_FOLDER, platform: o.platform });
      removeTree(p, o.platform);
    }
    if (keptLock) {
      o.log(`cleaned the old program folder ${dir}; ${join(dir, "run")} stays (it holds only a test lock)`);
      return true;
    }
    rmdirSync(dir);
    o.log(`removed the old program folder ${dir}`);
    return true;
  } catch (e) {
    o.log(`the old program folder ${dir} is still in use (${e.code ?? e.message}); it is removed on the next install or uninstall`);
    return false;
  }
}

/** Windows login item values under the Run key (reg.exe; injectable as `o.registry`). */
function windowsRegistry() {
  const reg = (args) => spawnSync("reg.exe", args, { encoding: "utf8", windowsHide: true });
  return {
    get(name) {
      const r = reg(["query", RUN_KEY, "/v", name]);
      if (r.status !== 0) return undefined;
      const m = /REG_SZ\s+(.*)$/m.exec(r.stdout);
      return m ? m[1].trim() : undefined;
    },
    set(name, value) {
      const r = reg(["add", RUN_KEY, "/v", name, "/t", "REG_SZ", "/d", value, "/f"]);
      if (r.status !== 0) throw new Error((r.stderr || r.stdout || "reg.exe failed").trim());
    },
    remove(name) {
      reg(["delete", RUN_KEY, "/v", name, "/f"]);
    },
  };
}

/** LaunchAgent text, the same as apps/menubar/src/autostart.rs `plist`. */
export function launchAgentPlist(args) {
  const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const items = args.map((a) => `    <string>${esc(a)}</string>\n`).join("");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n<dict>\n  <key>Label</key>\n  <string>${LAUNCH_AGENT_LABEL}</string>\n  <key>ProgramArguments</key>\n  <array>\n${items}  </array>\n  <key>RunAtLoad</key>\n  <true/>\n  <key>ProcessType</key>\n  <string>Interactive</string>\n</dict>\n</plist>\n`;
}

/**
 * The menu bar app's login item, if the user turned it on (under the new name or the 0.1.0-beta.1
 * name): point it at this install's app, under the new name; the old entry is removed. Nothing is
 * turned on that was off. Returns whether the login item now starts this install's app (then an upgrade
 * starts the tray app even when it was not running, see restartTrays).
 */
export function refreshLoginItem(o, { appLink, trayExe }) {
  if (o.platform === "darwin" && appLink) {
    const dir = o.launchAgentsDir ?? join(o.home, "Library", "LaunchAgents");
    const file = join(dir, `${LAUNCH_AGENT_LABEL}.plist`);
    const legacy = join(dir, `${LEGACY_LAUNCH_AGENT_LABEL}.plist`);
    const hadLegacy = existsNoFollow(legacy);
    if (!existsSync(file) && !hadLegacy) return false;
    const next = launchAgentPlist(["/usr/bin/open", "-a", appLink]);
    if (!existsSync(file) || readFileSync(file, "utf8") !== next) {
      writeFileSync(file, next);
      o.log(`login item: ${LAUNCH_AGENT_LABEL} opens ${appLink}`);
    }
    if (hadLegacy) {
      unlinkSync(legacy);
      o.log(`login item: removed the old ${LEGACY_LAUNCH_AGENT_LABEL}`);
    }
    return true;
  } else if (o.platform === "win32" && trayExe) {
    const reg = o.registry ?? windowsRegistry();
    const cur = reg.get(RUN_VALUE);
    const old = reg.get(LEGACY_RUN_VALUE);
    if (cur === undefined && old === undefined) return false;
    // Only a login item of THIS install (or of the 0.1.0-beta.1 folders it moved from) is ours to move. One that
    // starts another copy (a second install in another folder, a development build) is left as it is: a test
    // install in a temp folder would otherwise take over the login item of the real install and leave it
    // pointing at a deleted folder.
    const roots = [o.installRoot, o.legacyInstallRoot].filter(Boolean).map((r) => win32.resolve(r).toLowerCase() + win32.sep);
    const path = (v) => win32.resolve(v.replace(/^"|"$/g, ""));
    const under = (v, dir) => path(v).toLowerCase().startsWith(win32.resolve(dir).toLowerCase() + win32.sep);
    // A stale item is fixed too (e.g. the Run value pointed at %TEMP%\wwt19-menubar-before.exe, a tray copy an
    // old test had started from the temp folder): one in the temp folder, or one whose program is gone. Only an
    // install outside the temp folder does that, so a test install never takes it over.
    const temp = o.tempDir ?? tmpdir();
    const exists = o.exists ?? existsSync;
    const stale = (v) => !under(trayExe, temp) && (under(v, temp) || !exists(path(v)));
    const ours = (v) => v !== undefined && (roots.some((r) => path(v).toLowerCase().startsWith(r)) || stale(v));
    if (!ours(cur) && !ours(old)) {
      o.log(`login item: left as it is (it starts another copy: ${cur ?? old})`);
      return false;
    }
    const value = `"${trayExe}"`;
    if (cur !== value) {
      reg.set(RUN_VALUE, value);
      o.log(`login item: ${RUN_VALUE} starts ${trayExe}`);
    }
    if (old !== undefined) {
      reg.remove(LEGACY_RUN_VALUE);
      o.log(`login item: removed the old ${LEGACY_RUN_VALUE} value`);
    }
    return true;
  }
  return false;
}

/** Creates `<dir>/<alias>` for the CLI: a relative link (macOS), else a hard link, else a copy. */
function createCliAliases(dir, platform) {
  const exe = platform === "win32" ? ".exe" : "";
  const main = join(dir, CLI + exe);
  if (!existsSync(main)) return [];
  const made = [];
  for (const alias of CLI_ALIASES) {
    const p = join(dir, alias + exe);
    if (existsNoFollow(p)) unlinkSync(p);
    if (platform === "win32") {
      try {
        linkSync(main, p);
      } catch {
        copyFileSync(main, p);
      }
    } else symlinkSync(CLI + exe, p);
    made.push(p);
  }
  return made;
}

/**
 * Installs the bundle. Returns the state that was written.
 * @param {object} opts see {@link resolveOptions}
 */
export async function install(opts = {}) {
  const o = resolveOptions(opts);
  const manifest = verifyBundle(o.bundleDir);
  if (basename(o.installRoot).toLowerCase() !== FOLDER.toLowerCase()) throw new Error(`install root must be named ${FOLDER}: ${o.installRoot}`);
  const legacyState = o.legacyInstallRoot ? readState(o.legacyInstallRoot) : null;
  const migration = await migrateLegacy(o);
  try {
    return await installMoved(o, manifest, migration, legacyState);
  } catch (e) {
    // the move happened, the install did not: put the old folders back so the old version still runs
    if (migration?.dataMoved && migration.from.dataRoot && !existsNoFollow(migration.from.dataRoot)) {
      try {
        renameSync(o.dataRoot, migration.from.dataRoot);
        o.log(`install failed; moved ${o.dataRoot} back to ${migration.from.dataRoot}`);
      } catch (e2) {
        o.log(`install failed and ${o.dataRoot} could not be moved back (${e2.message})`);
      }
    }
    throw e;
  }
}

async function installMoved(o, manifest, migration, legacyState) {
  const exe = o.platform === "win32" ? ".exe" : "";
  mkdirSync(o.installRoot, { recursive: true });
  const prev = readState(o.installRoot) ?? legacyState;
  const menubar = o.menubar ?? (prev?.menubar === "no" ? "no" : "yes");
  const recordedBase = o.updateBase ?? prev?.updateBase ?? null;
  const updateBase = isRetiredBase(recordedBase) ? null : recordedBase;
  const updates = o.updates === "off" || o.updates === "on" ? o.updates : prev?.updates === "off" ? "off" : undefined;
  const skillTargets = o.skillTargets ?? prev?.skillTargets ?? "auto";
  const versionDir = join(o.installRoot, manifest.version);
  const staged = join(o.installRoot, `.stage-${process.pid}-${Date.now()}`);
  // before anything is replaced (Windows stops what runs from a folder it replaces)
  const traysBefore = o.restartMenubar && !o.startMenubar ? runningTrays(o) : null;
  // in place: the files were already put there by an installer (Inno Setup / pkg); only link and register
  const inPlace = resolve(o.bundleDir).toLowerCase() === resolve(versionDir).toLowerCase();
  if (!inPlace) {
    // Windows, the same version again: a program that started this install and runs from that folder (the installed
    // btwin.exe of `btwin upgrade --force`) cannot be stopped, and while it runs the folder cannot be renamed (EPERM after the tray app had already been stopped, so it stayed off). Refused before anything is stopped.
    if (o.platform === "win32" && existsNoFollow(versionDir)) {
      const holders = parentsInside(o, versionDir);
      if (holders.length > 0) {
        const names = holders.map((p) => `${win32.basename(p.exe)} (${p.pid})`).join(", ");
        throw new Error(
          `cannot install ${manifest.version} again over itself: ${names} started this install and runs from ${versionDir}, so that folder cannot be replaced. Nothing was changed (the tray app and the daemon were not stopped). To install the same version again, run the one-line installer (install.ps1) or the Windows installer; a newer version installs with \`${CLI} upgrade\` as usual.`,
        );
      }
    }
    let stopped = [];
    let old = null;
    const rename = o.renameDir ?? renameSync;
    try {
      copyBundle(o.bundleDir, staged, { skipMenubar: menubar === "no" });
      if (existsNoFollow(versionDir)) {
        // the same version again (install.ps1 run twice, `upgrade --force`): what still runs from this install
        // holds the folder on Windows and the rename fails with EPERM (seen with the tray app running)
        if (o.platform === "win32") stopped = await stopInstalledProcesses(o);
        old = `${versionDir}.old-${process.pid}`;
        try {
          rename(versionDir, old);
        } catch (e) {
          old = null;
          // the folder is unchanged: a tray app stopped above starts again from it, and the error says what holds it
          restartStoppedTrays(o, stopped);
          const left = (o.listProcesses ?? ((root) => listProcessesInside(root, o.platform)))(versionDir).filter((p) => p.pid !== process.pid);
          const what = left.length > 0 ? `; still running from it: ${left.map((p) => `${win32.basename(p.exe)} (${p.pid})`).join(", ")}` : "";
          throw new Error(`cannot replace ${versionDir} (${e.code ?? e.message})${what}. Nothing was installed; close what runs from it and install again`);
        }
      }
      try {
        rename(staged, versionDir);
      } catch (e) {
        // put the old folder back: `current` points at this path, so the install stays as it was
        if (old) {
          rename(old, versionDir);
          old = null;
          restartStoppedTrays(o, stopped);
        }
        throw new Error(`cannot put the new ${manifest.version} in place (${e.code ?? e.message}). Nothing was installed`);
      }
    } catch (e) {
      if (existsNoFollow(staged)) removeTree(staged, o.platform);
      throw e;
    }
    // The old folder goes only after the new one is in place (deleting it first stopped at EPERM on
    // `wwt-browser.exe`, a hard link of the running btwin.exe, and left `current` pointing at nothing). What cannot be
    // deleted now is left and tried again at the next install.
    if (old) removeOldVersionDir(o, old);
  }
  removeLeftoverOldDirs(o);
  createCliAliases(versionDir, o.platform);
  const current = pointCurrent(o.installRoot, versionDir, o.platform, o.makeLink);
  o.log(`installed ${manifest.version} -> ${versionDir}`);

  // command on the PATH
  const state = { product: FOLDER, version: manifest.version, installedAt: new Date().toISOString(), installRoot: o.installRoot, pathEntry: null, binLink: null, binLinks: [], skillDirs: [], menubar, updateBase, skillTargets, ...(updates === "off" ? { updates } : {}) };
  if (migration) state.migratedFrom = migration.from;
  else if (prev?.migratedFrom) state.migratedFrom = prev.migratedFrom;
  const adapter = pathAdapterFor(o, prev);
  if (o.platform === "win32") {
    if (adapter && prev?.pathEntry && !sameDir(prev.pathEntry, current)) {
      adapter.remove(prev.pathEntry);
      o.log(`removed ${prev.pathEntry} from the user PATH`);
    }
    if (adapter) {
      adapter.add(current);
      state.pathEntry = current;
      o.log(`added ${current} to the user PATH (open a new terminal)`);
    } else {
      o.log(`command folder: ${current} (not added to PATH; use --path-mode user)`);
    }
  } else {
    const binDir = join(o.home, ".local", "bin");
    mkdirSync(binDir, { recursive: true });
    for (const name of [CLI, ...CLI_ALIASES]) {
      const link = join(binDir, name);
      if (existsNoFollow(link)) {
        if (!isLink(link)) {
          if (name === CLI) throw new Error(`${link} exists and is not a link; refusing to replace`);
          o.log(`${link} exists and is not a link; left untouched (the old name ${name} is not linked)`);
          continue;
        }
        unlinkSync(link); // not rmSync: it leaves a dangling link behind on macOS
      }
      symlinkSync(join(current, name), link);
      state.binLinks.push(link);
      if (name === CLI) state.binLink = link;
    }
    const onPath = (o.env.PATH || "").split(delimiter).includes(binDir);
    o.log(`linked ${state.binLinks.join(", ")}${onPath ? "" : " (add ~/.local/bin to your PATH)"}`);
  }

  // the 0.1.0-beta.1 menu bar link (~/Applications/wwt-lite.app): ours when it points into one of our roots or nowhere
  const legacyAppLink = join(o.home, "Applications", LEGACY_MENUBAR_APP);
  if (o.platform === "darwin" && existsNoFollow(legacyAppLink) && isLink(legacyAppLink)) {
    const target = resolve(dirname(legacyAppLink), readlinkSync(legacyAppLink)).toLowerCase();
    const roots = [o.installRoot, o.legacyInstallRoot].filter(Boolean).map((r) => resolve(r).toLowerCase());
    if (roots.some((r) => target.startsWith(r)) || !existsSync(legacyAppLink)) {
      unlinkSync(legacyAppLink);
      o.log(`removed the old menu bar link ${legacyAppLink}`);
    }
  }

  // macOS menu bar app: ~/Applications/BrowserTwin.app -> current/menubar/BrowserTwin.app (Launchpad, Spotlight)
  const appLink = join(o.home, "Applications", MENUBAR_APP);
  if (o.platform === "darwin" && menubar === "no") {
    // opted out: drop a link an earlier install made (it would point at nothing now)
    if (existsNoFollow(appLink) && isLink(appLink) && resolve(dirname(appLink), readlinkSync(appLink)).toLowerCase().startsWith(resolve(o.installRoot).toLowerCase())) {
      unlinkSync(appLink);
      o.log(`menu bar app: removed ${appLink} (--no-menubar)`);
    } else o.log("menu bar app: not installed (--no-menubar)");
  } else if (o.platform === "darwin" && existsSync(join(versionDir, "menubar", MENUBAR_APP))) {
    if (existsNoFollow(appLink) && !isLink(appLink)) {
      o.log(`menu bar app: ${appLink} exists and is not a link; left untouched`);
    } else {
      mkdirSync(dirname(appLink), { recursive: true });
      if (existsNoFollow(appLink)) unlinkSync(appLink);
      symlinkSync(join(current, "menubar", MENUBAR_APP), appLink);
      state.appLink = appLink;
      o.log(`menu bar app: ${appLink}`);
    }
  }

  // Windows tray app: Start menu shortcut -> current\menubar\wwt-lite-menubar.exe (the 0.1.0-beta.1 one is replaced)
  const legacyLnk = join(startMenuDir(o), `${LEGACY_FOLDER}.lnk`);
  if (o.platform === "win32" && existsNoFollow(legacyLnk) && !isLink(legacyLnk)) {
    unlinkSync(legacyLnk);
    o.log(`removed the old Start menu shortcut ${legacyLnk}`);
  }
  const lnk = join(startMenuDir(o), `${FOLDER}.lnk`);
  if (o.platform === "win32" && menubar === "yes" && existsSync(join(versionDir, "menubar", MENUBAR_EXE_WIN))) {
    try {
      (o.createShortcut ?? createWindowsShortcut)(lnk, join(current, "menubar", MENUBAR_EXE_WIN));
      state.startMenuLink = lnk;
      o.log(`tray app: Start menu shortcut ${lnk}`);
    } catch (e) {
      o.log(`tray app: could not create the Start menu shortcut (${e.message}); start ${join(current, "menubar", MENUBAR_EXE_WIN)} by hand`);
    }
  } else if (o.platform === "win32" && menubar === "no" && existsSync(lnk)) {
    unlinkSync(lnk);
    o.log(`tray app: removed ${lnk} (--no-menubar)`);
  }

  // login item of the menu bar / tray app: only when it was turned on, now pointing at the new install
  let opensAtLogin = false;
  try {
    opensAtLogin = refreshLoginItem(o, {
      appLink: state.appLink,
      trayExe: o.platform === "win32" && existsSync(join(versionDir, "menubar", MENUBAR_EXE_WIN)) ? join(current, "menubar", MENUBAR_EXE_WIN) : undefined,
    });
  } catch (e) {
    o.log(`login item: not updated (${e.message}); turn "open at login" off and on in the menu bar app`);
  }

  // skill folders of 0.1.0-beta.1 (`wwt-browser`): replaced by `btwin` (ours only: marker file)
  const legacySkillDirs = new Set([...(prev?.skillDirs ?? []).filter((d) => basename(d) === LEGACY_SKILL), ...Object.values(AGENT_SKILL_PARENTS).map((f) => join(f(o.home), LEGACY_SKILL))]);
  for (const dir of legacySkillDirs) {
    if (existsNoFollow(dir) && !isLink(dir) && existsSync(join(dir, SKILL_MARKER))) {
      assertDeletable(dir, dirname(dir), { expectName: undefined, platform: o.platform });
      removeTree(dir, o.platform);
      o.log(`old skill removed: ${dir}`);
    }
  }

  // agent skills (opted out: remove the folders an earlier install made, ours only)
  if (skillTargets === "none") {
    for (const dir of prev?.skillDirs ?? []) {
      if (existsNoFollow(dir) && !isLink(dir) && existsSync(join(dir, SKILL_MARKER))) {
        assertDeletable(dir, dirname(dir), { expectName: undefined, platform: o.platform });
        removeTree(dir, o.platform);
        o.log(`skill removed (--no-skills): ${dir}`);
      }
    }
  }
  for (const dest of skillDestinations({ ...o, skillTargets })) {
    const marker = join(dest.dir, SKILL_MARKER);
    if (existsNoFollow(dest.dir) && !existsSync(marker)) {
      o.log(`skill: ${dest.dir} exists and was not installed by BrowserTwin; left untouched`);
      continue;
    }
    if (existsNoFollow(dest.dir)) {
      assertDeletable(dest.dir, dest.parent, { expectName: undefined, platform: o.platform });
      removeTree(dest.dir, o.platform);
    }
    cpSync(join(o.bundleDir, "skills", SKILL), dest.dir, { recursive: true, dereference: false });
    writeFileSync(join(dest.dir, SKILL_MARKER), JSON.stringify({ product: FOLDER, version: manifest.version }) + "\n");
    state.skillDirs.push(dest.dir);
    o.log(`skill installed: ${dest.dir}`);
  }
  // the old program folder (Windows: may still be held by 0.1.0-beta.1's running `upgrade`)
  const leftover = [migration?.installMoved === false ? migration.from.installRoot : null, prev?.legacyInstallRoot].filter((d) => d && !sameDir(d, o.installRoot));
  for (const dir of new Set(leftover)) {
    if (!(await removeLegacyProgramFolder(dir, o))) state.legacyInstallRoot = dir;
  }
  writeFileSync(join(o.installRoot, STATE_FILE), JSON.stringify(state, null, 2) + "\n");

  // last step: first-run setup
  let run = o.setup;
  if (run === "ask") {
    const ask = o.prompt ?? (process.stdin.isTTY ? promptYesNo : async () => false);
    run = (await ask("Run `btwin setup` now (opens the dedicated Chrome window to sign in)? [y/N] ")) ? "yes" : "no";
  }
  if (run === "yes") {
    const cli = join(current, CLI + exe);
    o.log(`running: ${cli} setup`);
    const r = spawnSync(cli, ["setup"], { stdio: "inherit", env: { ...o.env, WWT_DATA_ROOT: o.dataRoot } });
    state.setupExitCode = r.status;
  } else {
    o.log("skipped setup; run `btwin setup` later to sign in");
  }
  if (o.startMenubar) await startTrayApp(o, { menubar, exe: join(current, "menubar", MENUBAR_EXE_WIN) });
  if (traysBefore) await restartTrays(o, { menubar, trays: traysBefore, current, opensAtLogin });
  return state;
}

const MENUBAR_EXE_MAC = "wwt-lite-menubar";

/** Default lister for `--restart-menubar`: every process with its parent and executable. */
export function listProcessTree(platform = osPlatform()) {
  if (platform === "win32") {
    const script = "Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId)`t$($_.ParentProcessId)`t$($_.ExecutablePath)\" }";
    const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
    if (r.status !== 0) return [];
    return r.stdout.split(/\r?\n/).filter(Boolean).map((l) => l.split("\t")).map(([pid, ppid, exe]) => ({ pid: Number(pid), ppid: Number(ppid), exe: exe ?? "" }));
  }
  const r = spawnSync("ps", ["-axo", "pid=,ppid=,comm="], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) return [];
  return r.stdout.split("\n").map((l) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l)).filter(Boolean).map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), exe: m[3] }));
}

/**
 * `--restart-menubar`: the tray apps running from this install root (any version folder, also a replaced
 * `<version>.old-<pid>` one), and whether one of them ran this install (it is a parent of this process: the tray app's
 * own update, ⋯ → update, which restarts itself once `btwin upgrade` has answered, apps/menubar/src/relaunch.rs;
 * stopping it here would cut the pipe it reads the output from). Seen on macOS: after `btwin upgrade`
 * the old tray app went on running from the replaced `<version>.old-<pid>` folder and the fixes looked missing.
 */
export function runningTrays(o) {
  const tree = (o.listProcessTree ?? (() => listProcessTree(o.platform)))();
  const win = o.platform === "win32";
  const name = win ? MENUBAR_EXE_WIN : MENUBAR_EXE_MAC;
  const roots = rootSpellings(o.installRoot).map((d) => (win ? win32.resolve(d).toLowerCase() + win32.sep : d + posix.sep));
  const trays = tree.filter((p) => {
    const exe = win ? (p.exe ?? "").toLowerCase() : p.exe ?? "";
    return (win ? win32.basename(exe) : posix.basename(exe)) === name && roots.some((d) => exe.startsWith(d));
  });
  const byPid = new Map(tree.map((p) => [p.pid, p]));
  const up = new Set();
  for (let p = o.selfPid; p > 0 && !up.has(p); p = byPid.get(p)?.ppid ?? 0) up.add(p);
  return { others: trays.filter((p) => !up.has(p.pid)), self: trays.some((p) => up.has(p.pid)) };
}

/**
 * `--restart-menubar`, last step: the old tray apps quit and the new one starts. Never throws.
 *
 * A tray app that was not running is started too when it opens at login (`opensAtLogin`: the login item starts this
 * install's app). Once the tray app had been closed, `btwin upgrade` left it closed, and the user had to
 * find it; with "open at login" on, the user wants it running, and it would come back at the next login anyway.
 * With the login item off (the user turned it off, or never on), a closed tray app stays closed.
 */
async function restartTrays(o, { menubar, trays, current, opensAtLogin = false }) {
  if (trays.self) o.log("tray app: it ran this update and restarts on the new version itself");
  const target = o.platform === "win32" ? join(current, "menubar", MENUBAR_EXE_WIN) : join(current, "menubar", MENUBAR_APP);
  if (trays.others.length === 0) {
    if (trays.self) return;
    if (!opensAtLogin || menubar !== "yes" || !existsSync(target)) {
      o.log("tray app: was not running; not started");
      return;
    }
    try {
      if (launchTray(o, target)) o.log(`tray app: was not running; started the new version because it opens at login (${target})`);
    } catch (e) {
      o.log(`tray app: not started (${e.message}); start BrowserTwin yourself`);
    }
    return;
  }
  if (menubar !== "yes" || !existsSync(target)) {
    o.log(`tray app: still the old version (no ${basename(target)} in this install); quit it`);
    return;
  }
  try {
    const kill = o.killProcess ?? ((pid) => process.kill(pid));
    const alive =
      o.isAlive ??
      ((pid) => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      });
    for (const p of trays.others) {
      try {
        kill(p.pid);
        o.log(`tray app: asked the old one to quit (${p.pid})`);
      } catch {
        // gone already
      }
    }
    for (let i = 0; i < 50 && trays.others.some((p) => alive(p.pid)); i += 1) await o.sleep(100);
    const left = trays.others.filter((p) => alive(p.pid));
    if (left.length > 0) {
      o.log(`tray app: the old one did not quit (${left.map((p) => p.pid).join(", ")}); quit it and start BrowserTwin again`);
      return;
    }
    if (launchTray(o, target)) o.log(`tray app: started the new version (${target})`);
  } catch (e) {
    o.log(`tray app: not started again (${e.message}); start BrowserTwin yourself`);
  }
}

/** Starts the installed tray app detached. False (with a note) when it must not start here (as root). Throws on failure. */
function launchTray(o, target) {
  if (o.platform === "win32") {
    (o.startProcess ?? ((file) => spawn(file, [], { detached: true, stdio: "ignore", cwd: dirname(file), env: o.env }).unref()))(target);
    return true;
  }
  // as root (a pkg script run by the system), never: the app would run as root
  if (typeof process.getuid === "function" && process.getuid() === 0 && !o.openApp) {
    o.log("tray app: open BrowserTwin from Applications (the installer runs as root)");
    return false;
  }
  // `-n`: a new instance even while LaunchServices still counts the old one
  const r = (o.openApp ?? ((app) => spawnSync("/usr/bin/open", ["-n", app], { encoding: "utf8" })))(target);
  if (r && r.status !== 0) throw new Error(`${r.stderr ?? ""}`.trim() || `open exited ${r.status}`);
  return true;
}

/**
 * Windows: the programs that started this install (this process's parents, from `o.selfPid` up) whose executable lies
 * inside `dir`. They cannot be stopped, and while one runs `dir` cannot be renamed.
 */
export function parentsInside(o, dir) {
  const tree = (o.listProcessTree ?? (() => listProcessTree(o.platform)))();
  const byPid = new Map(tree.map((p) => [p.pid, p]));
  const onWindows = osPlatform() === "win32";
  // with links resolved too when this runs on Windows (a test on another OS passes Windows paths as they are), and
  // `<installRoot>\current` when it points at `dir`: Windows reports the installed CLI as `…\current\btwin.exe`
  // (once only the version folder spelling was checked, the parent was missed and the folder replaced)
  const spellings = onWindows ? rootSpellings(dir) : [dir];
  const current = win32.join(o.installRoot ?? win32.dirname(dir), "current");
  if ((o.currentTarget ?? currentTarget)(current) === win32.resolve(dir).toLowerCase()) spellings.push(current);
  const inside = spellings.map((d) => win32.resolve(d).toLowerCase() + win32.sep);
  const real = (exe) => {
    if (!onWindows) return exe;
    try {
      return realpathSync(exe);
    } catch {
      return exe;
    }
  };
  const out = [];
  const seen = new Set();
  for (let p = byPid.get(o.selfPid)?.ppid ?? 0; p > 0 && !seen.has(p); p = byPid.get(p)?.ppid ?? 0) {
    seen.add(p);
    const given = byPid.get(p)?.exe ?? "";
    if (given && [given, real(given)].some((e) => inside.some((d) => e.toLowerCase().startsWith(d)))) out.push(byPid.get(p));
  }
  return out;
}

/** Where the `current` link points (lower case, no trailing separator), or null. */
function currentTarget(link) {
  try {
    return win32.resolve(dirname(link), readlinkSync(link)).toLowerCase().replace(/[\\/]+$/, "");
  } catch {
    return null;
  }
}

/** Windows: a tray app stopped before a version folder was to be replaced starts again when that failed. Never throws. */
function restartStoppedTrays(o, stopped) {
  for (const p of stopped.filter((p) => win32.basename(p.exe ?? "").toLowerCase() === MENUBAR_EXE_WIN)) {
    try {
      (o.startProcess ?? ((file) => spawn(file, [], { detached: true, stdio: "ignore", cwd: dirname(file), env: o.env }).unref()))(p.exe);
      o.log(`tray app: started again (${p.exe}); the install did not go through`);
    } catch (e) {
      o.log(`tray app: not started again (${e.message}); start it from the Start menu (BrowserTwin)`);
    }
  }
}

/**
 * Windows: stops what runs from this install root (tray app, daemon, its Node) before a version folder is
 * replaced, and waits until it is gone. This process and the one that started it (`btwin upgrade`) are left alone.
 * Returns what it asked to stop.
 */
async function stopInstalledProcesses(o) {
  const list = () => (o.listProcesses ?? ((root) => listProcessesInside(root, o.platform)))(o.installRoot).filter((p) => p.pid !== process.pid && p.pid !== process.ppid);
  let running = list();
  const stopped = [];
  for (const p of running) {
    try {
      (o.killProcess ?? ((pid) => process.kill(pid)))(p.pid);
      o.log(`stopped ${win32.basename(p.exe)} (${p.pid}) before replacing the version folder`);
      stopped.push(p);
    } catch (e) {
      o.log(`could not stop process ${p.pid}: ${e.message}`);
    }
  }
  for (let i = 0; running.length > 0 && i < 40; i += 1) {
    await o.sleep(250);
    running = list();
  }
  if (running.length > 0) o.log(`still running: ${running.map((p) => p.pid).join(", ")} (replacing the version folder may fail; close them and install again)`);
  return stopped;
}

/**
 * Windows, `--start-menubar`: the tray app shows right after an install or upgrade (before this it only
 * started from the Start menu shortcut, so a fresh install had no tray icon). A tray app still running from
 * this install root is an older copy: it is stopped first. Never throws: the install is already done.
 */
async function startTrayApp(o, { menubar, exe }) {
  if (o.platform !== "win32" || menubar !== "yes" || !existsSync(exe)) return;
  try {
    const mine = () => (o.listProcesses ?? ((root) => listProcessesInside(root, o.platform)))(o.installRoot).filter((p) => win32.basename(p.exe).toLowerCase() === MENUBAR_EXE_WIN && p.pid !== process.pid);
    let running = mine();
    for (const p of running) {
      try {
        (o.killProcess ?? ((pid) => process.kill(pid)))(p.pid);
        o.log(`tray app: stopped the running one (${p.pid})`);
      } catch (e) {
        o.log(`tray app: could not stop process ${p.pid}: ${e.message}`);
      }
    }
    for (let i = 0; running.length > 0 && i < 20; i += 1) {
      await o.sleep(250);
      running = mine();
    }
    (o.startProcess ?? ((file) => spawn(file, [], { detached: true, stdio: "ignore", cwd: dirname(file), env: o.env }).unref()))(exe);
    o.log(`tray app: started ${exe}`);
  } catch (e) {
    o.log(`tray app: not started (${e.message}); start it from the Start menu (BrowserTwin)`);
  }
}

function promptYesNo(question) {
  return new Promise((res) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, (a) => {
      rl.close();
      res(/^y(es)?$/i.test(a.trim()));
    });
  });
}

/* --------------------------------- uninstall --------------------------------- */

/** Default process lister: processes whose executable lies inside `root`. */
export function listProcessesInside(root, platform = osPlatform()) {
  if (platform === "win32") {
    const script = "Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath } | ForEach-Object { \"$($_.ProcessId)`t$($_.ExecutablePath)\" }";
    const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", windowsHide: true });
    if (r.status !== 0) return [];
    return r.stdout.split(/\r?\n/).filter(Boolean).map((l) => l.split("\t")).map(([pid, exe]) => ({ pid: Number(pid), exe })).filter((p) => p.exe && win32.relative(root.toLowerCase(), p.exe.toLowerCase()).split(win32.sep)[0] !== ".." && !win32.isAbsolute(win32.relative(root.toLowerCase(), p.exe.toLowerCase())));
  }
  const r = spawnSync("ps", ["-axo", "pid=,comm="], { encoding: "utf8" });
  if (r.status !== 0) return [];
  // ps shows the resolved path (/private/var/... for a root given as /var/...): match both spellings
  const roots = rootSpellings(root).map((d) => d + posix.sep);
  return r.stdout.split("\n").map((l) => /^\s*(\d+)\s+(.*)$/.exec(l)).filter(Boolean).map((m) => ({ pid: Number(m[1]), exe: m[2] })).filter((p) => roots.some((d) => p.exe.startsWith(d)));
}

/** `dir` as given and with links resolved (the part that exists), without duplicates. */
function rootSpellings(dir) {
  const out = [resolve(dir)];
  let probe = resolve(dir);
  const rest = [];
  while (!existsSync(probe) && dirname(probe) !== probe) {
    rest.unshift(basename(probe));
    probe = dirname(probe);
  }
  try {
    const real = join(realpathSync(probe), ...rest);
    if (!out.includes(real)) out.push(real);
  } catch {
    // nothing resolvable: the given spelling only
  }
  return out;
}

/** Processes (Chrome) whose command line points into `<dataRoot>/profiles`: the browser of our profiles. */
export function listProfileProcesses(dataRoot, platform = osPlatform()) {
  const needles = rootSpellings(join(dataRoot, "profiles")).map((d) => d.toLowerCase());
  let lines;
  if (platform === "win32") {
    const script = "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine } | ForEach-Object { \"$($_.ProcessId)`t$($_.CommandLine)\" }";
    const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
    if (r.status !== 0) return [];
    lines = r.stdout.split(/\r?\n/).filter(Boolean).map((l) => l.split("\t"));
  } else {
    const r = spawnSync("ps", ["-axo", "pid=,command="], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    if (r.status !== 0) return [];
    lines = r.stdout.split("\n").map((l) => /^\s*(\d+)\s+(.*)$/.exec(l)).filter(Boolean).map((m) => [m[1], m[2]]);
  }
  return lines.filter(([, cmd]) => cmd && needles.some((n) => cmd.toLowerCase().includes(n))).map(([pid, cmd]) => ({ pid: Number(pid), exe: cmd.split(" ")[0].replace(/"/g, "") }));
}

function reportAndStopProcesses(o) {
  const inside = (o.listProcesses ?? ((root) => listProcessesInside(root, o.platform)))(o.installRoot);
  const profile = (o.listProfileProcesses ?? ((root) => listProfileProcesses(root, o.platform)))(o.dataRoot);
  const seen = new Set();
  const list = [...inside, ...profile].filter((p) => p.pid !== process.pid && !seen.has(p.pid) && seen.add(p.pid));
  const kill = o.killProcess ?? ((pid) => process.kill(pid));
  for (const p of list) {
    try {
      kill(p.pid);
      o.log(`stopped process ${p.pid} (${basename(p.exe)})`);
    } catch (e) {
      o.log(`could not stop process ${p.pid}: ${e.message}`);
    }
  }
  return list.length;
}

/** Entries of an install root the installer made: version folders (a bundle), `current`, state, leftovers. */
function isProgramEntry(root, name) {
  if (name === "current" || name === STATE_FILE || name.startsWith(".stage-") || /\.old-\d+$/.test(name)) return true;
  const p = join(root, name);
  return !isLink(p) && existsSync(join(p, "wwt-bundle.json"));
}

/** True when `inner` is `outer` or below it (case-folded, no link following). */
function isSameOrInside(inner, outer) {
  const a = resolve(inner).toLowerCase();
  const b = resolve(outer).toLowerCase().replace(/[\\/]+$/, "");
  return a === b || a.startsWith(`${b}/`) || a.startsWith(`${b}\\`);
}

/**
 * Asks on the terminal to type "delete" before profiles are removed. Returns false when there is
 * no terminal (a pipe, a background run): nothing is deleted then. The one-line script runs node
 * with stdin from /dev/null, so on macOS / Linux the terminal is opened directly.
 */
export async function promptPurge(question, platform = osPlatform()) {
  let input;
  let output;
  try {
    if (platform === "win32") {
      if (!process.stdin.isTTY) return false;
      input = process.stdin;
      output = process.stdout;
    } else {
      // opened synchronously: no terminal (ENXIO) throws here, not later as a stream error
      input = createReadStream("", { fd: openSync("/dev/tty", "r") });
      output = createWriteStream("", { fd: openSync("/dev/tty", "w") });
    }
  } catch {
    return false;
  }
  return new Promise((res) => {
    const rl = createInterface({ input, output });
    let answer = null;
    // Ctrl-D / a closed input without an answer keeps the profiles
    rl.once("close", () => {
      if (input !== process.stdin) input.destroy();
      if (output !== process.stdout) output.end();
      res(answer !== null && answer.trim().toLowerCase() === "delete");
    });
    rl.question(question, (a) => {
      answer = a;
      rl.close();
    });
  });
}

function readRetention(dataRoot) {
  try {
    return JSON.parse(readFileSync(join(dataRoot, "config.json"), "utf8")).retention ?? "keep";
  } catch {
    return "keep";
  }
}

/**
 * Uninstalls. Returns what was removed.
 * Profile data (`<data>/profiles`, and the whole data root) goes only when asked for (`o.purge`, or
 * retention `deleteOnUninstall`) and confirmed (`o.yes`, or `o.confirm()` resolving true). The
 * library never prompts by itself; the CLI asks before it starts (see main()).
 */
export async function uninstall(opts = {}) {
  const o = resolveOptions(opts);
  const removed = [];
  const warnings = [];
  const del = async (target, root, expectName) => {
    if (!existsNoFollow(target)) return;
    assertDeletable(target, root, { expectName, platform: o.platform });
    await removeTreeRetry(target, o.platform);
    removed.push(target);
    o.log(`removed ${target}`);
  };

  let state = null;
  const stateFile = join(o.installRoot, STATE_FILE);
  if (existsSync(stateFile)) state = JSON.parse(readFileSync(stateFile, "utf8"));
  // nothing at the new name: an install of 0.1.0-beta.1 that was never moved is uninstalled where it is
  if (!existsNoFollow(o.installRoot) && o.legacyInstallRoot && existsNoFollow(o.legacyInstallRoot)) {
    o.installRoot = o.legacyInstallRoot;
    if (o.legacyDataRoot && !existsNoFollow(o.dataRoot) && existsNoFollow(o.legacyDataRoot)) o.dataRoot = o.legacyDataRoot;
    if (existsSync(join(o.installRoot, STATE_FILE))) state = JSON.parse(readFileSync(join(o.installRoot, STATE_FILE), "utf8"));
  }
  if (existsNoFollow(o.installRoot) && !state && !isOurFolderName(o.installRoot)) throw new Error(`${o.installRoot} is not a BrowserTwin install`);

  // never delete the folder that holds the running Node
  const execDir = resolve(dirname(process.execPath));
  if (!o.allowSelf && !o.leaveProgramFiles && existsNoFollow(o.installRoot) && execDir.toLowerCase().startsWith(resolve(o.installRoot).toLowerCase())) {
    throw new Error("run the uninstaller from outside the install folder (e.g. the unpacked bundle, or `node install.mjs relaunch-uninstall`)");
  }
  reportAndStopProcesses(o);

  // PATH and command link
  const adapter = pathAdapterFor(o);
  const pathEntry = state?.pathEntry ?? (o.platform === "win32" ? join(o.installRoot, "current") : null);
  if (adapter && pathEntry) adapter.remove(pathEntry);
  // Windows: a login item that starts this install's tray app would point at nothing after the uninstall
  if (o.platform === "win32") {
    try {
      const reg = o.registry ?? windowsRegistry();
      const rootLower = win32.resolve(o.installRoot).toLowerCase() + win32.sep;
      for (const name of [RUN_VALUE, LEGACY_RUN_VALUE]) {
        const v = reg.get(name);
        if (v !== undefined && win32.resolve(v.replace(/^"|"$/g, "")).toLowerCase().startsWith(rootLower)) {
          reg.remove(name);
          o.log(`login item: removed ${name}`);
        }
      }
    } catch (e) {
      o.log(`login item: not removed (${e.message})`);
    }
  }
  // links into our roots (the new one, and the old one a move may have left)
  const roots = [o.installRoot, o.legacyInstallRoot, state?.legacyInstallRoot].filter(Boolean).map((r) => resolve(r).toLowerCase());
  const removeOurLink = (link) => {
    if (!link || !existsNoFollow(link) || !isLink(link)) return;
    const target = resolve(dirname(link), readlinkSync(link)).toLowerCase();
    if (roots.some((r) => target.startsWith(r))) {
      unlinkSync(link);
      removed.push(link);
      o.log(`removed ${link}`);
    } else warnings.push(`${link} points elsewhere; left untouched`);
  };
  const binLinks = new Set([...(state?.binLinks ?? []), state?.binLink, ...(o.platform !== "win32" ? [CLI, ...CLI_ALIASES].map((n) => join(o.home, ".local", "bin", n)) : [])].filter(Boolean));
  for (const link of binLinks) removeOurLink(link);
  const appLinks = new Set([state?.appLink, ...(o.platform === "darwin" ? [MENUBAR_APP, LEGACY_MENUBAR_APP].map((n) => join(o.home, "Applications", n)) : [])].filter(Boolean));
  for (const link of appLinks) removeOurLink(link);

  // Windows Start menu shortcuts (ours: the name and the recorded path)
  const lnks = new Set([state?.startMenuLink, ...(o.platform === "win32" ? [FOLDER, LEGACY_FOLDER].map((n) => join(startMenuDir(o), `${n}.lnk`)) : [])].filter(Boolean));
  for (const lnk of lnks) {
    if (![FOLDER, LEGACY_FOLDER].some((n) => basename(lnk).toLowerCase() === `${n}.lnk`.toLowerCase()) || !existsNoFollow(lnk) || isLink(lnk)) continue;
    unlinkSync(lnk);
    removed.push(lnk);
    o.log(`removed ${lnk}`);
  }

  // skill folders (only ours: marker file)
  const candidates = new Set([
    ...(state?.skillDirs ?? []),
    ...skillDestinations({ ...o, skillTargets: "agents,claude,codex" }).map((d) => d.dir),
    ...Object.values(AGENT_SKILL_PARENTS).map((f) => join(f(o.home), LEGACY_SKILL)),
  ]);
  for (const dir of candidates) {
    if (!existsNoFollow(dir) || isLink(dir)) continue;
    if (!existsSync(join(dir, SKILL_MARKER))) {
      warnings.push(`${dir} was not installed by BrowserTwin; left untouched`);
      continue;
    }
    await del(dir, dirname(dir), undefined);
  }

  // program files: every child of the install root (versions, current, state), then the root itself.
  // With leaveProgramFiles (Inno Setup / pkg remove their own files) only the `current` link and state go.
  if (o.leaveProgramFiles && existsNoFollow(o.installRoot)) {
    for (const name of ["current", STATE_FILE]) {
      const p = join(o.installRoot, name);
      if (!existsNoFollow(p)) continue;
      assertDeletable(p, o.installRoot, { expectName: folderNameOf(o.installRoot), platform: o.platform });
      await removeTreeRetry(p, o.platform);
      removed.push(p);
    }
  } else if (existsNoFollow(o.installRoot)) {
    // macOS: the data root is the install root (profiles, config.json, logs live next to the
    // version folders). Then only program entries go here; the data is handled below.
    const sharesData = isSameOrInside(o.dataRoot, o.installRoot);
    for (const name of readdirSync(o.installRoot)) {
      if (sharesData && !isProgramEntry(o.installRoot, name)) continue;
      const p = join(o.installRoot, name);
      assertDeletable(p, o.installRoot, { expectName: folderNameOf(o.installRoot), platform: o.platform });
      await removeTreeRetry(p, o.platform);
      removed.push(p);
    }
    if (readdirSync(o.installRoot).length === 0) {
      assertDeletable(o.installRoot, o.installRoot, { expectName: folderNameOf(o.installRoot), allowRoot: true, platform: o.platform });
      rmdirSync(o.installRoot);
      removed.push(o.installRoot);
      o.log(`removed ${o.installRoot}`);
    } else o.log(`removed the program files in ${o.installRoot}`);
  }
  // an old program folder a move could not remove yet
  if (state?.legacyInstallRoot && !sameDir(state.legacyInstallRoot, o.installRoot)) await removeLegacyProgramFolder(state.legacyInstallRoot, o);

  // data root: run files always; profiles only when asked for and confirmed
  const retention = readRetention(o.dataRoot);
  const wantPurge = Boolean(o.purge) || retention === "deleteOnUninstall";
  let purged = false;
  if (existsNoFollow(o.dataRoot)) {
    if (!isOurFolderName(o.dataRoot)) throw new Error(`data root must be named ${FOLDER}: ${o.dataRoot}`);
    const confirmed = wantPurge && (o.yes === true || (typeof o.confirm === "function" && (await o.confirm(o.dataRoot)) === true));
    if (confirmed) {
      assertDeletable(o.dataRoot, o.dataRoot, { expectName: folderNameOf(o.dataRoot), allowRoot: true, platform: o.platform });
      await removeTreeRetry(o.dataRoot, o.platform);
      removed.push(o.dataRoot);
      purged = true;
      o.log(`removed data and profiles (${o.purge ? "--purge" : "retention=deleteOnUninstall"}, confirmed): ${o.dataRoot}`);
    } else {
      await del(join(o.dataRoot, "run"), o.dataRoot, folderNameOf(o.dataRoot));
      if (wantPurge) warnings.push(`profiles were not deleted (not confirmed); to delete them: uninstall again with --purge --yes, or remove ${o.dataRoot}`);
      o.log(`kept profiles and settings in ${o.dataRoot}${wantPurge ? " (deletion not confirmed)" : ""}`);
    }
  }
  return { removed, warnings, retention, purged };
}

/* ----------------------------------- CLI ----------------------------------- */

function parse(argv) {
  const [cmd, ...rest] = argv;
  const o = { cmd };
  const camel = (s) => s.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
  for (let i = 0; i < rest.length; i += 1) {
    const a = rest[i];
    if (a === "--add-path") o.pathMode = "user";
    else if (a === "--start-menubar") o.startMenubar = true;
    else if (a === "--restart-menubar") o.restartMenubar = true;
    else if (a === "--no-menubar") o.menubar = "no";
    else if (a === "--no-skills") o.skillTargets = "none";
    else if (a === "--json") o.json = true;
    else if (a === "--purge") o.purge = true;
    else if (a === "--yes") o.yes = true;
    else if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      o[camel(eq === -1 ? a.slice(2) : a.slice(2, eq))] = eq === -1 ? rest[++i] : a.slice(eq + 1);
    }
  }
  return o;
}

/**
 * Uninstall from inside the install folder: the running Node and this script would be locked,
 * so a copy of both is started detached from a temp folder and this process exits at once.
 * The copy waits for locks to clear, removes everything, and writes the result to
 * `result.json` in that temp folder (`{ok, removed, warnings, error}`).
 * Prints the result file path.
 */
function relaunchFromTemp(argv) {
  const dir = mkdtempSync(join(tmpdir(), "wwt-uninstall-"));
  const nodeCopy = join(dir, basename(process.execPath));
  cpSync(process.execPath, nodeCopy);
  const here = dirname(fileURLToPath(import.meta.url));
  for (const f of ["install.mjs", "tree.mjs"]) cpSync(join(here, f), join(dir, f));
  const resultFile = join(dir, "result.json");
  const child = spawn(nodeCopy, [join(dir, "install.mjs"), ...argv, "--allow-self-temp", "1", "--result-file", resultFile], { detached: true, stdio: "ignore", windowsHide: true });
  child.unref();
  console.log(`uninstalling in the background; result: ${resultFile}`);
  return 0;
}

/** The temp copy of Node cannot delete itself on Windows: a detached cmd does it after we exit. The result file stays. */
function scheduleTempCleanup(dir) {
  const real = (p) => { try { return realpathSync(p); } catch { return resolve(p); } };
  if (!basename(dir).startsWith("wwt-uninstall-") || real(dirname(dir)).toLowerCase() !== real(tmpdir()).toLowerCase()) return;
  if (osPlatform() === "win32") {
    const keep = join(dir, "result.json");
    const cmd = `ping -n 4 127.0.0.1 >nul & for %F in ("${dir}\\*") do @if /i not "%~fF"=="${keep}" del /f /q "%F" >nul 2>&1`;
    spawn("cmd.exe", ["/d", "/s", "/c", `"${cmd}"`], { detached: true, stdio: "ignore", windowsHide: true, windowsVerbatimArguments: true }).unref();
  } else {
    for (const n of readdirSync(dir)) if (n !== "result.json") rmSync(join(dir, n), { force: true });
  }
}

async function main() {
  const a = parse(process.argv.slice(2));
  if (a.cmd !== "install" && a.cmd !== "uninstall") {
    console.error("usage: install.mjs install|uninstall [--install-root D] [--data-root D] [--home D] [--add-path] [--skill-targets auto|agents,claude,codex|none] [--setup yes|no|ask] [--menubar yes|no | --no-menubar] [--start-menubar] [--no-skills] [--update-base URL] [--updates on|off] [--purge] [--yes]");
    return 2;
  }
  const opts = {
    installRoot: a.installRoot,
    dataRoot: a.dataRoot,
    home: a.home,
    pathMode: a.pathMode,
    skillTargets: a.skillTargets,
    setup: a.setup ?? (process.stdin.isTTY ? "ask" : "no"),
    bundleDir: a.bundleDir,
    allowSelf: a.allowSelfTemp === "1",
    resultFile: a.resultFile,
    leaveProgramFiles: a.leaveProgramFiles === "1" || a.leaveProgramFiles === "true",
    menubar: a.menubar,
    startMenubar: a.startMenubar === true,
    restartMenubar: a.restartMenubar === true,
    updateBase: a.updateBase,
    updates: a.updates,
    purge: a.purge === true,
    yes: a.yes === true,
  };
  try {
    if (a.cmd === "install") await install(opts);
    else {
      const o = resolveOptions(opts);
      // Real paths: on macOS the install root may be given through /var (a link to /private/var),
      // while process.execPath is already resolved; plain resolve() missed that we run from inside.
      const real = (p) => { try { return realpathSync(p); } catch { return resolve(p); } };
      // Deleting profiles needs a confirmation, asked here (a background copy has no terminal).
      let argv = process.argv.slice(2);
      if ((opts.purge || (existsNoFollow(o.dataRoot) && readRetention(o.dataRoot) === "deleteOnUninstall")) && !opts.yes && existsNoFollow(o.dataRoot)) {
        console.log(`This also deletes the dedicated Chrome profiles (sign-ins) and settings in ${o.dataRoot}. It cannot be undone.`);
        if (await promptPurge('Type "delete" to delete them, anything else keeps them: ', o.platform)) {
          opts.yes = true;
          argv = [...argv, "--yes"];
        } else console.log("Profiles and settings will be kept.");
      }
      const inside = real(dirname(process.execPath)).toLowerCase().startsWith(real(o.installRoot).toLowerCase());
      if (inside && !opts.allowSelf && !opts.leaveProgramFiles) return relaunchFromTemp(argv);
      try {
        const r = await uninstall(opts);
        if (opts.resultFile) writeFileSync(opts.resultFile, JSON.stringify({ ok: true, ...r }));
      } catch (e) {
        if (opts.resultFile) writeFileSync(opts.resultFile, JSON.stringify({ ok: false, error: e.message }));
        throw e;
      } finally {
        if (opts.allowSelf && opts.resultFile) scheduleTempCleanup(dirname(opts.resultFile));
      }
    }
    return 0;
  } catch (e) {
    console.error(`${a.cmd} failed: ${e.message}`);
    return 1;
  }
}

// argv[1] may reach this file through the `current` link; compare real paths
const invokedDirectly = (() => {
  try {
    return !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();
if (invokedDirectly) process.exitCode = await main();
