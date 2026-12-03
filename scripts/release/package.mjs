#!/usr/bin/env node
/**
 * Release packaging entry (`npm run package:win` / `package:mac` once the root scripts exist):
 *
 *   node scripts/release/package.mjs [--installer] [--skip-sea] [--with-menubar] [--skip-notarize]
 *
 * 1. notices up to date + brand check; 2. unpacked bundle (the primary deliverable);
 * 3. `dist/release/wwt-lite-<ver>-<os>-<arch>.zip|tar.gz` and a local `latest.json` (for
 *    `wwt-browser upgrade --from`); 4. with `--installer`: Windows Inno Setup / macOS pkg
 *    (the Windows step reports "tool missing" instead of installing Inno Setup).
 * `--with-menubar` (or `WWT_WITH_MENUBAR=1`) also builds the menu bar app into the bundle (needs cargo).
 *
 * One-line install:
 *  - file-list check (check-files.mjs): no vendored folder, no file named after the older product;
 *  - release assets with FIXED names (`wwt-lite-mac-arm64.tar.gz`, `wwt-lite-win-x64.zip`; the folder
 *    inside keeps the version), `VERSION`, the one-line scripts `install.sh` / `install.ps1`, and
 *    `dist/release/SHA256SUMS` (`<sha256>  <file>`, `shasum -a 256 -c` format) merged across platforms.
 *    Upload the whole folder as the assets of one GitHub release of d2wolab/wwt-lite-releases (BASE);
 *  - macOS with WWT_MAC_APP_CERT: the bundle is Developer ID signed (build-bundle.mjs), then notarized
 *    (WWT_NOTARY_PROFILE) and the menu bar app stapled before the archive is made. Without the profile
 *    the run STOPS (exit 3) with the `xcrun notarytool store-credentials` hint, unless --skip-notarize.
 * Nothing is uploaded anywhere.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import { buildBundle } from "./build-bundle.mjs";
import { checkBrand } from "./check-brand.mjs";
import { checkBundleFiles } from "./check-files.mjs";
import { rewriteBundleManifest } from "./manifest.mjs";
import { EXIT_NO_NOTARY_PROFILE, notarizeBundleMac } from "./sign-mac.mjs";
import { parseArgs, repoRoot, target } from "./lib.mjs";
import { loadReleaseKeys } from "./release-keys.mjs";
import { renderInstallPs1, renderInstallSh } from "./render-oneline.mjs";

function node(script, args = []) {
  const r = spawnSync(process.execPath, [join(repoRoot, "scripts", "release", script), ...args], { stdio: "inherit" });
  if (r.status !== 0) throw new Error(`${script} failed (exit ${r.status})`);
}

/**
 * Merges `entries` into a SHA256SUMS text: same file name replaced; an older archive of the same
 * platform/arch (`-<os>-<arch>.tar.gz|zip`) dropped, so BASE always holds one build per target
 * (under the names given in this call).
 * @param {string} text existing file ("" when none)
 * @param {{name: string, sha256: string}[]} entries
 */
export function mergeSha256Sums(text, entries) {
  const target = (n) => /-((?:mac|win)-(?:x64|arm64))\.(?:tar\.gz|zip)$/.exec(n)?.[1];
  const keep = new Map();
  for (const line of text.split(/\r?\n/)) {
    const m = /^([0-9a-f]{64}) [ *](.+)$/.exec(line.trim());
    if (m) keep.set(m[2], m[1]);
  }
  // (the same build may come under several names in one call: btwin-… and the 0.1.0-beta.1 wwt-lite-…)
  const names = new Set(entries.map((e) => e.name));
  for (const e of entries) {
    const t = target(e.name);
    if (t) for (const n of [...keep.keys()]) if (!names.has(n) && target(n) === t) keep.delete(n);
    keep.set(e.name, e.sha256);
  }
  return [...keep.entries()].sort(([x], [y]) => x.localeCompare(y)).map(([n, h]) => `${h}  ${n}`).join("\n") + "\n";
}

if (process.argv[1] && import.meta.filename === process.argv[1]) await main();

