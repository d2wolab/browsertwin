/**
 * Trust checks for `btwin upgrade`.
 *
 * - `SHA256SUMS.sig` must verify `SHA256SUMS` under a pinned release key (`release-keys.ts`, from
 *   packaging/keys/release-keys.json): RSA PKCS#1 v1.5 over SHA-256, raw signature bytes. Only then is
 *   any hash in SHA256SUMS trusted. The same check is in install.sh (openssl) and install.ps1 (.NET).
 * - macOS: the extracted bundle's executables must carry a valid code signature of the pinned Team ID
 *   before its Node runs the installer.
 *
 * Overrides (tests and development only; each prints a warning on stderr):
 *   BTWIN_EXTRA_RELEASE_KEY=<file>   one more trusted public key (PEM) - e.g. a test key
 *   BTWIN_ALLOW_UNSIGNED=1           accept an unsigned SHA256SUMS and an unsigned macOS bundle
 *   BTWIN_ALLOW_UNSIGNED=macos-team  only skip the macOS Team ID check (unsigned local builds)
 * (each also read as WWT_…)
 * @module
 */

import { spawnSync } from "node:child_process";
import { createVerify, createHash, createPublicKey } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { readEnv } from "@wwt/protocol/paths";

import { RELEASE_KEYS } from "./release-keys.js";

type Env = Record<string, string | undefined>;

/** What the overrides allow. */
export interface TrustOverrides {
  allowUnsignedSums: boolean;
  skipMacTeam: boolean;
  extraKeyPem?: string;
}

/** Reads the override variables. */
export function trustOverrides(env: Env): TrustOverrides {
  const allow = (readEnv(env, "ALLOW_UNSIGNED") ?? "").trim().toLowerCase();
  const extraFile = readEnv(env, "EXTRA_RELEASE_KEY");
  return {
    allowUnsignedSums: allow === "1" || allow === "true" || allow === "yes",
    skipMacTeam: allow === "1" || allow === "true" || allow === "yes" || allow === "macos-team",
    extraKeyPem: extraFile ? readFileSync(extraFile, "utf8") : undefined,
  };
}

/** Short id of a public key: first 16 hex of SHA-256 over its SPKI DER (same as scripts/release/release-keys.mjs). */
export function keyId(pem: string): string {
  return createHash("sha256").update(createPublicKey(pem).export({ format: "der", type: "spki" })).digest("hex").slice(0, 16);
}

/**
 * Checks `SHA256SUMS` against `SHA256SUMS.sig`. Returns a note for the output, or throws.
 * @param sums SHA256SUMS bytes
 * @param sig SHA256SUMS.sig bytes, or undefined when the source has none
 * @param pinned trusted key PEMs (default: the pinned release keys)
 */
export function verifySumsSignature(sums: Buffer, sig: Buffer | undefined, o: TrustOverrides, pinned: string[] = RELEASE_KEYS.keys.map((k) => k.pem)): string {
  const keys = [...pinned, ...(o.extraKeyPem ? [o.extraKeyPem] : [])];
  if (keys.length === 0 && !o.allowUnsignedSums) throw new Error(NO_RELEASE_KEY);
  if (sig) {
    for (const pem of keys) {
      if (createVerify("sha256").update(sums).verify(pem, sig)) return `signature ok (key ${keyId(pem)})${pinned.includes(pem) ? "" : " - WARNING: key from BTWIN_EXTRA_RELEASE_KEY, not a release key"}`;
    }
    if (o.allowUnsignedSums) return "WARNING: SHA256SUMS signature does not verify; accepted because BTWIN_ALLOW_UNSIGNED is set";
    throw new Error("SHA256SUMS.sig does not verify with a BrowserTwin release key; the download may have been changed. Nothing was installed");
  }
  if (o.allowUnsignedSums) return "WARNING: SHA256SUMS is not signed; accepted because BTWIN_ALLOW_UNSIGNED is set";
  throw new Error("SHA256SUMS is not signed (no SHA256SUMS.sig next to it); nothing was installed");
}

/** Shown while packaging/keys/release-keys.json has no key (before the first signed release). */
export const NO_RELEASE_KEY =
  "this BrowserTwin build has no release signing key yet, so it cannot check any download; nothing was installed. " +
  "Updates work from the first signed release on (install it with the one-line command of that release). " +
  "Developers installing a local build: BTWIN_ALLOW_UNSIGNED=1";

/** Executables of a macOS bundle that must carry our signature (those that exist). */
export function macSignedTargets(bundleDir: string): string[] {
  return ["node/node", "btwin", "wwt-browserd", "menubar/BrowserTwin.app"].map((p) => join(bundleDir, ...p.split("/"))).filter((p) => existsSync(p));
}

/**
 * macOS: every target has a valid signature (`codesign --verify --strict`) of `teamId`.
 * @returns a note for the output, or throws
 */
export function checkMacTeam(bundleDir: string, o: TrustOverrides, teamId: string | null = RELEASE_KEYS.macTeamId, run: (args: string[]) => { status: number | null; out: string } = codesign): string {
  if (o.skipMacTeam) return "WARNING: macOS code signature not checked (BTWIN_ALLOW_UNSIGNED)";
  if (!teamId) throw new Error("this build has no macOS Team ID to check the new version with; nothing was installed");
  const targets = macSignedTargets(bundleDir);
  if (!targets.some((t) => t.endsWith(join("node", "node")))) throw new Error("the new bundle has no node/node; nothing was installed");
  for (const t of targets) {
    const v = run(["--verify", "--strict", ...(t.endsWith(".app") ? ["--deep"] : []), t]);
    if (v.status !== 0) throw new Error(`${t.slice(bundleDir.length + 1)} has no valid code signature (${v.out.trim().split("\n")[0]}); nothing was installed`);
    const d = run(["-dv", t]);
    const team = /^TeamIdentifier=(\S+)/m.exec(d.out)?.[1];
    if (team !== teamId) throw new Error(`${t.slice(bundleDir.length + 1)} is signed by team ${team ?? "none"}, not ${teamId}; nothing was installed`);
  }
  return `code signature ok (team ${teamId})`;
}

function codesign(args: string[]): { status: number | null; out: string } {
  const r = spawnSync("/usr/bin/codesign", args, { encoding: "utf8" });
  return { status: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}
