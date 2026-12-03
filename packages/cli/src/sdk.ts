/**
 * SDK / guide resolution for `skill` (and as a hint for `nodejs`): `--sdk-path` →
 * `WWT_SDK_PATH` (debug override) → bundled. Same rule as the daemon's `sdk-locate`.
 * @module
 */

import { existsSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { GUIDE_SOURCE_FOLDER, NAMES, guidePlatform } from "@wwt/protocol/paths";
import type { PlatformInfo } from "@wwt/protocol/paths";

/** Where an SDK folder came from. */
export type SdkSource = "sdk-path" | "env" | "bundled";

/** A resolved SDK. */
export interface ResolvedSdk {
  /** SDK folder (contains `index.js`). */
  dir: string;
  /** Origin. */
  source: SdkSource;
}

/** `--sdk-path` accepts the `index.js` file or its folder; returns the folder. */
export function sdkDirFromArg(arg: string): string {
  const absolute = resolve(arg);
  try {
    if (statSync(absolute).isDirectory()) return absolute;
  } catch {
    // fall through: treat as a file path
  }
  return dirname(absolute);
}

/**
 * Resolves the SDK folder.
 * @param sdkPathArg Value of `--sdk-path`.
 * @param platform Platform (env).
 * @param moduleDir Folder of the running CLI (to find the bundled SDK).
 * @param execPath Path of the running executable.
 */
export function resolveSdk(sdkPathArg: string | undefined, platform: PlatformInfo, moduleDir: string, execPath: string = process.execPath): ResolvedSdk | undefined {
  if (sdkPathArg) return { dir: sdkDirFromArg(sdkPathArg), source: "sdk-path" };
  const env = platform.env.WWT_SDK_PATH;
  if (env) return { dir: sdkDirFromArg(env), source: "env" };
  const candidates = [join(dirname(execPath), "sdk"), join(dirname(execPath), "..", "sdk")];
  let dir = moduleDir;
  for (let i = 0; i < 8; i += 1) {
    candidates.push(join(dir, "sdk"), join(dir, "dist", "sdk"));
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  const found = candidates.find((candidate) => existsSync(join(candidate, "index.js")));
  return found ? { dir: resolve(found), source: "bundled" } : undefined;
}

/** Guide file candidates for an SDK folder, in order (rendered `btwin/` first, then the raw `guide/`). */
export function guideCandidates(sdkDir: string, platform: PlatformInfo): string[] {
  const os = guidePlatform(platform);
  return [
    join(sdkDir, NAMES.skill, `SKILL.${os}.md`),
    join(sdkDir, GUIDE_SOURCE_FOLDER, `SKILL.${os}.md`),
    join(sdkDir, NAMES.skill, "SKILL.md"),
    join(sdkDir, GUIDE_SOURCE_FOLDER, "SKILL.md"),
  ];
}
