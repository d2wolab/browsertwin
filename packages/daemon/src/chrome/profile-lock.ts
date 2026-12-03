/**
 * Profile-folder lock check. If a Chrome the user started is
 * already using the `--user-data-dir`, our launch would be handed to that
 * instance and the pipe would just close; detect it first.
 *
 * - Windows: Chrome keeps `<dir>\lockfile` open (delete-on-close) without
 *   sharing write access; opening it for writing fails with EBUSY/EPERM.
 * - macOS/Linux: `<dir>/SingletonLock` is a symlink to `<host>-<pid>`.
 *
 * @module
 */

import { closeSync, openSync, readlinkSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";

/** Result of {@link checkProfileLock}. */
export interface ProfileLockState {
  /** `true` when another Chrome holds the profile. */
  inUse: boolean;
  /** Owner pid when known (macOS/Linux). */
  pid?: number;
  /** Owner host when known (macOS/Linux). */
  host?: string;
  /** Lock file inspected. */
  lockPath: string;
}

/** Injectable bits for tests. */
export interface ProfileLockDeps {
  /** Platform (default `process.platform`). */
  platform?: NodeJS.Platform;
  /** Opens and closes a file; throws like `fs.openSync`. */
  probeOpen?: (path: string) => void;
  /** Reads a symlink; throws like `fs.readlinkSync`. */
  readlink?: (path: string) => string;
  /** Local host name. */
  host?: string;
  /** `true` if `pid` is alive. */
  alive?: (pid: number) => boolean;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Inspects the lock of `userDataDir` without changing anything. */
export function checkProfileLock(userDataDir: string, deps: ProfileLockDeps = {}): ProfileLockState {
  const platform = deps.platform ?? process.platform;
  if (platform === "win32") {
    const lockPath = join(userDataDir, "lockfile");
    const probe =
      deps.probeOpen ??
      ((p: string) => {
        // Read-only opens succeed while Chrome runs; asking for write access does not
        // (measured on Chrome 157/Windows 11: "r" ok, "r+" EBUSY). "r+" never creates or truncates.
        closeSync(openSync(p, "r+"));
      });
    try {
      probe(lockPath);
      return { inUse: false, lockPath };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      return { inUse: code === "EBUSY" || code === "EPERM" || code === "EACCES", lockPath };
    }
  }
  const lockPath = join(userDataDir, "SingletonLock");
  let target: string;
  try {
    target = (deps.readlink ?? readlinkSync)(lockPath);
  } catch {
    return { inUse: false, lockPath };
  }
  const m = /^(.*)-(\d+)$/.exec(target);
  if (!m) return { inUse: true, lockPath };
  const host = m[1];
  const pid = Number(m[2]);
  const localHost = deps.host ?? hostname();
  if (host !== localHost) return { inUse: true, pid, host, lockPath }; // another machine (shared disk): be safe
  return { inUse: (deps.alive ?? pidAlive)(pid), pid, host, lockPath };
}
