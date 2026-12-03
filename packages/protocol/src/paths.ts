/**
 * I10 — names, paths and server-name rules. The only place with
 * `process.platform` branches for paths.
 *
 * Names: product BrowserTwin, CLI `btwin` (the old name
 * `wwt-browser` stays as an alias of the same executable), skill `btwin`, folders `BrowserTwin`.
 * Folders of 0.1.0-beta.1 (`wwt-lite`) are still found and moved by the installer. Names nobody sees
 * stay as they were: the daemon launcher `wwt-browserd`, the IPC name `wwt-lite` (Windows pipe,
 * `/tmp` fallback socket), bundle / LaunchAgent identifiers.
 *
 * All functions take a {@link PlatformInfo} so the darwin branch can be unit
 * tested on Windows. Use {@link currentPlatform} in production code.
 *
 * Frozen: only new functions / optional fields may be added.
 *
 * @module
 */

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { posix, win32 } from "node:path";

/** Product names (9.1). */
export const NAMES = {
  /** Product name shown to people. */
  product: "BrowserTwin",
  /** CLI executable base name. */
  cli: "btwin",
  /** Other names of the same CLI executable (0.1.0-beta.1 installs, existing scripts and skills). */
  cliAliases: ["wwt-browser"],
  /** Daemon launcher name (not shown to people; unchanged by the rename). */
  daemon: "wwt-browserd",
  /** Skill name. */
  skill: "btwin",
  /** Folder name for data, profiles, install. */
  folder: "BrowserTwin",
  /** Folder name of 0.1.0-beta.1 (`wwt-lite`): still read when the new folder does not exist yet. */
  legacyFolder: "wwt-lite",
  /** IPC name part (Windows pipe, `/tmp` socket fallback). Unchanged by the rename. */
  ipc: "wwt-lite",
  /** Release asset base name (`btwin-mac-arm64.tar.gz`); the old fixed names use `legacyFolder`. */
  asset: "btwin",
} as const;

/**
 * Copies every `BTWIN_<name>` to `WWT_<name>` (the new prefix wins), so code that reads `WWT_*`
 * also sees the new names. Called once at the start of each program (CLI, daemon, worker).
 * Child processes inherit the copies.
 * @param env Environment to change (default `process.env`).
 */
export function applyEnvAliases(env: Record<string, string | undefined> = process.env): void {
  for (const [key, value] of Object.entries(env)) {
    if (key.startsWith("BTWIN_") && key.length > 6 && value !== undefined && value !== "") env[`WWT_${key.slice(6)}`] = value;
  }
}

/**
 * Environment variable by its short name: `BTWIN_<name>`, else the old `WWT_<name>` (both are read;
 * `BTWIN_` wins when both are set). Empty values count as unset.
 * @param env Environment.
 * @param name Name without prefix, e.g. `DATA_ROOT`.
 */
export function readEnv(env: Readonly<Record<string, string | undefined>>, name: string): string | undefined {
  return env[`BTWIN_${name}`] || env[`WWT_${name}`] || undefined;
}

/** Platforms we build paths for. `linux` exists only for CI convenience. */
export type SupportedPlatform = "win32" | "darwin" | "linux";

/** Inputs of every path function. */
export interface PlatformInfo {
  /** OS. */
  platform: SupportedPlatform;
  /** Environment (`LOCALAPPDATA`, `XDG_DATA_HOME`, `WWT_DATA_ROOT`, …). */
  env: Readonly<Record<string, string | undefined>>;
  /** User home directory. */
  homedir: string;
  /** User name (used for the pipe-name hash). */
  username: string;
  /**
   * Existence check for the 0.1.0-beta.1 folder fallback (see {@link dataRoot}). Omitted: no
   * fallback (new folders only), which keeps the path functions pure in tests.
   */
  exists?: (path: string) => boolean;
}

/** Override for the data root (tests, portable runs). `BTWIN_DATA_ROOT` is read first. */
export const DATA_ROOT_ENV = "WWT_DATA_ROOT";

/** Default server name (`--server-name`). */
export const DEFAULT_SERVER_NAME = "default";

/** Valid server names: 1–64 chars of `a-z0-9-`, first alphanumeric. */
export const SERVER_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** macOS `sun_path` limit minus NUL. */
export const UNIX_SOCKET_MAX_BYTES = 103;

/** PlatformInfo of the running process. */
export function currentPlatform(): PlatformInfo {
  let username = "";
  try {
    username = userInfo().username;
  } catch {
    username = process.env.USERNAME ?? process.env.USER ?? "";
  }
  const platform = process.platform === "win32" || process.platform === "darwin" ? process.platform : "linux";
  return { platform, env: process.env, homedir: homedir(), username, exists: existsSync };
}

