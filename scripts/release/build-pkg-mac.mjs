#!/usr/bin/env node
/**
 * macOS .pkg: sign the binaries, pkgbuild (version folder under the user's Library), productbuild
 * (current-user-home domain), productsign, notarize and staple. Runs ONLY on macOS; it has not been
 * run (no Mac on the development PC). Certificates come from the environment, never from files in
 * the repository:
 *
 *   WWT_MAC_APP_CERT        "Developer ID Application: ..." identity (codesign of wwt-browser, node)
 *   WWT_MAC_INSTALLER_CERT  "Developer ID Installer: ..." identity (productsign)
 *   WWT_NOTARY_PROFILE      keychain profile created with `xcrun notarytool store-credentials`
 *
 * Without WWT_MAC_APP_CERT the binaries are signed ad hoc (`-`) and the pkg is left unsigned and not
 * notarized (development build; Gatekeeper will warn). The pkg is the secondary path (the one-line
 * install is primary); productsign stays optional, there is no Installer certificate yet.
 *
 *   node scripts/release/build-pkg-mac.mjs [--bundle <dir>] [--out dist]
 */
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { buildRoot, parseArgs, productVersion, repoRoot, target } from "./lib.mjs";

function run(cmd, args) {
  console.log(`> ${cmd} ${args.join(" ")}`);
  const r = spawnSync(cmd, args, { stdio: "inherit" });
  if (r.status !== 0) throw new Error(`${cmd} failed (exit ${r.status})`);
}

export function buildPkgMac(o = {}) {
  if (process.platform !== "darwin") throw new Error("the macOS pkg is built on macOS");
  const t = target();
  const version = productVersion();
  const bundle = resolve(o.bundle ?? join(buildRoot, "package", t.bundleName(version)));
  const out = resolve(o.out ?? join(repoRoot, "dist"));
  if (!existsSync(join(bundle, "wwt-bundle.json"))) throw new Error(`no bundle at ${bundle}: run node scripts/release/build-bundle.mjs`);
  mkdirSync(out, { recursive: true });
  const work = join(buildRoot, "pkg");
  rmSync(work, { recursive: true, force: true });
  const payload = join(work, "payload", "Library", "Application Support", "BrowserTwin", version);
  mkdirSync(payload, { recursive: true });
  cpSync(bundle, payload, { recursive: true, dereference: false });

  const appCert = process.env.WWT_MAC_APP_CERT;
  const entitlements = join(repoRoot, "packaging", "macos", "entitlements.plist");
  // a bundle built with WWT_MAC_APP_CERT is already Developer ID signed (and listed in
  // wwt-bundle.json with those hashes); re-signing here would break the installer's hash check.
  const preSigned = Boolean(JSON.parse(readFileSync(join(bundle, "wwt-bundle.json"), "utf8")).signed?.mac);
  if (preSigned) console.log("bundle already Developer ID signed: binaries are not re-signed");
  for (const bin of preSigned ? [] : [join(payload, "btwin"), join(payload, "wwt-browserd"), join(payload, "node", "node")]) {
    // the SEA binaries were modified after Node was signed: remove the old signature first
    spawnSync("codesign", ["--remove-signature", bin], { stdio: "inherit" });
    run("codesign", appCert ? ["--force", "--timestamp", "--options", "runtime", "--entitlements", entitlements, "--sign", appCert, bin] : ["--force", "--sign", "-", bin]);
  }
  // menu bar app: sign the .app as a whole
  const menubarApp = join(payload, "menubar", "BrowserTwin.app");
  if (existsSync(menubarApp) && !preSigned) {
    run("codesign", appCert ? ["--force", "--timestamp", "--options", "runtime", "--sign", appCert, menubarApp] : ["--force", "--sign", "-", menubarApp]);
  }

  const scripts = join(work, "scripts");
  mkdirSync(scripts, { recursive: true });
  copyFileSync(join(repoRoot, "packaging", "macos", "scripts", "postinstall"), join(scripts, "postinstall"));
  chmodSync(join(scripts, "postinstall"), 0o755);
  const component = join(work, "wwt-lite-component.pkg");
  run("pkgbuild", ["--root", join(work, "payload"), "--identifier", "com.d2wolab.wwt-lite", "--version", version, "--scripts", scripts, "--install-location", "/", component]);

  const arch = t.arch === "arm64" ? "arm64" : "x86_64";
  writeFileSync(join(work, "distribution.xml"), readFileSync(join(repoRoot, "packaging", "macos", "distribution.xml.tmpl"), "utf8").replace("@ARCH@", arch).replace("@VERSION@", version));
  const resources = join(work, "resources");
  mkdirSync(resources, { recursive: true });
  // the license screen shows the product's own license; third-party notices are installed next to it
  copyFileSync(join(bundle, "LICENSE"), join(resources, "LICENSE.txt"));
  const unsigned = join(work, "wwt-lite-unsigned.pkg");
  run("productbuild", ["--distribution", join(work, "distribution.xml"), "--package-path", work, "--resources", resources, unsigned]);

  const final = join(out, `btwin-${version}-mac-${t.arch}.pkg`);
  const instCert = process.env.WWT_MAC_INSTALLER_CERT;
  if (instCert) run("productsign", ["--sign", instCert, unsigned, final]);
  else copyFileSync(unsigned, final);
  const profile = process.env.WWT_NOTARY_PROFILE;
  if (instCert && profile) {
    run("xcrun", ["notarytool", "submit", final, "--keychain-profile", profile, "--wait"]);
    run("xcrun", ["stapler", "staple", final]);
  } else console.log("not notarized (needs WWT_MAC_INSTALLER_CERT and WWT_NOTARY_PROFILE)");
  return { file: final, signed: Boolean(instCert), notarized: Boolean(instCert && profile) };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const r = buildPkgMac(parseArgs(process.argv.slice(2)));
  console.log(`built ${r.file} (signed=${r.signed}, notarized=${r.notarized})`);
}
