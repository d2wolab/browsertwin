#!/usr/bin/env node
/**
 * `npm test` of the public source copy, and `npm run test:oss` here.
 *
 *   node scripts/test-oss.mjs [--flavour full|engine]
 *
 * Runs the same checks as the root `npm test` (lock, version sync, unit tests of every workspace,
 * root unit tests, contract suite) but only on the test files that exist in the public copy.
 * In this repository the allow-list (scripts/release/oss-manifest.mjs, private) decides which
 * files those are; in the public copy the manifest is absent and every test file present runs.
 * No real browser is started.
 */
import { spawnSync } from "node:child_process";
import { existsSync, globSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const argv = process.argv.slice(2);
const flavour = argv.includes("--flavour") ? argv[argv.indexOf("--flavour") + 1] : "full";

/** @type {(rel: string) => boolean} */
let inCopy = () => true;
const manifestFile = join(root, "scripts", "release", "oss-manifest.mjs");
if (existsSync(manifestFile)) {
  const { manifest, classify } = await import(pathToFileURL(manifestFile).href);
  const m = manifest(flavour);
  inCopy = (rel) => classify(m, rel) === "include";
  console.log(`test-oss: running the tests of the public copy (${flavour})`);
}

const rel = (abs) => relative(root, abs).split("\\").join("/");
let failed = 0;

function run(label, args, cwd = root) {
  console.log(`\n> ${label}`);
  const r = spawnSync(process.execPath, args, { cwd, stdio: "inherit" });
  if (r.status !== 0) {
    failed++;
    console.error(`test-oss: ${label} failed (exit ${r.status})`);
  }
}

if (inCopy("scripts/check-lock.mjs")) run("check-lock", [join(root, "scripts", "check-lock.mjs")]);
if (inCopy("scripts/sync-version.mjs")) run("sync-version --check", [join(root, "scripts", "sync-version.mjs"), "--check"]);

// Workspaces: each package's own `test` glob, run from the package folder like `npm test --workspaces`.
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
for (const ws of pkg.workspaces ?? []) {
  const dir = join(root, ws);
  const pj = join(dir, "package.json");
  if (!existsSync(pj) || !inCopy(rel(pj))) continue;
  const script = JSON.parse(readFileSync(pj, "utf8")).scripts?.test;
  if (!script) continue;
  const m = /node --test "([^"]+)"/.exec(script);
  if (!m) throw new Error(`${ws}: unexpected test script ${script}`);
  const files = globSync(m[1], { cwd: dir }).filter((f) => inCopy(rel(join(dir, f)))).sort();
  if (files.length) run(`${ws} (${files.length} files)`, ["--test", ...files], dir);
}

// Root unit tests (the folders of the root `npm test` that are public).
const rootGlobs = ["test/lib/*.test.mjs", "scripts/release/test/*.test.mjs"];
const rootFiles = [...new Set(rootGlobs.flatMap((g) => globSync(g, { cwd: root })))]
  .map((f) => f.split("\\").join("/"))
  .filter(inCopy)
  .sort();
if (rootFiles.length) run(`root unit tests (${rootFiles.length} files)`, ["--test", ...rootFiles]);

if (inCopy("test/contract/index.mjs")) run("contract suite", ["--test", "test/contract/index.mjs"]);

if (failed) {
  console.error(`\ntest-oss: ${failed} group(s) failed`);
  process.exit(1);
}
console.log("\ntest-oss: all groups passed");
