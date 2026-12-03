#!/usr/bin/env node
/**
 * Writes THIRD_PARTY_NOTICES.md from the license files of what we ship, so the texts are
 * copied, not retyped. `--check` fails when the committed file is out of date.
 *
 *   node scripts/release/gen-notices.mjs [--check]
 *
 * Sources: packages/sdk/LICENSE (the script SDK, MIT; the copyright line is read from it), the acorn
 * license in the root node_modules (installed by `npm ci`) or the copy already in the committed file,
 * vendor/chromium-proto/LICENSE (BSD-3-Clause), the Node.js core license (first block of the
 * official LICENSE, fetched by fetch-node.mjs; the full file ships as `node/LICENSE`),
 * packages/extension/scripts/icons-tabler/LICENSE (Tabler Icons, MIT; toolbar glyphs), and the
 * license files of the Rust crates linked into the tray app (`cargo metadata` of apps/menubar, the
 * crate sources in the cargo registry). Without cargo or the fetched crates, the Rust section already
 * in the committed file is kept (run `cargo fetch` in apps/menubar to regenerate it).
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { NODE_VERSION, repoRoot, readJson } from "./lib.mjs";

const out = join(repoRoot, "THIRD_PARTY_NOTICES.md");
const read = (p) => readFileSync(p, "utf8").replace(/\r\n/g, "\n").trimEnd();
const fence = (t) => "```text\n" + t + "\n```";

const ACORN = join(repoRoot, "node_modules", "acorn");

function acornLicense() {
  const p = join(ACORN, "LICENSE");
  if (existsSync(p)) return read(p);
  const prev = existsSync(out) ? read(out) : "";
  const m = /## acorn — MIT License\n\n```text\n([\s\S]*?)\n```/.exec(prev);
  if (!m) throw new Error("acorn license not found: run npm ci first");
  return m[1];
}

/** Version of acorn the SDK is built with (root node_modules), else the one in the committed file. */
function acornVersion() {
  const p = join(ACORN, "package.json");
  if (existsSync(p)) return readJson(p).version;
  const prev = existsSync(out) ? read(out) : "";
  const m = /^\| acorn \| ([^ |]+) /m.exec(prev);
  if (!m) throw new Error("acorn version not found: run npm ci first");
  return m[1];
}

/** The script SDK was copied from this commit of its MIT-licensed source and then modified. */
const SDK_SOURCE_COMMIT = "f499162";

/** The SDK's license text and its copyright line (the holder is named only through that file). */
function sdkLicense() {
  const text = read(join(repoRoot, "packages", "sdk", "LICENSE"));
  const copyright = text.split("\n").map((l) => l.trim()).find((l) => /^Copyright\b/i.test(l));
  if (!copyright) throw new Error("packages/sdk/LICENSE has no copyright line");
  return { text, copyright, holder: copyright.replace(/^Copyright\s*(\(c\)|©)?\s*[\d\s,-]*/i, "").trim() };
}

function nodeCoreLicense() {
  const dir = join(repoRoot, ".wwt-build", "cache", "node");
  const prev = existsSync(out) ? read(out) : "";
  const m = /## Node\.js — MIT License \(core\)\n\n```text\n([\s\S]*?)\n```/.exec(prev);
  const lic = existsSync(dir) ? readdirLicense(dir) : undefined;
  if (lic) {
    const body = /^"""\n([\s\S]*?)\n"""/m.exec(lic);
    if (body) return body[1].trim();
  }
  if (m) return m[1];
  throw new Error("Node.js license not found: run node scripts/release/fetch-node.mjs first");
}

function readdirLicense(dir) {
  for (const d of readdirSync(dir)) {
    const p = join(dir, d, "LICENSE");
    if (existsSync(p)) return read(p);
  }
  return undefined;
}

const RUST_HEADING = "## Rust crates of the tray app (`apps/menubar`)";

/** License preference when a crate offers a choice (`A OR B`): the first one the crate offers. */
const PREFERRED = ["MIT", "Apache-2.0", "Zlib", "BSD-3-Clause", "BSD-2-Clause", "ISC", "Unlicense", "0BSD", "MIT-0", "CC0-1.0", "Unicode-3.0", "MPL-2.0"];
/** File name hints of each license (crates often ship LICENSE-MIT and LICENSE-APACHE side by side). */
const FILE_HINT = { MIT: /mit/i, "Apache-2.0": /apache/i, Zlib: /zlib/i, "BSD-3-Clause": /bsd/i, "BSD-2-Clause": /bsd/i, "Unicode-3.0": /unicode/i, "MPL-2.0": /mpl|mozilla/i, ISC: /isc/i, Unlicense: /unlicense/i };
const LICENSE_FILE = /^(licen[cs]e|copying|notice|unlicense)/i;
/** A copyright line: "Copyright (c) 2014 X", "Copyright 2015-2020 X", "Copyright © X", "(c) 2020 X". */
const COPYRIGHT = /^\s*(copyright\s*(\(c\)|©|\d{4})|\(c\)\s*\d{4}|©)/i;

