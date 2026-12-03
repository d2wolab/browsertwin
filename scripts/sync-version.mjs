#!/usr/bin/env node
/**
 * Product version from ONE place: the root package.json `version`.
 *
 *   node scripts/sync-version.mjs            write it everywhere below
 *   node scripts/sync-version.mjs --check    fail when anything differs (runs in `npm test`)
 *
 * Copies:
 *   packages/* and tools/* package.json  `version`, and `@wwt/*` dependency pins
 *   packages/cli/src/version.ts          `PRODUCT_VERSION` (CLI `--version`, daemon handshake)
 *   packages/daemon/src/version.ts       `PRODUCT_VERSION` (DAEMON_VERSION: welcome, getBrowserVersion)
 *   packages/cli/src/release-keys.ts     release signing public keys + macOS Team ID, from
 *                                        packaging/keys/release-keys.json (not the version; same check)
 *   apps/menubar/Cargo.toml              [package] version
 *   apps/menubar/Cargo.lock              the wwt-lite-menubar entry (release builds use --locked)
 *   apps/menubar/tauri.conf.json         `version`
 *   packages/extension/ext/manifest.json `version` = {@link chromeVersion} (Chrome allows only 1-4
 *                                        dot-separated integers), `version_name` = the full version
 * Read directly (nothing to copy): the release scripts (`productVersion()`, VERSION asset, bundle
 * folder, Info.plist), packaging/mcpb/build.mjs. After writing, run `npm install --package-lock-only`
 * so package-lock.json follows (check:lock).
 *
 * @module
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const check = process.argv.includes("--check");
const version = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/.test(version)) throw new Error(`root package.json version is not semver: ${version}`);
/** `0.1.0-beta.1` -> `0.1.0` (Chrome manifest, macOS bundle versions). */
export const numericCore = (v) => v.split("-")[0];

/**
 * Chrome extension version: a fourth part that grows with every pre-release and is highest for the final
 * release, so each build has its own version. With one fixed version (`0.1.0` for every beta) Chrome kept the
 * extension's old service worker across upgrades of the unpacked extension (seen on Windows: an older
 * pre-release ran the sw.js of a still older one). `0.1.0-alpha.3` -> `0.1.0.3`, `0.1.0-beta.5` -> `0.1.0.1005`, `0.1.0-rc.2` -> `0.1.0.2002`,
 * `0.1.0` -> `0.1.0.65535`; any other pre-release label counts as 0.
 */
export function chromeVersion(v) {
  const [core, pre] = v.split("-");
  if (!pre) return `${core}.65535`;
  const [label, n] = pre.split(".");
  const base = { alpha: 0, beta: 1000, rc: 2000 }[label] ?? 0;
  return `${core}.${Math.min(base + (Number(n) || 0), 65534)}`;
}

const problems = [];
function update(rel, next) {
  const file = join(root, rel);
  const cur = existsSync(file) ? readFileSync(file, "utf8") : "";
  const out = next(cur);
  // JSON files: compare values, not formatting
  const same = rel.endsWith(".json") && cur ? JSON.stringify(JSON.parse(out)) === JSON.stringify(JSON.parse(cur)) : out === cur;
  if (same) return;
  if (check) problems.push(rel);
  else {
    writeFileSync(file, out);
    console.log(`updated ${rel}`);
  }
}

const jsonEdit = (fn) => (text) => {
  const obj = JSON.parse(text);
  fn(obj);
  return JSON.stringify(obj, null, 2) + "\n";
};

for (const dir of ["packages", "tools"]) {
  for (const name of readdirSync(join(root, dir))) {
    const rel = join(dir, name, "package.json");
    if (!existsSync(join(root, rel))) continue;
    update(
      rel,
      jsonEdit((p) => {
        if (p.version !== undefined) p.version = version;
        for (const f of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
          for (const dep of Object.keys(p[f] ?? {})) if (dep.startsWith("@wwt/")) p[f][dep] = version;
        }
      }),
    );
  }
}

for (const pkg of ["cli", "daemon"]) {
  update(`packages/${pkg}/src/version.ts`, () => `/** Product version. Generated from the root package.json by scripts/sync-version.mjs; do not edit. */\nexport const PRODUCT_VERSION = ${JSON.stringify(version)};\n`);
}
update("apps/menubar/Cargo.toml", (t) => t.replace(/(\[package\][\s\S]*?\nversion = )"[^"]*"/, `$1"${version}"`));
update("apps/menubar/Cargo.lock", (t) => t.replace(/(\nname = "wwt-lite-menubar"\nversion = )"[^"]*"/, `$1"${version}"`));
update("apps/menubar/tauri.conf.json", (t) => t.replace(/("version":\s*)"[^"]*"/, `$1"${version}"`));
update(
  "packages/extension/ext/manifest.json",
  jsonEdit((m) => {
    m.version = chromeVersion(version);
    if (m.version !== version) m.version_name = version;
    else delete m.version_name;
  }),
);

// Release signing public keys + macOS Team ID (packaging/keys/release-keys.json) for `btwin upgrade`
{
  const { loadReleaseKeys, describeKey } = await import("./release/release-keys.mjs");
  const keys = loadReleaseKeys(join(root, "packaging", "keys", "release-keys.json"));
  const body = { keys: keys.keys.map((k) => { const d = describeKey(k.pem); return { id: d.id, pem: d.pem }; }), macTeamId: keys.macTeamId ?? null };
  update(
    "packages/cli/src/release-keys.ts",
    () =>
      `/** Release signing public keys and the macOS Team ID. Generated from packaging/keys/release-keys.json by scripts/sync-version.mjs; do not edit. */\n` +
      `export const RELEASE_KEYS: { keys: { id: string; pem: string }[]; macTeamId: string | null } = ${JSON.stringify(body, null, 2)};\n`,
  );
}

if (check && problems.length) {
  console.error(`version ${version} (root package.json) / release keys are not copied to:\n  ${problems.join("\n  ")}\nrun: node scripts/sync-version.mjs && npm install --package-lock-only`);
  process.exit(1);
}
if (check) console.log(`version ${version}: in sync`);
