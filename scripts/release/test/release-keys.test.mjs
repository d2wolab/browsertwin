// Release signing (keys file, sign / verify, rendering into the one-line scripts).
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { describeKey, loadReleaseKeys, signSums, verifySums } from "../release-keys.mjs";
import { renderInstallPs1, renderInstallSh } from "../render-oneline.mjs";
import { signRelease } from "../sign-sums.mjs";

const root = join(import.meta.dirname, "..", "..", "..");
const pair = (bits = 3072) => generateKeyPairSync("rsa", { modulusLength: bits });
const pubPem = (k) => k.publicKey.export({ format: "pem", type: "spki" }).toString();

test("the shipped keys file holds only public keys and the Team ID", () => {
  const k = loadReleaseKeys();
  assert.equal(k.schema, 1);
  assert.match(k.macTeamId, /^[A-Z0-9]{10}$/);
  assert.doesNotMatch(readFileSync(join(root, "packaging", "keys", "release-keys.json"), "utf8"), /PRIVATE KEY/);
});

test("keys: private keys, short keys and non-RSA keys are refused", () => {
  const k = pair();
  assert.throws(() => describeKey(k.privateKey.export({ format: "pem", type: "pkcs8" }).toString()), /never be put here/);
  assert.throws(() => describeKey(pubPem(pair(2048))), /at least 3072/);
  assert.throws(() => describeKey(generateKeyPairSync("ed25519").publicKey.export({ format: "pem", type: "spki" }).toString()), /must be RSA/);
  const d = describeKey(pubPem(k));
  assert.match(d.id, /^[0-9a-f]{16}$/);
  assert.equal(d.bits, 3072);
  assert.equal(Buffer.from(d.n, "base64").length, 384);
});

test("sign / verify: the right key, a changed SHA256SUMS, another key; rotation with two pinned keys", () => {
  const a = pair();
  const b = pair();
  const sums = Buffer.from(`${"a".repeat(64)}  btwin-mac-arm64.tar.gz\n`);
  const sig = signSums(sums, a.privateKey);
  assert.equal(verifySums(sums, sig, [pubPem(a)]), describeKey(pubPem(a)).id);
  assert.equal(verifySums(Buffer.from(sums.toString().replace("a", "b")), sig, [pubPem(a)]), null);
  assert.equal(verifySums(sums, sig, [pubPem(b)]), null);
  assert.equal(verifySums(sums, sig, [pubPem(b), pubPem(a)]), describeKey(pubPem(a)).id, "old and new key pinned during a rotation");
});

test("sign-sums refuses a key that is not pinned (unless told not to check), and writes nothing then", () => {
  const dir = mkdtempSync(join(tmpdir(), "btwin-sign-"));
  try {
    writeFileSync(join(dir, "SHA256SUMS"), `${"c".repeat(64)}  VERSION\n`);
    const k = pair();
    const priv = k.privateKey.export({ format: "pem", type: "pkcs1" }).toString();
    assert.throws(() => signRelease(dir, priv, { pins: [pubPem(pair())] }), /does not match any public key/);
    assert.throws(() => readFileSync(join(dir, "SHA256SUMS.sig")));
    assert.equal(signRelease(dir, priv, { pins: [pubPem(k)] }), describeKey(pubPem(k)).id);
    assert.ok(verifySums(readFileSync(join(dir, "SHA256SUMS")), readFileSync(join(dir, "SHA256SUMS.sig")), [pubPem(k)]));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the one-line scripts get the keys and the Team ID written in; an empty list stays empty", () => {
  const sh = readFileSync(join(root, "packaging", "oneline", "install.sh"), "utf8");
  const ps = readFileSync(join(root, "packaging", "oneline", "install.ps1"), "utf8");
  const k = pubPem(pair());
  const d = describeKey(k);
  const outSh = renderInstallSh(sh, { keys: [{ pem: k }], macTeamId: "ABCDE12345" });
  assert.match(outSh, /^WWT_MAC_TEAM_ID="ABCDE12345"$/m);
  assert.ok(outSh.includes(`cat > "$1/key-${d.id}.pem" <<'WWT_KEY'\n${d.pem}\nWWT_KEY\n`), "heredoc in column 0 with $1 kept");
  const outPs = renderInstallPs1(ps, { keys: [{ pem: k }], macTeamId: "ABCDE12345" });
  assert.ok(outPs.includes(`@{ id = '${d.id}'; n = '${d.n}'; e = '${d.e}' }`));
  const empty = renderInstallSh(sh, { keys: [], macTeamId: null });
  assert.match(empty, /# BEGIN RELEASE KEYS\n\s*# END RELEASE KEYS/);
  assert.throws(() => renderInstallSh("no block", { keys: [] }), /placeholder|BEGIN RELEASE KEYS/);
});

test("install.ps1 for a Windows-only release: own tag folder as the default, upgrades still look at latest", () => {
  const ps = readFileSync(join(root, "packaging", "oneline", "install.ps1"), "utf8");
  const latest = "https://github.com/d2wolab/wwt-lite-releases/releases/latest/download";
  const tag = "https://github.com/d2wolab/wwt-lite-releases/releases/download/v0.1.0-beta.2-win";
  const plain = renderInstallPs1(ps, { keys: [] });
  assert.ok(plain.includes(`$DefaultBase = '${latest}'`));
  const out = renderInstallPs1(ps, { keys: [] }, { base: `${tag}/` });
  assert.ok(out.includes(`$DefaultBase = '${tag}'`));
  assert.ok(out.includes(`$DefaultUpdateBase = '${latest}'`));
  // the installer records the latest release (not the tag) when no -Base was given
  assert.match(out, /\$UpdateBase = if \(\$Base -eq \$DefaultBase\.TrimEnd\('\/'\)\) \{ \$DefaultUpdateBase \} else \{ \$Base \}/);
  assert.match(out, /'--update-base', \$UpdateBase\)/);
  for (const bad of ["http://example.com/x", "https://u:p@example.com/x", "https://example.com/x'; evil"]) {
    assert.throws(() => renderInstallPs1(ps, { keys: [] }, { base: bad }), /plain https/);
  }
});
