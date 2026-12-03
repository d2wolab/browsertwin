/**
 * Local-only access control for the daemon IPC (security requirement S1).
 *
 * - No TCP port is ever opened (the server listens on a named pipe / Unix socket only).
 * - The token file and the run folder are readable by the current OS user only.
 *   POSIX: mode 0600 / 0700. Windows: `icacls /inheritance:r` + full control for the
 *   current user SID only (SYSTEM and Administrators keep access by Windows design
 *   only if we grant it; we do not).
 * - macOS socket: folder 0700 and the socket file chmod 0600 right after `listen`.
 * - Windows named pipe: see `describePipeAccess` — measured.
 *
 * @module
 */

import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** Result of an attempt to restrict a path. */
export interface RestrictResult {
  /** True when the restriction was applied. */
  ok: boolean;
  /** How (for logs). */
  method: "chmod" | "icacls" | "none";
  /** Failure text when `ok` is false. */
  detail?: string;
}

/** Absolute path of a System32 tool (a PATH lookup could hit a different program, e.g. Git's whoami). */
function win32Tool(name: string): string {
  return join(process.env.SystemRoot ?? "C:\\Windows", "System32", name);
}

/** Returns the current user's SID on Windows (via `whoami /user`), else undefined. */
export function currentWindowsSid(): string | undefined {
  if (process.platform !== "win32") return undefined;
  try {
    const out = execFileSync(win32Tool("whoami.exe"), ["/user", "/fo", "csv", "/nh"], { encoding: "utf8", windowsHide: true });
    const match = /"([^"]*)","(S-1-[0-9-]+)"/.exec(out.trim());
    return match?.[2];
  } catch {
    return undefined;
  }
}

/**
 * Makes `path` accessible to the current user only.
 * @param path File or folder.
 * @param kind `file` (0600 / `F`) or `dir` (0700 / `(OI)(CI)F`).
 */
export function restrictToCurrentUser(path: string, kind: "file" | "dir"): RestrictResult {
  if (process.platform !== "win32") {
    try {
      chmodSync(path, kind === "dir" ? 0o700 : 0o600);
      return { ok: true, method: "chmod" };
    } catch (error) {
      return { ok: false, method: "none", detail: String((error as Error).message) };
    }
  }
  const sid = currentWindowsSid();
  if (!sid) return { ok: false, method: "none", detail: "cannot determine the current user's SID" };
  const grant = kind === "dir" ? `*${sid}:(OI)(CI)F` : `*${sid}:F`;
  try {
    execFileSync(win32Tool("icacls.exe"), [path, "/inheritance:r", "/grant:r", grant], { stdio: "ignore", windowsHide: true });
    return { ok: true, method: "icacls" };
  } catch (error) {
    return { ok: false, method: "none", detail: String((error as Error).message) };
  }
}

/** A folder that must be private is not (another owner, group/other access, or a symlink). */
export class UnsafeDirError extends Error {
  constructor(readonly dir: string, detail: string) {
    super(`refusing to use ${dir}: ${detail}`);
    this.name = "UnsafeDirError";
  }
}

/**
 * POSIX: throws {@link UnsafeDirError} unless `dir` is a real folder (not a symlink) owned by this user with no
 * group/other permission bits. No-op on Windows (ACLs are set by {@link restrictToCurrentUser}).
 */
export function assertPrivateDir(dir: string): void {
  if (process.platform === "win32" || typeof process.getuid !== "function") return;
  const st = lstatSync(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) throw new UnsafeDirError(dir, "not a folder");
  if (st.uid !== process.getuid()) throw new UnsafeDirError(dir, `owned by uid ${st.uid}, not ${process.getuid()}`);
  if ((st.mode & 0o077) !== 0) throw new UnsafeDirError(dir, `mode ${(st.mode & 0o777).toString(8)}, expected 700`);
}

/** Creates `dir` (recursively) and restricts it to the current user. */
export function ensurePrivateDir(dir: string): RestrictResult {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return restrictToCurrentUser(dir, "dir");
}

/**
 * Writes a fresh random token (32 bytes, hex) to `file`, current user only, and returns it.
 * The parent folder is created and restricted as well.
 */
export function writeTokenFile(file: string, token: string = newToken()): { token: string; restrict: RestrictResult } {
  ensurePrivateDir(dirname(file));
  // Written next to the target, restricted, then renamed: a reader never sees a partial or
  // not-yet-restricted file, and the rename keeps the file's own ACL.
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, token, { mode: 0o600 });
  const restrict = restrictToCurrentUser(tmp, "file");
  renameSync(tmp, file);
  return { token, restrict };
}

/** A fresh daemon token (32 random bytes, hex). */
export function newToken(): string {
  return randomBytes(32).toString("hex");
}

/** Constant-time string comparison. */
export function tokensEqual(expected: string, given: unknown): boolean {
  if (typeof given !== "string" || given.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i += 1) diff |= expected.charCodeAt(i) ^ given.charCodeAt(i);
  return diff === 0;
}

/** POSIX mode bits of `path` (e.g. `0o600`), or undefined on Windows / error. */
export function modeOf(path: string): number | undefined {
  if (process.platform === "win32") return undefined;
  try {
    return statSync(path).mode & 0o777;
  } catch {
    return undefined;
  }
}

/**
 * Lists who has access to a Windows path, via `icacls` (diagnostics / tests).
 * @returns Raw `icacls` lines, or undefined off Windows.
 */
export function windowsAccessList(path: string): string[] | undefined {
  if (process.platform !== "win32") return undefined;
  try {
    return execFileSync(win32Tool("icacls.exe"), [path], { encoding: "utf8", windowsHide: true })
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  } catch {
    return undefined;
  }
}
