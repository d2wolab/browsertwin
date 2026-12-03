#!/usr/bin/env node
/**
 * `npm run package:win` / `npm run package:mac` → `scripts/release/package.mjs --installer`
 * Checks that the platform matches (a Windows installer is built on
 * Windows, a macOS pkg on macOS) and that the release scripts are present, then
 * forwards the remaining arguments.
 *
 *   node scripts/run-release.mjs <win|mac> [package.mjs options]
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const [target, ...rest] = process.argv.slice(2);
const want = { win: "win32", mac: "darwin" }[target];
if (!want) {
  console.error("usage: node scripts/run-release.mjs <win|mac> [options]");
  process.exit(2);
}
if (process.platform !== want) {
  console.error(`package:${target} must run on ${want === "win32" ? "Windows" : "macOS"} (this is ${process.platform}).`);
  process.exit(2);
}
const entry = join(root, "scripts", "release", "package.mjs");
if (!existsSync(entry)) {
  console.error("scripts/release/package.mjs is not in this checkout yet release scripts.");
  process.exit(1);
}
const r = spawnSync(process.execPath, [entry, "--installer", ...rest], { stdio: "inherit" });
process.exit(r.status ?? 1);
