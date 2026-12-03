#!/usr/bin/env node
/**
 * Local check BEFORE starting the release workflow. Every Actions minute costs, and
 * most past failures were things a local check sees: the version, the release notes, a stale
 * Cargo.lock (`--locked`), a missing secret, a tag that already exists, an unpushed branch.
 * Runs nothing on GitHub and never reads a secret's value (names only, through `gh secret list`).
 *
 *   node scripts/release/preflight.mjs --expect 0.1.0-beta.7 [--mode check|dry-run|publish]
 *        [--platform all|mac|win] [--no-notarize] [--ref <branch>] [--offline]
 *
 * --offline skips everything that asks GitHub (secrets, variable, releases repo, remote branch).
 * Exit 0 when every check passed; prints the `gh workflow run` line to use (it does not run it).
 *
 * @module
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { parseArgs, repoRoot } from "./lib.mjs";

const a = parseArgs(process.argv.slice(2), ["offline", "no-notarize"]);
const mode = a.mode ?? "check";
const platform = a.platform ?? "all";
const notarize = a.noNotarize !== true;
const expect = a.expect;
/**
 * The repository that builds releases (`owner/name`): GITHUB_REPOSITORY in Actions, else the `origin` remote.
 * Its secret and variable names are checked below; the published releases repository is a separate one.
 */
const repo = process.env.GITHUB_REPOSITORY || originRepo();
function originRepo() {
  const r = spawnSync("git", ["remote", "get-url", "origin"], { cwd: repoRoot, encoding: "utf8" });
  const m = /github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?\s*$/.exec(r.stdout ?? "");
  if (!m) throw new Error("cannot tell the build repository: set GITHUB_REPOSITORY=<owner>/<name>");
  return m[1];
}

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok });
  console.log(`${ok ? "ok  " : "FAIL"}  ${name}${detail ? ` - ${detail}` : ""}`);
  return ok;
}
// No shell, also on Windows: through cmd.exe the unquoted `C:\Program Files\nodejs\node.exe` failed
// (sync-version and check:lock always FAILed), and a missing tool exited 1 instead of ENOENT, so a missing
// actionlint was a FAIL instead of a skip. git, gh, cargo and actionlint are .exe files: no shell is needed.
function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { cwd: repoRoot, encoding: "utf8", ...opts });
  return { ok: r.status === 0, out: `${r.stdout ?? ""}${r.stderr ?? ""}`.trim(), missing: r.error?.code === "ENOENT" };
}

if (!["check", "dry-run", "publish"].includes(mode)) throw new Error(`--mode is check, dry-run or publish (got ${mode})`);
if (!["all", "mac", "win"].includes(platform)) throw new Error(`--platform is all, mac or win (got ${platform})`);
if (typeof expect !== "string") throw new Error("--expect <version> is required (the workflow's expect_version)");

// 1. version: package.json, every synced file, and the input the workflow will check
const version = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")).version;
check("expect_version matches package.json", version === expect, `package.json ${version}, --expect ${expect}`);
const sync = run(process.execPath, ["scripts/sync-version.mjs", "--check"]);
check("versions in sync (sync-version --check)", sync.ok, sync.ok ? "" : sync.out.split("\n").slice(-3).join(" / "));

// 2. publish: the notes file the check job looks for, and no macOS-only publish
const notes = `packaging/public/release-notes/${platform === "win" ? `${version}-win` : version}.md`;
if (mode === "publish") {
  check("publish takes platform all or win", platform !== "mac");
  check(`release notes ${notes}`, existsSync(join(repoRoot, notes)), "the check job stops at once without it");
}

