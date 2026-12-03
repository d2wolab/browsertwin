#!/usr/bin/env node
/**
 * Signs a release folder's SHA256SUMS: writes SHA256SUMS.sig (RSA PKCS#1 v1.5 over SHA-256, raw
 * bytes), then checks it with the pinned public keys (packaging/keys/release-keys.json) unless
 * --no-pinned-check (tests with a throwaway key).
 *
 *   node scripts/release/sign-sums.mjs --release dist/release --key <private key PEM file>
 *   node scripts/release/sign-sums.mjs --release dist/release --verify [--pub <public key PEM file>]
 *
 * The private key comes from a file the caller provides (CI: the RELEASE_SIGNING_KEY secret written to
 * a temporary file); it is never stored in the repository.
 * @module
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { parseArgs } from "./lib.mjs";
import { loadReleaseKeys, signSums, verifySums } from "./release-keys.mjs";

/** Signs `<release>/SHA256SUMS`; returns the id of the pinned key that verifies it (or null when not checked). */
export function signRelease(release, privatePem, { pinnedCheck = true, pins } = {}) {
  const sums = readFileSync(join(release, "SHA256SUMS"));
  const sig = signSums(sums, privatePem);
  const pems = pins ?? loadReleaseKeys().keys.map((k) => k.pem);
  const id = verifySums(sums, sig, pems);
  if (pinnedCheck && !id) throw new Error("the signing key does not match any public key in packaging/keys/release-keys.json; nothing written");
  writeFileSync(join(release, "SHA256SUMS.sig"), sig);
  return id;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const a = parseArgs(process.argv.slice(2), ["verify", "no-pinned-check"]);
  if (!a.release) {
    console.error("usage: sign-sums.mjs --release <dir> (--key <private.pem> | --verify [--pub <public.pem>])");
    process.exit(2);
  }
  if (a.verify) {
    const pems = a.pub ? [readFileSync(a.pub, "utf8")] : loadReleaseKeys().keys.map((k) => k.pem);
    const id = verifySums(readFileSync(join(a.release, "SHA256SUMS")), readFileSync(join(a.release, "SHA256SUMS.sig")), pems);
    if (!id) {
      console.error("SHA256SUMS.sig does NOT verify");
      process.exit(1);
    }
    console.log(`SHA256SUMS.sig ok (key ${id})`);
  } else {
    if (!a.key) throw new Error("--key <private key file> is required");
    const id = signRelease(a.release, readFileSync(a.key, "utf8"), { pinnedCheck: !a.noPinnedCheck });
    console.log(`signed ${join(a.release, "SHA256SUMS")}${id ? ` (key ${id})` : " (not checked against the pinned keys)"}`);
  }
}
