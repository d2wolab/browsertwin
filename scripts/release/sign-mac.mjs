#!/usr/bin/env node
/**
 * macOS Developer ID signing and notarization of a bundle folder.
 *
 *   node scripts/release/sign-mac.mjs sign --bundle <dir>       sign + verify (needs WWT_MAC_APP_CERT)
 *   node scripts/release/sign-mac.mjs notarize --bundle <dir>   zip, notarytool submit --wait, staple the .app
 *
 * Environment (never stored in the repository):
 *   WWT_MAC_APP_CERT    SHA-1 hash (40 hex) of the "Developer ID Application" identity. Use the hash:
 *                       two certificates with the same name make `codesign --sign "<name>"` ambiguous.
 *                       `security find-identity -v -p codesigning` lists the hashes.
 *   WWT_NOTARY_PROFILE  keychain profile made once by the user with
 *                       `xcrun notarytool store-credentials wwt-notary` (Apple ID + app-specific password,
 *                       entered by the user in that command, never by these scripts).
 *
 * What is signed (hardened runtime, secure timestamp):
 *   node/node, wwt-browser, wwt-browserd  with packaging/macos/entitlements.plist (V8 JIT needs
 *                                         allow-jit + allow-unsigned-executable-memory; the daemon loads
 *                                         no native add-ons from other teams, but disable-library-validation
 *                                         stays for the SEA binaries, which are Node with an injected blob)
 *   menubar/wwt-lite.app                  inner executable, then the .app (no extra entitlements)
 *
 * Signing happens BEFORE `wwt-bundle.json` is written, so the installer's hash check sees the signed
 * files. Stapling changes the .app, so callers rewrite the manifest after `notarize` (see package.mjs).
 *
 * Bare Mach-O files cannot carry a stapled ticket; Gatekeeper checks them online. Files fetched with
 * curl get no quarantine flag, so the one-line install is not assessed by Gatekeeper at all; the ticket
 * matters for archives downloaded in a browser and for the pkg.
 *
 * @module
 */
