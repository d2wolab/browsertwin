/**
 * Sign-in detection by presence only. Reads `Local State`
 * structure and checks account-storage files; never returns, logs or stores
 * an account name, id or any value.
 *
 * @module
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/** Result of {@link readSigninStatus}. */
export interface SigninStatus {
  /** Local State has a signed-in account entry for some profile folder. */
  signedIn: boolean;
  /** `AccountBookmarks` or `Login Data For Account` exists. */
  accountStorage: boolean;
  /** `signedIn && accountStorage`: what the first-run flow waits for. */
  complete: boolean;
}

const ACCOUNT_STORAGE_FILES = ["AccountBookmarks", "Login Data For Account"] as const;

function nonEmpty(v: unknown): boolean {
  return typeof v === "string" ? v.length > 0 : typeof v === "number";
}

/**
 * Presence check of the signed-in account entry in a parsed `Local State`.
 * @param localState Parsed JSON (any shape).
 */
export function localStateHasAccount(localState: unknown): boolean {
  const cache = (localState as { profile?: { info_cache?: unknown } } | null)?.profile?.info_cache;
  if (!cache || typeof cache !== "object") return false;
  for (const entry of Object.values(cache as Record<string, unknown>)) {
    const e = entry as Record<string, unknown> | null;
    if (e && typeof e === "object" && (nonEmpty(e.gaia_id) || nonEmpty(e.user_name))) return true;
  }
  return false;
}

/**
 * Reads the sign-in state of a user-data-dir. Safe while Chrome runs (read-only,
 * tolerant of half-written files).
 * @param userDataDir Profile folder.
 */
export function readSigninStatus(userDataDir: string): SigninStatus {
  let signedIn = false;
  try {
    signedIn = localStateHasAccount(JSON.parse(readFileSync(join(userDataDir, "Local State"), "utf8")));
  } catch {
    signedIn = false;
  }
  const accountStorage = ACCOUNT_STORAGE_FILES.some((name) => {
    const p = join(userDataDir, "Default", name);
    try {
      return existsSync(p) && statSync(p).size > 0;
    } catch {
      return false;
    }
  });
  return { signedIn, accountStorage, complete: signedIn && accountStorage };
}
