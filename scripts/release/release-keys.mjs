/**
 * Release signing keys (public half only): `packaging/keys/release-keys.json`.
 * SHA256SUMS.sig = RSA (3072 bit or more) PKCS#1 v1.5 signature over SHA-256 of SHA256SUMS, raw bytes.
 * Chosen over Ed25519 (minisign) because every target verifies it with what the machine already has:
 * macOS `/usr/bin/openssl` (LibreSSL 3.3, no Ed25519), Windows PowerShell 5.1 (.NET Framework RSA),
 * and Node - also on closed networks.
 * @module
 */
import { createHash, createPublicKey, createSign, createVerify } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { repoRoot } from "./lib.mjs";

export const KEYS_FILE = join(repoRoot, "packaging", "keys", "release-keys.json");

/** Reads and checks the key file. */
export function loadReleaseKeys(file = KEYS_FILE) {
  const data = JSON.parse(readFileSync(file, "utf8"));
  if (data.schema !== 1 || !Array.isArray(data.keys)) throw new Error(`${file}: schema 1 with a keys list expected`);
  if (data.macTeamId !== null && !/^[A-Z0-9]{10}$/.test(data.macTeamId ?? "")) throw new Error(`${file}: macTeamId must be a 10-character Team ID or null`);
  for (const k of data.keys) describeKey(k.pem);
  return data;
}

/** `{id, pem, n, e, bits}` of a public key PEM (n, e base64 for .NET RSAParameters). Refuses private keys and weak keys. */
export function describeKey(pem) {
  if (/PRIVATE KEY/.test(pem)) throw new Error("a private key must never be put here; only the public key");
  const key = createPublicKey(pem);
  if (key.asymmetricKeyType !== "rsa") throw new Error(`release keys must be RSA (got ${key.asymmetricKeyType})`);
  const bits = key.asymmetricKeyDetails?.modulusLength ?? 0;
  if (bits < 3072) throw new Error(`release keys must have at least 3072 bits (got ${bits})`);
  const jwk = key.export({ format: "jwk" });
  const b64 = (u) => Buffer.from(u, "base64url").toString("base64");
  const der = key.export({ format: "der", type: "spki" });
  const spkiPem = key.export({ format: "pem", type: "spki" }).toString().trim();
  return { id: createHash("sha256").update(der).digest("hex").slice(0, 16), pem: spkiPem, n: b64(jwk.n), e: b64(jwk.e), bits };
}

/** Signs `data` with a private key PEM; returns the raw signature. */
export function signSums(data, privatePem) {
  return createSign("sha256").update(data).sign(privatePem);
}

/** True when `sig` verifies `data` under one of the public key PEMs; returns that key's id, else null. */
export function verifySums(data, sig, pems) {
  for (const pem of pems) {
    if (createVerify("sha256").update(data).verify(pem, sig)) return describeKey(pem).id;
  }
  return null;
}
