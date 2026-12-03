/**
 * "Is a Chrome using this user-data-dir?" probe. Same signals as the daemon's
 * Chrome module (Windows `lockfile` held without write sharing; POSIX
 * `SingletonLock` symlink to `<host>-<pid>`), kept here so this package stays
 * independent of the daemon. Read-only.
 *
 * @module
 */

import { closeSync, existsSync, openSync, readlinkSync } from "node:fs";
import { join } from "node:path";

/** Returns `true` when a Chrome appears to hold `userDataDir`. */
export type InUseProbe = (userDataDir: string) => boolean;

/** Default probe for the running platform. */
export function defaultInUse(platform: NodeJS.Platform = process.platform): InUseProbe {
  return (dir) => {
    if (platform === "win32") {
      const lock = join(dir, "lockfile");
      if (!existsSync(lock)) return false;
      try {
        closeSync(openSync(lock, "r+"));
        return false;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        return code === "EBUSY" || code === "EPERM" || code === "EACCES";
      }
    }
    try {
      const target = readlinkSync(join(dir, "SingletonLock"));
      const pid = Number(target.slice(target.lastIndexOf("-") + 1));
      if (!Number.isInteger(pid) || pid <= 0) return true;
      try {
        process.kill(pid, 0);
        return true;
      } catch (err) {
        return (err as NodeJS.ErrnoException).code === "EPERM";
      }
    } catch {
      return false;
    }
  };
}
