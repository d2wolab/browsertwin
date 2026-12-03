import assert from "node:assert/strict";
import { generateKeyPairSync, createSign } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { checkMacTeam, trustOverrides, verifySumsSignature } from "../dist/release-trust.js";

const none = { allowUnsignedSums: false, skipMacTeam: false };

test("overrides: BTWIN_ALLOW_UNSIGNED=1 skips both checks, macos-team only the Team ID; WWT_ names too", () => {
  assert.deepEqual(trustOverrides({}), { allowUnsignedSums: false, skipMacTeam: false, extraKeyPem: undefined });
  assert.equal(trustOverrides({ BTWIN_ALLOW_UNSIGNED: "1" }).allowUnsignedSums, true);
  assert.equal(trustOverrides({ WWT_ALLOW_UNSIGNED: "macos-team" }).allowUnsignedSums, false);
  assert.equal(trustOverrides({ BTWIN_ALLOW_UNSIGNED: "macos-team" }).skipMacTeam, true);
});

test("SHA256SUMS signature: pinned key, extra key (with a warning), unsigned, wrong", () => {
  const k = generateKeyPairSync("rsa", { modulusLength: 3072 });
  const pem = k.publicKey.export({ format: "pem", type: "spki" }).toString();
  const sums = Buffer.from("x\n");
  const sig = createSign("sha256").update(sums).sign(k.privateKey);
  assert.match(verifySumsSignature(sums, sig, none, [pem]), /^signature ok \(key [0-9a-f]{16}\)$/);
  assert.match(verifySumsSignature(sums, sig, { ...none, extraKeyPem: pem }, []), /WARNING: key from BTWIN_EXTRA_RELEASE_KEY/);
  assert.throws(() => verifySumsSignature(sums, undefined, none, [pem]), /not signed/);
  assert.throws(() => verifySumsSignature(Buffer.from("y\n"), sig, none, [pem]), /does not verify/);
  assert.match(verifySumsSignature(sums, undefined, { ...none, allowUnsignedSums: true }, [pem]), /WARNING/);
});

test("macOS Team ID: every target must verify and carry the pinned team", () => {
  const dir = mkdtempSync(join(tmpdir(), "btwin-team-"));
  try {
    mkdirSync(join(dir, "node"));
    writeFileSync(join(dir, "node", "node"), "");
    writeFileSync(join(dir, "btwin"), "");
    const ok = () => ({ status: 0, out: "Executable=x\nTeamIdentifier=ABCDE12345\n" });
    assert.match(checkMacTeam(dir, none, "ABCDE12345", ok), /code signature ok \(team ABCDE12345\)/);
    assert.throws(() => checkMacTeam(dir, none, "ZZZZZ99999", ok), /signed by team ABCDE12345, not ZZZZZ99999/);
    assert.throws(() => checkMacTeam(dir, none, "ABCDE12345", () => ({ status: 1, out: "code object is not signed at all" })), /no valid code signature/);
    assert.throws(() => checkMacTeam(dir, none, null, ok), /no macOS Team ID/);
    assert.match(checkMacTeam(dir, { ...none, skipMacTeam: true }, "ABCDE12345", ok), /not checked/);
    // the real codesign on an unsigned file
    if (process.platform === "darwin") assert.throws(() => checkMacTeam(dir, none, "ABCDE12345"), /no valid code signature/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