/** Crates linked into the tray app: normal (not build or dev) dependencies of all targets we ship. */
function rustCrates() {
  const r = spawnSync("cargo", ["metadata", "--format-version", "1", "--locked", "--offline"], {
    cwd: join(repoRoot, "apps", "menubar"),
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.status !== 0) return undefined;
  const meta = JSON.parse(r.stdout);
  const byId = new Map(meta.packages.map((p) => [p.id, p]));
  const nodes = new Map(meta.resolve.nodes.map((n) => [n.id, n]));
  const seen = new Set();
  const stack = [meta.resolve.root];
  while (stack.length) {
    const id = stack.pop();
    if (seen.has(id)) continue;
    seen.add(id);
    for (const d of nodes.get(id).deps) if (d.dep_kinds.some((k) => k.kind === null)) stack.push(d.pkg);
  }
  seen.delete(meta.resolve.root);
  return [...seen].map((id) => byId.get(id)).sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
}

/** Chosen license of each `AND` part of a crate's SPDX expression (`/` is the old spelling of `OR`). */
function chosenLicenses(expr) {
  return expr
    .replace(/\s*\/\s*/g, " OR ")
    .split(/\s+AND\s+/)
    .map((part) => {
      const options = part.replace(/[()]/g, "").split(/\s+OR\s+/).map((o) => o.trim().split(/\s+WITH\s+/)[0]);
      return PREFERRED.find((l) => options.includes(l)) ?? options[0];
    });
}

/** Splits a license text into its copyright lines and the remaining body. */
function splitCopyright(text) {
  const lines = text.split("\n");
  const copyright = lines.filter((l) => COPYRIGHT.test(l)).map((l) => l.trim());
  const body = lines.filter((l) => !COPYRIGHT.test(l)).join("\n").replace(/^\n+|\n+$/g, "").replace(/\n{3,}/g, "\n\n");
  return { copyright, body };
}

/** Names of the crate authors without e-mail addresses, for crates that ship no license file. */
function authors(p) {
  const names = (p.authors ?? []).map((a) => a.replace(/\s*<[^>]*>/g, "").trim()).filter(Boolean);
  return names.length ? `Copyright (c) ${names.join(", ")}` : `Copyright (c) the ${p.name} authors`;
}

function rustSection() {
  const crates = rustCrates();
  if (!crates) return undefined;
  /** @type {Map<string, {license: string, body: string, users: string[]}>} */
  const groups = new Map();
  /** @type {{p: any, license: string}[]} */
  const missing = [];
  const add = (license, body, user) => {
    const key = `${license}\n${body.replace(/\s+/g, " ").trim().toLowerCase()}`;
    const g = groups.get(key) ?? { license, body, users: [] };
    g.users.push(user);
    groups.set(key, g);
  };
  for (const p of crates) {
    const dir = dirname(p.manifest_path);
    let files;
    try {
      files = readdirSync(dir).filter((f) => LICENSE_FILE.test(f) && statSync(join(dir, f)).isFile()).sort();
    } catch {
      return undefined; // crate sources not fetched
    }
    for (const license of chosenLicenses(p.license ?? "")) {
      let pick = files.filter((f) => FILE_HINT[license]?.test(f) && !/^notice/i.test(f));
      if (!pick.length) pick = files.filter((f) => /^(licen[cs]e|copying)(\.md|\.txt)?$/i.test(f));
      if (!pick.length) {
        missing.push({ p, license });
        continue;
      }
      for (const f of pick) {
        const { copyright, body } = splitCopyright(read(join(dir, f)));
        add(license, body, `\`${p.name}\` ${p.version}${copyright.length ? ` — ${copyright.join("; ")}` : ""}`);
      }
    }
    // Apache-2.0 §4(d): NOTICE files are passed on as they are.
    for (const f of files.filter((f) => /^notice/i.test(f))) add("NOTICE", read(join(dir, f)), `\`${p.name}\` ${p.version}`);
  }
  // Crates without a license file: the declared license, with the most common text of that license here.
  for (const { p, license } of missing) {
    const same = [...groups.values()].filter((g) => g.license === license).sort((a, b) => b.users.length - a.users.length)[0];
    const user = `\`${p.name}\` ${p.version} — ${authors(p)} (the crate ships no license file; declared license ${p.license})`;
    if (same) same.users.push(user);
    else throw new Error(`no ${license} license text found for ${p.name} ${p.version}`);
  }
  const ordered = [...groups.values()].sort((a, b) => a.license.localeCompare(b.license) || b.users.length - a.users.length || a.users[0].localeCompare(b.users[0]));
  const counts = new Map();
  for (const p of crates) for (const l of chosenLicenses(p.license ?? "")) counts.set(l, (counts.get(l) ?? 0) + 1);
  const summary = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([l, n]) => `${l} ${n}`).join(", ");
  return `${RUST_HEADING}

The tray and bar app (\`apps/menubar\`) links ${crates.length} Rust crates from crates.io (normal dependencies
of all shipped targets, from \`apps/menubar/Cargo.lock\`). Where a crate offers a choice of licenses we use
it under the first of: ${PREFERRED.join(", ")}. Licenses used: ${summary}.
The texts below are the crates' own license files, grouped where they are the same apart from the copyright lines,
which are listed with each crate. MPL-2.0 crates are used unmodified; their source is available from crates.io.

${ordered.map((g) => `### ${g.license}\n\n${g.users.map((u) => `- ${u}`).join("\n")}\n\n${fence(g.body)}`).join("\n\n")}
`;
}

/** The Rust section: regenerated when cargo and the crate sources are available, else kept from the committed file. */
function rustNotices() {
  const fresh = rustSection();
  if (fresh) return fresh;
  const prev = existsSync(out) ? read(out) + "\n" : "";
  const at = prev.indexOf(`\n${RUST_HEADING}\n`);
  if (at >= 0) return prev.slice(at + 1);
  throw new Error("Rust crate licenses not found: install cargo and run `cargo fetch` in apps/menubar");
}

function build() {
  const sdk = sdkLicense();
  const sdkVersion = /^version: "([^"]+)"$/m.exec(readFileSync(join(repoRoot, "packages", "sdk", "skill-body", "SKILL.md"), "utf8"))?.[1] ?? "?";
  return `# Third-party notices

BrowserTwin includes the third-party software listed here. This file is generated by
\`scripts/release/gen-notices.mjs\` from the license files of the shipped components. The
installed package keeps it next to the program, and the full Node.js license (with the notices of
Node's own dependencies: V8, OpenSSL, ICU, ...) as \`node/LICENSE\`.

| Component | Version | License | Where it is used |
|---|---|---|---|
| Script SDK (\`packages/sdk\`) | copied from commit ${SDK_SOURCE_COMMIT} (SDK ${sdkVersion}), modified | MIT, ${sdk.copyright} | copied into \`packages/sdk/\` from commit ${SDK_SOURCE_COMMIT} and modified (renamed to our names, our changes to the usage guide and the entry skill); built into \`sdk/\`, with the usage guide and the entry skill derived from it |
| acorn | ${acornVersion()} (SDK dependency, bundled into \`sdk/index.js\`) | MIT | \`sdk/index.js\` |
| Node.js runtime | ${NODE_VERSION} | MIT, plus the notices of its bundled dependencies | \`node/node\`, and the single executable \`btwin\` (Node SEA) |
| Chromium \`.proto\` / \`.pdl\` files (AnnotatedPageContent) | Chromium ${"157.0.8103.79"} | BSD-3-Clause | schema generated into \`@wwt/snapshot\` from \`vendor/chromium-proto/\` |
| Tabler Icons | 3.35.0 | MIT, Copyright (c) 2020-2025 Paweł Kuna | filled SVG glyphs copied into \`packages/extension/scripts/icons-tabler/\`; drawn into the toolbar icons in \`@wwt/extension\` |
| Rust crates (Tauri, tao, wry, serde, tokio, ...) | see the last section | MIT, Apache-2.0, Zlib, BSD-3-Clause, ISC, Unlicense, Unicode-3.0, MPL-2.0, ... | linked into the tray and bar app (\`apps/menubar\`) |

Build-time only (not shipped): TypeScript (Apache-2.0), @types/node (MIT), esbuild (MIT; also bundles
the SDK), and postject (MIT; injects the SEA blob).

BrowserTwin is not affiliated with, endorsed by or sponsored by ${sdk.holder}. BrowserTwin does not
include or require any browser of ${sdk.holder}.

## Script SDK — MIT License

The SDK in \`packages/sdk/\` was copied from commit ${SDK_SOURCE_COMMIT} of its MIT-licensed source and modified.
Its license:

${fence(sdk.text)}

## acorn — MIT License

${fence(acornLicense())}

## Node.js — MIT License (core)

${fence(nodeCoreLicense())}

The Node.js distribution also contains third-party components under their own licenses; see \`node/LICENSE\` in the installed package.

## Chromium — BSD-3-Clause

Files under \`vendor/chromium-proto/\` are unchanged copies from the Chromium source tree. Their license:

${fence(read(join(repoRoot, "vendor", "chromium-proto", "LICENSE")))}

## Tabler Icons 3.35.0 — MIT License

The toolbar icon glyphs (mouse pointer, user, alert circle, pause; filled variants) are drawn from
copied SVG files of Tabler Icons (https://tabler.io/icons). The copies and the licence text are in
\`packages/extension/scripts/icons-tabler/\`.

${fence(read(join(repoRoot, "packages", "extension", "scripts", "icons-tabler", "LICENSE")))}

${rustNotices()}`;
}

const text = build();
if (process.argv.includes("--check")) {
  const cur = existsSync(out) ? readFileSync(out, "utf8").replace(/\r\n/g, "\n") : "";
  if (cur !== text) {
    console.error("THIRD_PARTY_NOTICES.md is out of date: run node scripts/release/gen-notices.mjs");
    process.exit(1);
  }
  console.log("THIRD_PARTY_NOTICES.md is up to date");
} else {
  writeFileSync(out, text);
  console.log(`wrote ${out} (${text.length} chars)`);
}
void fileURLToPath;
