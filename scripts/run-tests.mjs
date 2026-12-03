#!/usr/bin/env node
/**
 * `node scripts/run-tests.mjs [node --test options] <glob>...`
 *
 * Runs `node --test` on every file the globs match and silently skips globs that
 * match nothing, so the root `npm test` can name test folders of packages that
 * are not in this checkout yet (e.g. `scripts/release/test`) without failing.
 * Options starting with `--` are passed to `node --test` unchanged.
 * Exits with node's exit code; exits 0 when no file matched at all.
 */
import { spawnSync } from "node:child_process";
import { globSync } from "node:fs";

const args = process.argv.slice(2);
const options = args.filter((a) => a.startsWith("--"));
const globs = args.filter((a) => !a.startsWith("--"));
const files = [...new Set(globs.flatMap((g) => globSync(g)))].sort();
if (files.length === 0) {
  console.log(`run-tests: no test files matched ${globs.join(" ")}`);
  process.exit(0);
}
const r = spawnSync(process.execPath, ["--test", ...options, ...files], { stdio: "inherit" });
process.exit(r.status ?? 1);