function pathFor(p: PlatformInfo) {
  return p.platform === "win32" ? win32 : posix;
}

/**
 * Joins with the separator of `p.platform` (so darwin paths use `/` even on Windows).
 * @param p Platform.
 * @param parts Segments.
 */
export function joinFor(p: PlatformInfo, ...parts: string[]): string {
  return pathFor(p).join(...parts);
}

/** Throws `RangeError` unless `name` matches {@link SERVER_NAME_PATTERN}. */
export function assertServerName(name: string): string {
  if (!SERVER_NAME_PATTERN.test(name)) {
    throw new RangeError(`invalid server name: ${JSON.stringify(name)} (use 1-64 of a-z, 0-9, -)`);
  }
  return name;
}

/**
 * Per-user data root.
 * - win32: `%LOCALAPPDATA%\\BrowserTwin` (fallback `<home>\\AppData\\Local\\BrowserTwin`)
 * - darwin: `~/Library/Application Support/BrowserTwin`
 * - linux: `$XDG_DATA_HOME/BrowserTwin` or `~/.local/share/BrowserTwin`
 * `BTWIN_DATA_ROOT` / `WWT_DATA_ROOT` override all. When `p.exists` is given and only the
 * 0.1.0-beta.1 folder (`wwt-lite`) exists, that folder (not yet moved by the installer).
 */
export function dataRoot(p: PlatformInfo): string {
  const override = readEnv(p.env, "DATA_ROOT");
  if (override) return override;
  return withLegacy(p, defaultDataRoot(p, NAMES.folder), defaultDataRoot(p, NAMES.legacyFolder));
}

/** Data root under a folder name, without overrides. */
export function defaultDataRoot(p: PlatformInfo, folder: string = NAMES.folder): string {
  const path = pathFor(p);
  switch (p.platform) {
    case "win32":
      return path.join(p.env.LOCALAPPDATA || path.join(p.homedir, "AppData", "Local"), folder);
    case "darwin":
      return path.join(p.homedir, "Library", "Application Support", folder);
    default:
      return path.join(p.env.XDG_DATA_HOME || path.join(p.homedir, ".local", "share"), folder);
  }
}

function withLegacy(p: PlatformInfo, current: string, legacy: string): string {
  if (!p.exists) return current;
  try {
    return !p.exists(current) && p.exists(legacy) ? legacy : current;
  } catch {
    return current;
  }
}

/** `<data>/run`: sockets (darwin), lock files, token files, run scripts. */
export function runDir(p: PlatformInfo): string {
  return joinFor(p, dataRoot(p), "run");
}

/** `<data>/logs`. */
export function logsDir(p: PlatformInfo): string {
  return joinFor(p, dataRoot(p), "logs");
}

/** `<data>/profiles`. */
export function profilesDir(p: PlatformInfo): string {
  return joinFor(p, dataRoot(p), "profiles");
}

/** `<data>/profiles/<profileId>` = Chrome `--user-data-dir`. */
export function profileDir(p: PlatformInfo, profileId: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(profileId) || profileId.includes("..")) {
    throw new RangeError(`invalid profile id: ${JSON.stringify(profileId)}`);
  }
  return joinFor(p, profilesDir(p), profileId);
}

/** `<data>/state` → `BTWIN_STATE_DIR` for script processes. */
export function sdkStateDir(p: PlatformInfo): string {
  return joinFor(p, dataRoot(p), "state");
}

/** `<data>/config.json` (retention option etc.). */
export function configFile(p: PlatformInfo): string {
  return joinFor(p, dataRoot(p), "config.json");
}

/** `<data>/run/<server>.token`: random token checked in `hello`. */
export function tokenFile(p: PlatformInfo, serverName = DEFAULT_SERVER_NAME): string {
  return joinFor(p, runDir(p), `${assertServerName(serverName)}.token`);
}

/** `<data>/run/<server>.lock`: held while spawning a daemon. */
export function daemonLockFile(p: PlatformInfo, serverName = DEFAULT_SERVER_NAME): string {
  return joinFor(p, runDir(p), `${assertServerName(serverName)}.lock`);
}

/** `<data>/run/realbrowser.lock`: one real-Chrome test at a time across worktrees (9.1 B5). */
export function realBrowserLockFile(p: PlatformInfo): string {
  return joinFor(p, runDir(p), "realbrowser.lock");
}

/** `<data>/run/scripts`: per-run `.mjs` files. */
export function runScriptsDir(p: PlatformInfo): string {
  return joinFor(p, runDir(p), "scripts");
}

/** Short per-user hash used in the Windows pipe name (named pipes are machine-global). */
export function userHash(p: PlatformInfo): string {
  const key = `${p.username}\u0000${p.homedir}`.toLowerCase();
  return createHash("sha256").update(key).digest("hex").slice(0, 12);
}

