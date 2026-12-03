/**
 * Owner-only folder permissions (S2).
 * - win32: `icacls <dir> /inheritance:r /grant:r <user>:(OI)(CI)F` (children inherit the grant)
 * - darwin/linux: `chmod 0700`
 *
 * @module
 */

import { execFileSync } from "node:child_process";
import { chmodSync } from "node:fs";
import { userInfo } from "node:os";

/** Runs a program; throws on non-zero exit. Injectable for tests. */
export type RunProgram = (file: string, args: string[]) => string;

const defaultRun: RunProgram = (file, args) =>
  execFileSync(file, args, { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });

/** Options of {@link secureDirectory}. */
export interface SecureOptions {
  platform?: NodeJS.Platform;
  run?: RunProgram;
  /** Windows account to grant (`DOMAIN\user`); default from the environment. */
  account?: string;
}

/** `DOMAIN\user` of the current Windows user. */
export function currentWindowsAccount(env: Readonly<Record<string, string | undefined>> = process.env): string {
  const user = env.USERNAME || userInfo().username;
  const domain = env.USERDOMAIN || env.COMPUTERNAME;
  return domain ? `${domain}\\${user}` : user;
}

/** Arguments of the `icacls` call (exported so tests can check them without running it). */
export function icaclsArgs(dir: string, account: string): string[] {
  return [dir, "/inheritance:r", "/grant:r", `${account}:(OI)(CI)F`];
}

/**
 * Restricts `dir` to the current user.
 * @param dir Existing directory.
 */
export function secureDirectory(dir: string, opts: SecureOptions = {}): void {
  const platform = opts.platform ?? process.platform;
  if (platform === "win32") {
    (opts.run ?? defaultRun)("icacls", icaclsArgs(dir, opts.account ?? currentWindowsAccount()));
    return;
  }
  chmodSync(dir, 0o700);
}
