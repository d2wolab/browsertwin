import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { repoRoot } from "../lib.mjs";

const gen = join(fileURLToPath(new URL("..", import.meta.url)), "gen-notices.mjs");
const notices = join(repoRoot, "THIRD_PARTY_NOTICES.md");
const tablerLic = join(repoRoot, "packages", "extension", "scripts", "icons-tabler", "LICENSE");

test("gen-notices includes Tabler Icons from packages/extension/scripts/icons-tabler/LICENSE", () => {
  assert.ok(existsSync(tablerLic), "Tabler LICENSE must exist");
  const lic = readFileSync(tablerLic, "utf8");
  assert.match(lic, /Paweł Kuna|Pawel Kuna/);

  const run = spawnSync(process.execPath, [gen], { encoding: "utf8", cwd: repoRoot });
  assert.equal(run.status, 0, run.stderr || run.stdout);
  assert.match(run.stdout, /wrote /);

  const text = readFileSync(notices, "utf8");
  assert.match(text, /Tabler Icons/);
  assert.match(text, /3\.35\.0/);
  assert.match(text, /packages\/extension\/scripts\/icons-tabler/);
  assert.ok(text.includes(lic.trim()), "root notices embed the Tabler LICENSE body");
  // The SDK's copyright line comes from packages/sdk/LICENSE (its holder is named only there and here).
  const sdkLicense = readFileSync(join(repoRoot, "packages", "sdk", "LICENSE"), "utf8").replace(/\r\n/g, "\n").trimEnd();
  const copyright = sdkLicense.split("\n").find((l) => /^Copyright\b/.test(l));
  const holder = copyright.replace(/^Copyright\s*(\(c\))?\s*[\d\s,-]*/, "").trim();
  assert.ok(text.includes(sdkLicense), "the MIT notice of the SDK stays, word for word");
  assert.ok(text.includes(`| MIT, ${copyright} |`), "the SDK row names its copyright line");
  assert.match(text, /\| Script SDK \(`packages\/sdk`\) \| copied from commit f499162 \(SDK [\d.]+\), modified \|/);
  assert.ok(text.includes(`not affiliated with, endorsed by or sponsored by ${holder}.`));
  assert.doesNotMatch(text, /vendor\/(?!chromium-proto)/, "no vendored SDK any more");

  const check = spawnSync(process.execPath, [gen, "--check"], { encoding: "utf8", cwd: repoRoot });
  assert.equal(check.status, 0, check.stderr || check.stdout);
  assert.match(check.stdout, /up to date/);
});

test("gen-notices lists the Rust crates of the tray app with their license texts", () => {
  const text = readFileSync(notices, "utf8");
  const at = text.indexOf("## Rust crates of the tray app (`apps/menubar`)");
  assert.ok(at > 0, "Rust section present");
  const rust = text.slice(at);
  for (const l of ["MIT", "Apache-2.0", "MPL-2.0", "Unicode-3.0"]) assert.match(rust, new RegExp(`^### ${l.replace(".", "\\.")}$`, "m"));
  assert.match(rust, /^- `tauri` \d/m);
  assert.match(rust, /Mozilla Public License/);
});