// 3. lock files: npm ci and cargo --locked fail on a stale lock (run 45526157965)
const lock = run(process.execPath, ["scripts/check-lock.mjs"]);
check("package-lock.json (check:lock)", lock.ok, lock.ok ? "" : lock.out.split("\n").slice(-2).join(" / "));
const cargo = run("cargo", ["metadata", "--locked", "--format-version", "1", "--no-deps"], { cwd: join(repoRoot, "apps", "menubar") });
if (cargo.missing) console.log("skip  apps/menubar/Cargo.lock (cargo not installed)");
else check("apps/menubar/Cargo.lock is current (cargo --locked)", cargo.ok, cargo.ok ? "" : cargo.out.split("\n").find((l) => /error/.test(l)) ?? "");

// 4. workflow syntax (actionlint when installed; not installed here on purpose)
const lint = run("actionlint", [".github/workflows/release.yml"]);
if (lint.missing) console.log("skip  actionlint (not installed)");
else check("actionlint release.yml", lint.ok, lint.ok ? "" : lint.out.split("\n")[0]);

// 5. the working tree is what GitHub will build: clean, pushed
const dirty = run("git", ["status", "--porcelain", "--untracked-files=no"]);
check("no uncommitted changes to tracked files", dirty.ok && dirty.out === "", dirty.out.split("\n")[0] ?? "");
const ref = a.ref ?? run("git", ["rev-parse", "--abbrev-ref", "HEAD"]).out;
const head = run("git", ["rev-parse", "HEAD"]).out;

if (a.offline !== true) {
  const remote = run("git", ["ls-remote", "origin", `refs/heads/${ref}`]);
  const remoteSha = remote.out.split(/\s+/)[0] ?? "";
  check(`origin/${ref} is this commit`, remote.ok && remoteSha === head, remoteSha ? `origin ${remoteSha.slice(0, 8)}, local ${head.slice(0, 8)}` : "branch not on origin (push it first)");

  // 6. secret and variable NAMES (values are never read)
  const secrets = run("gh", ["secret", "list", "--repo", repo]);
  const vars = run("gh", ["variable", "list", "--repo", repo]);
  const have = new Set([...secrets.out.split("\n"), ...vars.out.split("\n")].map((l) => l.split(/\s+/)[0]).filter(Boolean));
  const need = [];
  if (mode !== "check") {
    need.push("RELEASE_SIGNING_KEY");
    if (platform !== "win") {
      need.push("APPLE_CERTIFICATE", "APPLE_CERTIFICATE_PASSWORD", "APPLE_SIGNING_IDENTITY");
      if (notarize) need.push("APPLE_API_ISSUER", "APPLE_API_KEY", "APPLE_API_PRIVATE_KEY");
    }
    if (mode === "publish") need.push("RELEASES_TOKEN", "RELEASES_REPO");
  }
  if (!secrets.ok) check("gh secret list", false, secrets.out.split("\n")[0]);
  else {
    const missing = need.filter((n) => !have.has(n));
    check(`secrets/variable for ${mode} ${platform}`, missing.length === 0, missing.length ? `not set: ${missing.join(" ")} (see the release signing setup notes)` : need.length ? need.join(" ") : "none needed");
  }

  // 7. publish: the tag must not exist yet in the releases repository
  if (mode === "publish") {
    const relRepo = vars.out.split("\n").map((l) => l.split(/\s+/)).find((p) => p[0] === "RELEASES_REPO")?.[1] ?? "d2wolab/wwt-lite-releases";
    const tag = platform === "win" ? `v${version}-win` : `v${version}`;
    const view = run("gh", ["release", "view", tag, "--repo", relRepo]);
    check(`tag ${tag} not yet in ${relRepo}`, !view.ok, view.ok ? "already exists: publish would stop" : "");
  }
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
console.log("Actions billing / spending limit cannot be read with the repo token: check github.com/settings/billing before the run (run 45775219959 was refused for it).");
if (failed.length) process.exit(1);
console.log(`\nStart it with (not run here):\n  gh workflow run release.yml --repo ${repo} --ref ${ref} -f expect_version=${version} -f mode=${mode} -f platform=${platform}${notarize ? "" : " -f notarize=false"}`);
