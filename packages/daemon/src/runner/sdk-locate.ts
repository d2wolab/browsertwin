/**
 * Where the SDK bundle lives:
 * `--sdk-path` → debug override `WWT_SDK_PATH` → bundled (`<install>/<version>/sdk`,
 * or the repo's `dist/sdk` during development).
 * @module
 */

import { existsSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Env var that overrides the bundled SDK (debug / E2E). */
export const SDK_PATH_ENV = "WWT_SDK_PATH";

/** Turns a user-given `--sdk-path` (an `index.js` or its folder) into the entry file path. */
export function normalizeSdkEntry(sdkPath: string): string {
  const absolute = resolve(sdkPath);
  try {
    if (statSync(absolute).isDirectory()) return join(absolute, "index.js");
  } catch {
    // not existing: return as given, the import will report it
  }
  return absolute;
}

/**
 * Finds the bundled SDK entry.
 * @param fromDir Folder to search upward from (default: this module's folder).
 * @param env Environment.
 * @returns Absolute `index.js` path, or undefined.
 */
export function findBundledSdk(fromDir: string = dirname(fileURLToPath(import.meta.url)), env: Record<string, string | undefined> = process.env): string | undefined {
  const override = env[SDK_PATH_ENV];
  if (override) return normalizeSdkEntry(override);
  let dir = fromDir;
  for (let i = 0; i < 8; i += 1) {
    for (const candidate of [join(dir, "sdk", "index.js"), join(dir, "dist", "sdk", "index.js")]) {
      if (existsSync(candidate)) return candidate;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}
