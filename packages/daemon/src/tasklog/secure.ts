/**
 * Owner-only files and folders for the task log and the recovery journal (S2/S4), long-path safe removal.
 * - win32: `icacls <dir> /inheritance:r /grant:r <account>:(OI)(CI)F`
 * - darwin/linux: folder `0700`, files `0600`
 *
 * @module
 */

import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync } from "node:fs";
import { rm } from "node:fs/promises";
import { userInfo } from "node:os";
import { isAbsolute, resolve } from "node:path";

/** Runs a program; throws on a non-zero exit. Injectable for tests. */
export type RunProgram = (file: string, args: string[]) => string;

const defaultRun: RunProgram = (file, args) =>
  execFileSync(file, args, { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });

/** Options of {@link ensureOwnerOnlyDir}. */
export interface SecureOptions {
  /** Default `process.platform`. */
  platform?: NodeJS.Platform;
  /** Default: runs the program. */
  run?: RunProgram;
  /** Windows account (`DOMAIN\user`); default from the environment. */
  account?: string;
}

/** `DOMAIN\user` of the current Windows user. */
export function currentWindowsAccount(env: Readonly<Record<string, string | undefined>> = process.env): string {
  const user = env.USERNAME || userInfo().username;
  const domain = env.USERDOMAIN || env.COMPUTERNAME;
  return domain ? `${domain}\\${user}` : user;
}

/** Arguments of the `icacls` call (exported for tests). */
export function icaclsArgs(dir: string, account: string): string[] {
  return [dir, "/inheritance:r", "/grant:r", `${account}:(OI)(CI)F`];
}

/**
 * Creates `dir` (and parents) and restricts it to the current user. A failure to restrict is reported
 * to the caller (`false`), never thrown: logging and recovery must keep working.
 * @returns `true` when the restriction was applied.
 */
export function ensureOwnerOnlyDir(dir: string, opts: SecureOptions = {}): boolean {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const platform = opts.platform ?? process.platform;
  try {
    if (platform === "win32") {
      (opts.run ?? defaultRun)("icacls", icaclsArgs(dir, opts.account ?? currentWindowsAccount()));
    } else {
      chmodSync(dir, 0o700);
    }
    return true;
  } catch {
    return false;
  }
}

/** `\\?\` form of an absolute Windows path (paths over 260 characters need it); other platforms: unchanged. */
export function longPath(path: string, platform: NodeJS.Platform = process.platform): string {
  if (platform !== "win32") return path;
  const abs = isAbsolute(path) ? resolve(path) : resolve(process.cwd(), path);
  if (abs.startsWith("\\\\?\\")) return abs;
  if (abs.startsWith("\\\\")) return `\\\\?\\UNC\\${abs.slice(2)}`;
  return `\\\\?\\${abs}`;
}

/** Removes a file or folder tree, long paths included. Missing paths are fine. */
export async function removeTree(path: string, platform: NodeJS.Platform = process.platform): Promise<void> {
  await rm(longPath(path, platform), { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}