async function main() {
const a = parseArgs(process.argv.slice(2), ["installer", "skip-sea", "with-menubar", "skip-notarize"]);
const t = target();
node("gen-notices.mjs", ["--check"]);
const { dir, version } = await buildBundle({ skipSea: a.skipSea === true, withMenubar: a.withMenubar === true || process.env.WWT_WITH_MENUBAR === "1" });
const brand = checkBrand([join(dir, "skills"), join(dir, "sdk", "btwin"), join(dir, "install"), join(repoRoot, "packaging")]);
if (brand.violations.length) throw new Error(`brand check failed: ${brand.violations[0].file}:${brand.violations[0].line}`);
const names = checkBundleFiles(dir);
if (names.violations.length) throw new Error(`file-list check failed (vendored or older-product files in the bundle): ${names.violations.slice(0, 5).join(", ")}`);
console.log("file-list check: ok");

// macOS: notarize a Developer ID signed bundle before it is archived
const bundleManifest = JSON.parse(readFileSync(join(dir, "wwt-bundle.json"), "utf8"));
if (t.platform === "darwin" && bundleManifest.signed?.mac) {
  if (a.skipNotarize) console.log("notarization skipped (--skip-notarize): signed but NOT notarized");
  else {
    const n = notarizeBundleMac(dir);
    if (!n.notarized) {
      console.error(`\nSTOP: the bundle is signed, but not notarized.\n${n.reason}\n(or pass --skip-notarize for a signed, un-notarized test build)`);
      process.exit(EXIT_NO_NOTARY_PROFILE);
    }
    if (n.stapled) await rewriteBundleManifest(dir); // stapling added the ticket to the .app
    console.log(`notarized (stapled menu bar app: ${n.stapled})`);
  }
}

const releaseDir = join(repoRoot, "dist", "release");
mkdirSync(releaseDir, { recursive: true });
const ext = t.platform === "win32" ? "zip" : "tar.gz";
// fixed asset name (no version) so `<BASE>/btwin-mac-arm64.tar.gz` works with GitHub's latest/download;
// plus the same bytes under the 0.1.0-beta.1 name (`wwt-lite-mac-arm64.tar.gz`) for its `upgrade` and old links;
// the folder inside still carries the version. VERSION (listed in SHA256SUMS) tells upgrade what BASE has.
void ext;
const archive = join(releaseDir, t.assetName);
rmSync(archive, { force: true });
const tarBin = t.platform === "win32" ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";
// macOS: no AppleDouble/xattr entries (quarantine, provenance) in the archive
const tarArgs = t.platform === "win32" ? ["-a", "-cf", archive] : ["--no-mac-metadata", "-czf", archive];
const r = spawnSync(tarBin, [...tarArgs, "-C", dirname(dir), t.bundleName(version)], { stdio: "inherit" });
if (r.status !== 0) throw new Error("archive failed");
const sha256 = createHash("sha256").update(readFileSync(archive)).digest("hex");
const latestFile = join(releaseDir, "latest.json");
let releases = [];
try {
  releases = JSON.parse(readFileSync(latestFile, "utf8")).releases.filter((x) => !(x.platform === t.platform && x.arch === t.arch));
} catch {
  /* first run */
}
releases.push({ platform: t.platform, arch: t.arch, url: t.assetName, sha256 });
writeFileSync(latestFile, JSON.stringify({ schema: 1, version, releases }, null, 2) + "\n");

// one-line install scripts + SHA256SUMS
writeFileSync(join(releaseDir, "VERSION"), `${version}\n`);
const legacyArchive = join(releaseDir, t.legacyAssetName);
rmSync(legacyArchive, { force: true });
copyFileSync(archive, legacyArchive);
const sumEntries = [{ name: basename(archive), sha256 }, { name: basename(legacyArchive), sha256 }, { name: "VERSION", sha256: createHash("sha256").update(`${version}\n`).digest("hex") }];
// the scripts get the release public keys and the Team ID written in (packaging/keys/release-keys.json)
const releaseKeys = loadReleaseKeys();
for (const [f, render] of [["install.sh", renderInstallSh], ["install.ps1", renderInstallPs1]]) {
  const src = join(repoRoot, "packaging", "oneline", f);
  if (!existsSync(src)) continue;
  // BTWIN_ONELINE_BASE: a Windows-only release's own folder (release.yml), the default of install.ps1
  const text = render(readFileSync(src, "utf8"), releaseKeys, { base: process.env.BTWIN_ONELINE_BASE || undefined });
  writeFileSync(join(releaseDir, f), text);
  sumEntries.push({ name: f, sha256: createHash("sha256").update(text).digest("hex") });
}
if (releaseKeys.keys.length === 0) console.log("note: packaging/keys/release-keys.json has no release key yet: the one-line scripts and `btwin upgrade` refuse this release until SHA256SUMS is signed with a pinned key");
// Claude Desktop extension (packaging/mcpb): same file on every platform
const mcpb = join(releaseDir, "btwin.mcpb");
const mb = spawnSync(process.execPath, [join(repoRoot, "packaging", "mcpb", "build.mjs"), "--out", mcpb, "--version", version], { stdio: "inherit" });
if (mb.status !== 0) throw new Error("packaging/mcpb/build.mjs failed");
const mcpbSha = createHash("sha256").update(readFileSync(mcpb)).digest("hex");
copyFileSync(mcpb, join(releaseDir, "wwt-lite.mcpb")); // old download link
sumEntries.push({ name: "btwin.mcpb", sha256: mcpbSha }, { name: "wwt-lite.mcpb", sha256: mcpbSha });
const sumsFile = join(releaseDir, "SHA256SUMS");
writeFileSync(sumsFile, mergeSha256Sums(existsSync(sumsFile) ? readFileSync(sumsFile, "utf8") : "", sumEntries));
// SHA256SUMS changed: an old signature no longer matches. Signing is a separate step on the final
// SHA256SUMS of all platforms (sign-sums.mjs; in CI the publish job), never with a key in the repo.
rmSync(join(releaseDir, "SHA256SUMS.sig"), { force: true });
console.log(`archive: ${archive}\nsha256:  ${sha256}\nlatest:  ${latestFile}\nsums:    ${sumsFile}`);

if (a.installer) {
  if (t.platform === "win32") node("build-installer-win.mjs", ["--bundle", dir]);
  else node("build-pkg-mac.mjs", ["--bundle", dir]);
}
}
