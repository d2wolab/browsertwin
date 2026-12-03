#!/usr/bin/env node
/**
 * Builds the PUBLIC files (once for the releases repository; now a build artifact) from a built
 * bundle. Engine sources stay private: only the parts below are copied.
 *
 *   node scripts/release/public-files.mjs [--bundle <dir>] [--out .wwt-build/public]
 *
 * Layout of `<out>/`:
 *   install.sh, install.ps1           one-line install scripts (packaging/oneline)
 *   skills/btwin/SKILL.md             entry skill, the file the bundle ships
 *   docs/usage.md                     SDK usage guide (the bundle's sdk/btwin/SKILL.md), with the
 *                                     paragraphs that quote SDK contract identifiers left out (listed in
 *                                     the run output and in public-files.json)
 *   examples/                         packaging/public/examples (local pages / example.com only)
 *   CHANGELOG.md                      packaging/public/CHANGELOG.md (template)
 *   release-notes/<version>.md        packaging/public/release-notes (release text, English only)
 *   THIRD_PARTY_NOTICES.md            the bundle's notices, incl. the SDK's MIT notice (must stay with
 *                                     any part of the SDK; the usage guide is derived from it)
 *   public-files.json                 file list with SHA-256, and what was left out
 *
 * Not copied: the engine (daemon), input, detection-related code, extension internals, test tools,
 * the full guides (`dist/sdk/guide`), `dist/sdk/agent-skills`. No SDK type definitions (.d.ts): the SDK
 * build ships none.
 *
 * Check: every path, and the content of every file except THIRD_PARTY_NOTICES.md (the MIT notice),
 * must not name the product our SDK was derived from (brand.mjs; the names come from the private
 * allow-list); the run fails otherwise. Nothing is uploaded.
 *
 * @module
 */
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { namePatterns, olderNames } from "./brand.mjs";
import { buildRoot, listFiles, mustExist, parseArgs, productVersion, repoRoot, target } from "./lib.mjs";

/** Files whose content may mention the upstream name: the third-party notice (MIT attribution). */
export const NOTICE_EXCEPTIONS = new Set(["THIRD_PARTY_NOTICES.md"]);

/**
 * Splits markdown into blocks (paragraphs, list runs and fenced code blocks stay whole) and drops the
 * blocks that match `re`. Returns the text and the dropped blocks' first lines.
 */
export function dropBlocks(text, re) {
  const lines = text.split("\n");
  const blocks = [];
  let cur = [];
  let fence = false;
  for (const line of lines) {
    if (/^```/.test(line)) fence = !fence;
    if (!fence && line.trim() === "" && !/^```/.test(line)) {
      if (cur.length) blocks.push(cur);
      blocks.push([""]);
      cur = [];
    } else cur.push(line);
  }
  if (cur.length) blocks.push(cur);
  const dropped = [];
  const kept = blocks.filter((b) => {
    const t = b.join("\n");
    if (re.test(t)) {
      dropped.push(b[0].slice(0, 100));
      return false;
    }
    return true;
  });
  return { text: kept.map((b) => b.join("\n")).join("\n").replace(/\n{3,}/g, "\n\n"), dropped };
}

/**
 * The older product name as a word or name part, not inside an ordinary word ("category",
 * "negotiate"): the token rule of brand.mjs. `null` without the private allow-list.
 * @param {import("./brand.mjs").OlderNames | null} [names]
 * @returns {RegExp | null}
 */
export function nameToken(names = olderNames()) {
  return names ? new RegExp(namePatterns(names).token.source) : null;
}

/** Paths and contents that name the older product (except the notice file). */
export function findOlderName(outDir, token = nameToken()) {
  const hits = [];
  if (!token) return hits;
  for (const rel of listFiles(outDir)) {
    if (token.test(rel)) hits.push(`${rel} (path)`);
    if (NOTICE_EXCEPTIONS.has(rel)) continue;
    const text = readFileSync(join(outDir, ...rel.split("/")), "utf8");
    const i = text.search(token);
    if (i !== -1) hits.push(`${rel}:${text.slice(0, i).split("\n").length}: ${text.slice(Math.max(0, i - 30), i + 30).replace(/\n/g, " ")}`);
  }
  return hits;
}

/** @param {{bundle?: string, out?: string}} [o] */
export function buildPublicFiles(o = {}) {
  const t = target();
  const bundle = o.bundle ?? join(buildRoot, "package", t.bundleName(productVersion()));
  mustExist(join(bundle, "wwt-bundle.json"), "build the bundle first: node scripts/release/build-bundle.mjs");
  const out = o.out ?? join(buildRoot, "public");
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  const put = (rel, data) => {
    mkdirSync(dirname(join(out, rel)), { recursive: true });
    writeFileSync(join(out, rel), data);
  };

  for (const f of ["install.sh", "install.ps1"]) put(f, readFileSync(join(repoRoot, "packaging", "oneline", f)));
  put("skills/btwin/SKILL.md", readFileSync(join(bundle, "skills", "btwin", "SKILL.md")));
  const token = nameToken();
  const guideText = readFileSync(join(bundle, "sdk", "btwin", "SKILL.md"), "utf8");
  const guide = token ? dropBlocks(guideText, token) : { text: guideText, dropped: [] };
  put("docs/usage.md", guide.text.replace(/^\n+/, ""));
  cpSync(join(repoRoot, "packaging", "public", "examples"), join(out, "examples"), { recursive: true });
  put("CHANGELOG.md", readFileSync(join(repoRoot, "packaging", "public", "CHANGELOG.md")));
  cpSync(join(repoRoot, "packaging", "public", "release-notes"), join(out, "release-notes"), { recursive: true });
  put("THIRD_PARTY_NOTICES.md", readFileSync(join(bundle, "THIRD_PARTY_NOTICES.md")));
  const sdkCopyright = readFileSync(join(repoRoot, "packages", "sdk", "LICENSE"), "utf8").split(/\r?\n/).find((l) => /^Copyright\b/.test(l.trim()))?.trim();
  if (!sdkCopyright || !readFileSync(join(out, "THIRD_PARTY_NOTICES.md"), "utf8").includes(sdkCopyright)) {
    throw new Error(`THIRD_PARTY_NOTICES.md lacks the SDK's MIT notice (${sdkCopyright ?? "packages/sdk/LICENSE has no copyright line"})`);
  }

  const hits = findOlderName(out, token);
  if (hits.length) throw new Error(`public files name the older product:\n  ${hits.join("\n  ")}`);
  const files = listFiles(out).map((rel) => ({ path: rel, sha256: createHash("sha256").update(readFileSync(join(out, ...rel.split("/")))).digest("hex") }));
  const report = { version: productVersion(), files, leftOutOfUsageGuide: guide.dropped, noticeExceptions: [...NOTICE_EXCEPTIONS] };
  writeFileSync(join(out, "public-files.json"), JSON.stringify(report, null, 2) + "\n");
  return { out, ...report };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const a = parseArgs(process.argv.slice(2));
  const r = buildPublicFiles({ bundle: a.bundle, out: a.out });
  console.log(`public files: ${r.out}`);
  for (const f of r.files) console.log(`  ${f.path}`);
  console.log(`left out of docs/usage.md (${r.leftOutOfUsageGuide.length} blocks quoting SDK contract identifiers):`);
  for (const d of r.leftOutOfUsageGuide) console.log(`  - ${d}`);
  if (!existsSync(join(r.out, "THIRD_PARTY_NOTICES.md"))) process.exitCode = 1;
}