import { spawnSync } from "node:child_process";
import { closeSync, existsSync, openSync, readSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { listFiles, parseArgs, repoRoot } from "./lib.mjs";

export const ENTITLEMENTS = join(repoRoot, "packaging", "macos", "entitlements.plist");
export const NOTARY_SETUP_HINT = "xcrun notarytool store-credentials wwt-notary";

/** Exit code used when the notary profile is missing (distinct from a failed submission). */
export const EXIT_NO_NOTARY_PROFILE = 3;

function run(cmd, args, opts = {}) {
  console.log(`> ${cmd} ${args.join(" ")}`);
  const r = spawnSync(cmd, args, { encoding: "utf8", timeout: opts.timeout ?? 120_000, ...opts });
  if (r.error) throw new Error(`${cmd}: ${r.error.message}${r.error.code === "ETIMEDOUT" ? " (timed out: a keychain prompt may be waiting; allow it or check Keychain Access, then re-run)" : ""}`);
  if (r.status !== 0) throw new Error(`${cmd} ${args[0]} failed (exit ${r.status}): ${(r.stderr || r.stdout || "").trim()}`);
  return r;
}

/** Signing identity from the environment, or undefined (development build: ad hoc). */
export function macSignIdentity(env = process.env) {
  const id = (env.WWT_MAC_APP_CERT || "").trim();
  if (!id) return undefined;
  if (!/^[0-9A-Fa-f]{40}$/.test(id)) {
    throw new Error(`WWT_MAC_APP_CERT must be the SHA-1 hash (40 hex) of the "Developer ID Application" identity, not a name (two certificates share the name). List them with: security find-identity -v -p codesigning`);
  }
  return id.toUpperCase();
}

const MACHO_MAGIC = new Set(["feedface", "feedfacf", "cefaedfe", "cffaedfe", "cafebabe", "bebafeca"]);

/** True when the file starts with a Mach-O (thin or universal) magic number. */
export function isMachO(file) {
  const fd = openSync(file, "r");
  try {
    const b = Buffer.alloc(4);
    return readSync(fd, b, 0, 4, 0) === 4 && MACHO_MAGIC.has(b.toString("hex"));
  } finally {
    closeSync(fd);
  }
}

/** Every Mach-O file of the bundle (relative paths), so none is left unsigned (notarization rejects that). */
export function machOFiles(bundleDir) {
  return listFiles(bundleDir).filter((rel) => isMachO(join(bundleDir, ...rel.split("/"))));
}

/** Files of a bundle that get signed, in signing order (inner code first). */
export function macSignTargets(bundleDir) {
  const bins = ["node/node", "btwin", "wwt-browserd"].map((p) => join(bundleDir, ...p.split("/"))).filter((p) => existsSync(p));
  const app = join(bundleDir, "menubar", "BrowserTwin.app");
  return { bins, app: existsSync(app) ? app : undefined };
}

/** Signing details of one file (`codesign -dvv`). */
export function codesignInfo(file) {
  const r = spawnSync("codesign", ["-dvv", file], { encoding: "utf8" });
  const text = `${r.stdout}${r.stderr}`;
  return {
    signed: r.status === 0,
    authority: /Authority=(.+)/.exec(text)?.[1],
    team: /TeamIdentifier=(.+)/.exec(text)?.[1],
    runtime: /flags=0x[0-9a-f]*\([^)]*runtime/.test(text),
    timestamp: /Timestamp=/.test(text),
    adhoc: /Signature=adhoc/.test(text),
  };
}

/**
 * Signs the bundle's binaries and menu bar app with the Developer ID identity, then checks the
 * signatures and that the binaries still run.
 * @param {string} bundleDir
 * @param {{identity?: string}} [o]
 */
export function signBundleMac(bundleDir, o = {}) {
  if (process.platform !== "darwin") throw new Error("macOS signing runs on macOS");
  const identity = o.identity ?? macSignIdentity();
  if (!identity) throw new Error("WWT_MAC_APP_CERT is not set");
  const { bins, app } = macSignTargets(bundleDir);
  const common = ["--force", "--timestamp", "--options", "runtime", "--sign", identity];
  for (const bin of bins) {
    // the SEA binaries carry an ad hoc signature made after postject: replace it
    run("codesign", ["--remove-signature", bin]);
    run("codesign", [...common, "--entitlements", ENTITLEMENTS, bin]);
  }
  if (app) {
    const inner = join(app, "Contents", "MacOS", "wwt-lite-menubar");
    if (existsSync(inner)) run("codesign", [...common, inner]);
    run("codesign", [...common, app]);
  }
  // any other Mach-O (native add-ons, dylibs) outside the .app: hardened runtime, no entitlements
  const known = new Set([...bins, ...(app ? [join(app, "Contents", "MacOS", "wwt-lite-menubar")] : [])]);
  const extra = machOFiles(bundleDir).map((rel) => join(bundleDir, ...rel.split("/"))).filter((f) => !known.has(f) && !(app && f.startsWith(app + "/")));
  for (const f of extra) run("codesign", [...common, f]);
  const signed = [...bins, ...extra, ...(app ? [app] : [])];
  // nothing left with an ad hoc or missing signature
  for (const rel of machOFiles(bundleDir)) {
    const info = codesignInfo(join(bundleDir, ...rel.split("/")));
    if (!info.signed || info.adhoc || !info.runtime || !info.timestamp) throw new Error(`not Developer ID signed with hardened runtime: ${rel}`);
  }
  console.log(`Mach-O files signed: ${machOFiles(bundleDir).length}`);
  for (const f of signed) run("codesign", ["--verify", "--strict", "--deep", "--verbose=2", f]);
  // the binaries still run with the hardened runtime
  const node = bins.find((b) => b.endsWith(join("node", "node")));
  if (node) {
    const r = run(node, ["-e", "new Function('return 1')(); console.log(process.version)"]);
    console.log(`node runs: ${r.stdout.trim()}`);
  }
  const cli = bins.find((b) => basename(b) === "btwin");
  if (cli) {
    const r = run(cli, ["--version"], { env: { ...process.env, WWT_DATA_ROOT: join(dirname(bundleDir), ".sign-check-data", "wwt-lite") } });
    console.log(`cli runs: ${r.stdout.split("\n")[0]}`);
    rmSync(join(dirname(bundleDir), ".sign-check-data"), { recursive: true, force: true });
  }
  if (app) {
    const r = run(join(app, "Contents", "MacOS", "wwt-lite-menubar"), ["--print-state"], { env: { ...process.env, WWT_DATA_ROOT: join(dirname(bundleDir), ".sign-check-data", "wwt-lite") } });
    console.log(`menu bar app runs (--print-state, ${r.stdout.length} bytes)`);
    rmSync(join(dirname(bundleDir), ".sign-check-data"), { recursive: true, force: true });
  }
  return { identity, signed: signed.map((f) => ({ file: f, ...codesignInfo(f) })) };
}

/**
 * Notarizes the bundle folder (as a zip) and staples the menu bar app.
 * Returns `{notarized: false, reason}` without calling Apple when WWT_NOTARY_PROFILE is unset.
 * @param {string} bundleDir
 * @param {{profile?: string, workDir?: string}} [o]
 */
export function notarizeBundleMac(bundleDir, o = {}) {
  const profile = o.profile ?? process.env.WWT_NOTARY_PROFILE;
  if (!profile) {
    return {
      notarized: false,
      reason: `WWT_NOTARY_PROFILE is not set. Create the notary profile once (you enter your Apple ID and an app-specific password there yourself):\n  ${NOTARY_SETUP_HINT}\nthen re-run with WWT_NOTARY_PROFILE=wwt-notary.`,
    };
  }
  const zip = join(o.workDir ?? dirname(bundleDir), `${basename(bundleDir)}-notarize.zip`);
  rmSync(zip, { force: true });
  run("ditto", ["-c", "-k", "--keepParent", bundleDir, zip]);
  // CI keeps the profile in a temporary keychain (release.yml): name it, not only rely on the default keychain
  const keychain = process.env.WWT_NOTARY_KEYCHAIN ? ["--keychain", process.env.WWT_NOTARY_KEYCHAIN] : [];
  const r = spawnSync("xcrun", ["notarytool", "submit", zip, "--keychain-profile", profile, ...keychain, "--wait", "--output-format", "json"], { encoding: "utf8", timeout: 60 * 60_000 });
  rmSync(zip, { force: true });
  const out = `${r.stdout}${r.stderr}`;
  if (r.status !== 0 || !/"status"\s*:\s*"Accepted"/.test(r.stdout ?? "")) {
    if (/No Keychain password item found|profile/i.test(out) && !/"id"/.test(out)) {
      return { notarized: false, reason: `notary profile "${profile}" was not found or not usable. Create it with:\n  ${NOTARY_SETUP_HINT}\n${out.trim()}` };
    }
    throw new Error(`notarization failed: ${out.trim()}\n(see the log with: xcrun notarytool log <id> --keychain-profile ${profile})`);
  }
  const { app } = macSignTargets(bundleDir);
  let stapled = false;
  if (app) {
    run("xcrun", ["stapler", "staple", app]);
    run("xcrun", ["stapler", "validate", app]);
    stapled = true;
  }
  return { notarized: true, stapled, submission: JSON.parse(r.stdout) };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const a = parseArgs(process.argv.slice(2));
  const cmd = a._[0];
  if (!a.bundle || (cmd !== "sign" && cmd !== "notarize")) {
    console.error("usage: sign-mac.mjs sign|notarize --bundle <dir>");
    process.exit(2);
  }
  if (cmd === "sign") {
    const r = signBundleMac(a.bundle);
    for (const s of r.signed) console.log(`signed ${s.file}: ${s.authority ?? "?"} team=${s.team} runtime=${s.runtime} timestamp=${s.timestamp}`);
    console.log("note: wwt-bundle.json is now stale; rebuild through build-bundle.mjs / package.mjs");
  } else {
    const r = notarizeBundleMac(a.bundle);
    if (!r.notarized) {
      console.error(r.reason);
      process.exit(EXIT_NO_NOTARY_PROFILE);
    }
    console.log(`notarized (stapled=${r.stapled})`);
  }
}
