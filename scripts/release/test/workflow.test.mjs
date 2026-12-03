// Static checks of .github/workflows/release.yml: mistakes here cost a whole Actions run.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { repoRoot } from "../lib.mjs";

const yml = readFileSync(join(repoRoot, ".github", "workflows", "release.yml"), "utf8");
const preflight = readFileSync(join(repoRoot, "scripts", "release", "preflight.mjs"), "utf8");

/** The text of one job (from `  <name>:` to the next job). */
function job(name) {
  const m = new RegExp(`^  ${name}:\\n([\\s\\S]*?)(?=^  [a-z-]+:\\n|(?![\\s\\S]))`, "m").exec(yml);
  assert.ok(m, `job ${name}`);
  return m[1];
}
const jobIf = (name) => /^    if: (.*)$/m.exec(job(name))?.[1] ?? "";

test("workflow: jobs after a platform-skipped build still run (no implicit success() over a skipped mac/win)", () => {
  // platform win skips mac: a job whose `if` lacks a status function is then skipped too, even when its own needs succeeded
  for (const name of ["sign", "publish"]) assert.match(jobIf(name), /!cancelled\(\)/, `${name} if`);
  assert.match(jobIf("publish"), /needs\.sign\.result == 'success'/);
});

test("workflow: every secret used is in the header list and in preflight's needs", () => {
  const used = new Set([...yml.matchAll(/secrets\.([A-Z_]+)/g)].map((m) => m[1]));
  assert.ok(used.size >= 8);
  const header = yml.split("\nname: release")[0];
  for (const s of used) {
    assert.ok(header.includes(s), `${s} documented in the header`);
    assert.ok(preflight.includes(`"${s}"`), `${s} checked by preflight.mjs`);
  }
  assert.ok(preflight.includes('"RELEASES_REPO"') && yml.includes("vars.RELEASES_REPO"));
});

test("workflow: the CI notary profile's keychain reaches notarytool submit", () => {
  assert.match(yml, /WWT_NOTARY_KEYCHAIN=\$RUNNER_TEMP\/build\.keychain-db/);
  assert.match(readFileSync(join(repoRoot, "scripts", "release", "sign-mac.mjs"), "utf8"), /WWT_NOTARY_KEYCHAIN/);
});