/**
 * Socket the daemon listens on.
 * - win32: `\\.\pipe\wwt-lite-<userHash>-<server>`
 * - darwin/linux: `<data>/run/<server>.sock`; if longer than {@link UNIX_SOCKET_MAX_BYTES},
 *   `/tmp/wwt-lite-<userHash>/<server>.sock`.
 */
export function socketPath(p: PlatformInfo, serverName = DEFAULT_SERVER_NAME): string {
  assertServerName(serverName);
  if (p.platform === "win32") {
    return `\\\\.\\pipe\\${NAMES.ipc}-${userHash(p)}-${serverName}`;
  }
  const preferred = posix.join(runDir(p), `${serverName}.sock`);
  if (Buffer.byteLength(preferred) <= UNIX_SOCKET_MAX_BYTES) return preferred;
  return posix.join("/tmp", `${NAMES.ipc}-${userHash(p)}`, `${serverName}.sock`);
}

/**
 * Install root.
 * - win32: `%LOCALAPPDATA%\\Programs\\BrowserTwin`
 * - darwin: `~/Library/Application Support/BrowserTwin` (version folders next to data)
 * - linux: `~/.local/lib/BrowserTwin`
 * With `p.exists`: the 0.1.0-beta.1 folder (`wwt-lite`) while only that one exists.
 */
export function installRoot(p: PlatformInfo): string {
  return withLegacy(p, defaultInstallRoot(p, NAMES.folder), defaultInstallRoot(p, NAMES.legacyFolder));
}

/** Install root under a folder name, without the legacy fallback. */
export function defaultInstallRoot(p: PlatformInfo, folder: string = NAMES.folder): string {
  const path = pathFor(p);
  switch (p.platform) {
    case "win32":
      return path.join(p.env.LOCALAPPDATA || path.join(p.homedir, "AppData", "Local"), "Programs", folder);
    case "darwin":
      return path.join(p.homedir, "Library", "Application Support", folder);
    default:
      return path.join(p.homedir, ".local", "lib", folder);
  }
}

/** `<install>/<version>`. */
export function versionDir(p: PlatformInfo, version: string): string {
  return joinFor(p, installRoot(p), version);
}

/** `<install>/current` link to the active version. */
export function currentDir(p: PlatformInfo): string {
  return joinFor(p, installRoot(p), "current");
}

/** CLI executable file name (`btwin.exe` on Windows). */
export function cliExecutableName(p: PlatformInfo): string {
  return p.platform === "win32" ? `${NAMES.cli}.exe` : NAMES.cli;
}

/** Bundled SDK folder inside a version folder (copy of upstream `dist/out`). */
export function sdkDir(p: PlatformInfo, versionFolder: string): string {
  return joinFor(p, versionFolder, "sdk");
}

/** SDK entry `index.js` inside an SDK folder. */
export function sdkEntry(p: PlatformInfo, sdkFolder: string): string {
  return joinFor(p, sdkFolder, "index.js");
}

/** Folder of the raw (not yet rendered) usage guide inside an SDK folder. */
export const GUIDE_SOURCE_FOLDER = "guide";

/** Guide platform names used by the SDK build (`SKILL.<os>.md`). */
export function guidePlatform(p: PlatformInfo): "windows" | "macos" {
  return p.platform === "win32" ? "windows" : "macos";
}

/**
 * Usage guide printed by `skill`: `<sdk>/btwin/SKILL.<os>.md` after our
 * render step (12); during development the raw `<sdk>/guide/SKILL.<os>.md`.
 */
export function guideFile(p: PlatformInfo, sdkFolder: string, rendered = true): string {
  return joinFor(p, sdkFolder, rendered ? NAMES.skill : GUIDE_SOURCE_FOLDER, `SKILL.${guidePlatform(p)}.md`);
}

/** Entry skill install location `~/.agents/skills/btwin`. */
export function agentSkillDir(p: PlatformInfo): string {
  return joinFor(p, p.homedir, ".agents", "skills", NAMES.skill);
}

/** All well-known paths at once (diagnostics, `status`). */
export function describePaths(p: PlatformInfo, serverName = DEFAULT_SERVER_NAME) {
  return {
    dataRoot: dataRoot(p),
    runDir: runDir(p),
    logsDir: logsDir(p),
    profilesDir: profilesDir(p),
    sdkStateDir: sdkStateDir(p),
    configFile: configFile(p),
    tokenFile: tokenFile(p, serverName),
    daemonLockFile: daemonLockFile(p, serverName),
    realBrowserLockFile: realBrowserLockFile(p),
    socketPath: socketPath(p, serverName),
    installRoot: installRoot(p),
    agentSkillDir: agentSkillDir(p),
  };
}
