#!/usr/bin/env node
/**
 * `npm run check:lock` — fails when package-lock.json does not match the
 * workspace package.json files, which is what makes a clean `npm ci` fail with
 * "package.json and package-lock.json are not in sync".
 *
 * Checks, without touching the network or node_modules:
 * - the lock's root entry lists the same workspaces and devDependencies as package.json;
 * - every workspace folder that has a package.json is in the lock, with the same
 *   name, version, dependencies, devDependencies, optionalDependencies, peerDependencies;
 * - every workspace is linked as node_modules/<name>;
 * - every non-workspace dependency named by a workspace is present in the lock.
 * Missing workspace folders (listed but not created yet) are allowed.
 *
 * Fix: run `npm install` at the repository root and commit package-lock.json.
 * Runs first in `npm test`, so a session that adds a package sees it before merging.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const readJson = (p) => JSON.parse(readFileSync(p, "utf8"));
const pkg = readJson(join(root, "package.json"));
const lock = readJson(join(root, "package-lock.json"));
const problems = [];
const DEP_FIELDS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];

const same = (a = {}, b = {}) => JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort());

const lockRoot = lock.packages?.[""] ?? {};
if (JSON.stringify(lockRoot.workspaces ?? []) !== JSON.stringify(pkg.workspaces ?? [])) {
  problems.push("root workspaces differ between package.json and package-lock.json");
}
for (const field of DEP_FIELDS) {
  if (!same(pkg[field], lockRoot[field])) problems.push(`root ${field} differ`);
}

const workspaceNames = new Set();
for (const ws of pkg.workspaces ?? []) {
  const manifest = join(root, ws, "package.json");
  if (!existsSync(manifest)) continue;
  const wp = readJson(manifest);
  workspaceNames.add(wp.name);
  const entry = lock.packages?.[ws];
  if (!entry) {
    problems.push(`${ws} (${wp.name}) is missing from package-lock.json`);
    continue;
  }
  if (entry.name !== wp.name) problems.push(`${ws}: lock name ${entry.name} != ${wp.name}`);
  if (entry.version !== wp.version) problems.push(`${ws}: lock version ${entry.version} != ${wp.version}`);
  for (const field of DEP_FIELDS) {
    if (!same(wp[field], entry[field])) problems.push(`${ws}: ${field} differ from the lock`);
  }
  const link = lock.packages?.[`node_modules/${wp.name}`];
  if (!link || !link.link || link.resolved !== ws) problems.push(`${wp.name} is not linked to ${ws} in the lock`);
}

for (const ws of pkg.workspaces ?? []) {
  const manifest = join(root, ws, "package.json");
  if (!existsSync(manifest)) continue;
  const wp = readJson(manifest);
  for (const field of ["dependencies", "optionalDependencies"]) {
    for (const dep of Object.keys(wp[field] ?? {})) {
      if (workspaceNames.has(dep)) continue;
      if (!lock.packages?.[`node_modules/${dep}`] && !lock.packages?.[`${ws}/node_modules/${dep}`]) {
        problems.push(`${ws}: dependency ${dep} is not in the lock`);
      }
    }
  }
}

if (problems.length) {
  console.error("package-lock.json is out of sync:\n  - " + problems.join("\n  - "));
  console.error("Fix: run `npm install` at the repository root and commit package-lock.json.");
  process.exit(1);
}
console.log(`package-lock.json in sync (${workspaceNames.size} workspaces)`);
