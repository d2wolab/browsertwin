#!/usr/bin/env node
/**
 * Name check (allow-list, brand.mjs): text we ship must not show the name of the product our SDK was
 * derived from, nor its company. Nothing older is allowed (no older markers, codes or CDP domain);
 * only attribution may name it (THIRD_PARTY_NOTICES.md, the SDK's LICENSE).
 *
 *   node scripts/release/check-brand.mjs [--bundle <dir>] [paths...]
 *
 * Default scope: packaging/, the CLI help text, the extension folder, and the rendered
 * bundle (guides, entry skill, installer scripts, notices) when one is built.
 * Without the private allow-list (the public copy) there is no older name to look for.
 *
 * @module
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { findBrandViolations, olderNames } from "./brand.mjs";
import { buildRoot, parseArgs, productVersion, repoRoot, target } from "./lib.mjs";

const TEXT = /\.(md|json|js|mjs|cjs|ts|yaml|yml|txt|iss|html|plist|xml|sh|ps1)$/i;

function* walk(p) {
  const st = statSync(p);
  if (st.isDirectory()) {
    for (const n of readdirSync(p)) {
      if (n === "node_modules" || n === ".git") continue;
      yield* walk(join(p, n));
    }
  } else yield p;
}

/** Scans paths; returns the violations. */
export function checkBrand(paths) {
  const violations = [];
  for (const root of paths) {
    if (!existsSync(root)) continue;
    for (const file of walk(root)) {
      const rel = relative(repoRoot, file).split(sep).join("/");
      if (!TEXT.test(file)) continue;
      if (/\/test\//.test(rel)) continue;
      // bundled node/ folder
      if (/(^|\/)node\/LICENSE$/.test(rel)) continue;
      let text = readFileSync(file, "utf8");
      // source comments are not user-visible
      if (/\.(ts|mjs|cjs|js)$/i.test(file)) {
        text = text.split("\n").map((l) => (/^\s*(\*|\/\/|\/\*)/.test(l) ? "" : l)).join("\n");
      }
      for (const v of findBrandViolations(text, rel)) violations.push({ file: rel, ...v });
    }
  }
  return { violations };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const a = parseArgs(process.argv.slice(2));
  const t = target();
  const bundle = a.bundle ?? join(buildRoot, "package", t.bundleName(productVersion()));
  const paths = a._.length
    ? a._
    : [
        join(repoRoot, "packaging"),
        join(repoRoot, "packages", "cli", "src", "help-text.ts"),
        join(repoRoot, "packages", "extension", "ext"),
        join(repoRoot, "THIRD_PARTY_NOTICES.md"),
        ...["skills", "sdk/btwin", "install", "THIRD_PARTY_NOTICES.md", "LICENSE"].map((p) => join(bundle, p)),
      ];
  console.log(`scanning ${paths.filter(existsSync).map((p) => relative(repoRoot, p) || ".").join(", ")}`);
  if (!olderNames()) console.log("note: no private allow-list: no older name to look for");
  const { violations } = checkBrand(paths);
  for (const v of violations.slice(0, 50)) console.log(`${v.file}:${v.line}:${v.column}  ${v.token}  | ${v.context}`);
  console.log(violations.length ? `FAIL: ${violations.length} brand violation(s)` : "PASS: no brand violations");
  process.exitCode = violations.length ? 1 : 0;
}
