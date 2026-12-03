#!/usr/bin/env node
/**
 * Puts the usage guides and the entry skill into a release bundle.
 *
 *   node scripts/release/render-skill.mjs --out <dir> [--sdk dist/sdk]
 *
 * Output (inside `<dir>`):
 *   sdk/                      copy of the built SDK, minus the full guides and the SDK's skill folder
 *   sdk/btwin/SKILL.{windows,macos}.md, SKILL.md   the core of each guide (`btwin skill` prints these)
 *   sdk/btwin/topics/<os>/<topic>.md               the rest of each guide (`help("guide:<topic>")`, guide-split.mjs)
 *   skills/btwin/             entry skill: SKILL.md, references/, learnings/, agents/openai.yaml
 *
 * The guide text is ours (`packages/sdk/skill-body/SKILL.md`), so nothing is rewritten here: the
 * guides are only split.
 *
 * @module
 */
import { existsSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { findBrandViolations } from "./brand.mjs";
import { splitGuide } from "./guide-split.mjs";
import { copyDir, mustExist, parseArgs, repoRoot, writeFile } from "./lib.mjs";

const { SDK_GUIDE_DIR } = await import(pathToFileURL(join(repoRoot, "packages", "sdk", "scripts", "layout.mjs")).href);
const { maxGuideLength } = await import(pathToFileURL(join(repoRoot, "packages", "sdk", "scripts", "render-guide.mjs")).href);

const TEXT_EXT = /\.(md|json|js|mjs|ts|yaml|yml|txt)$/i;

function frontmatter(text) {
  const m = /^---\n([\s\S]*?)\n---\n/.exec(text);
  const get = (k) => new RegExp(`^\\s*${k}:\\s*"?([^"\\n]+)"?\\s*$`, "m").exec(m?.[1] ?? "")?.[1];
  return { version: get("version"), date: get("date") };
}

function* walk(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) yield* walk(p);
    else yield p;
  }
}

/**
 * Writes `<outSdk>/btwin/SKILL*.md` (the core, what `btwin skill` prints) and
 * `<outSdk>/btwin/topics/<os>/<topic>.md` from the full guides in `<sdkSrc>/guide/`. Used by the
 * release render and by `npm run build:sdk`, so a development build prints the same guide as a release.
 * @param {string} sdkSrc built SDK folder (has `guide/SKILL*.md`)
 * @param {string} outSdk SDK folder to write into
 * @returns {string[]} written files
 */
export function renderGuides(sdkSrc, outSdk) {
  const guideSrc = join(sdkSrc, SDK_GUIDE_DIR);
  const guides = readdirSync(guideSrc).filter((f) => /^SKILL(\.\w+)?\.md$/.test(f));
  if (guides.length === 0) throw new Error(`no rendered guides in ${guideSrc}`);
  const written = [];
  rmSync(join(outSdk, "btwin", "topics"), { recursive: true, force: true });
  for (const f of guides) {
    const dest = join(outSdk, "btwin", f);
    // 305 P4: the core goes where `btwin skill` reads it; the rest into topics for `help("guide:<topic>")`.
    const { core, topics } = splitGuide(readFileSync(join(guideSrc, f), "utf8"));
    if (core.length > maxGuideLength) throw new Error(`the ${f} guide core is ${core.length} characters; keep it under ${maxGuideLength} so agents do not truncate it`);
    writeFile(dest, core);
    written.push(dest);
    const os = /^SKILL\.(\w+)\.md$/.exec(f)?.[1] ?? "default";
    for (const [topic, text] of Object.entries(topics)) {
      const t = join(outSdk, "btwin", "topics", os, `${topic}.md`);
      writeFile(t, text);
      written.push(t);
    }
  }
  return written;
}

/**
 * @param {{out: string, sdk?: string, sdkSkill?: string, packagingSkill?: string}} o
 * @returns {{guideVersion: string, files: string[]}}
 */
export function renderSkills(o) {
  const sdkSrc = o.sdk ?? join(repoRoot, "dist", "sdk");
  const sdkSkill = o.sdkSkill ?? join(repoRoot, "packages", "sdk", "skill");
  const guideSource = join(repoRoot, "packages", "sdk", "skill-body", "SKILL.md");
  const packagingSkill = o.packagingSkill ?? join(repoRoot, "packaging", "skill");
  mustExist(join(sdkSrc, "index.js"), "run: npm run build:sdk");
  mustExist(join(sdkSkill, "references", "clearing-state.md"), "packages/sdk/skill is missing");

  const sdkOut = join(o.out, "sdk");
  rmSync(sdkOut, { recursive: true, force: true });
  const skipDirs = new Set([SDK_GUIDE_DIR, "agent-skills"]);
  copyDir(sdkSrc, sdkOut, (src) => !skipDirs.has(src.slice(sdkSrc.length + 1).split(/[\\/]/)[0]));

  // Guides: split the SDK build's full guides.
  renderGuides(sdkSrc, sdkOut);
  const guideFm = frontmatter(readFileSync(guideSource, "utf8"));
  const guideVersion = guideFm.version ?? "0.0.0";

  // Entry skill.
  const skillOut = join(o.out, "skills", "btwin");
  rmSync(skillOut, { recursive: true, force: true });
  const skill = readFileSync(join(packagingSkill, "SKILL.md"), "utf8")
    .replace("{{GUIDE_VERSION}}", guideVersion)
    .replace("{{GUIDE_DATE}}", guideFm.date ?? "");
  writeFile(join(skillOut, "SKILL.md"), skill);
  writeFile(join(skillOut, "references", "install.md"), readFileSync(join(packagingSkill, "install.md"), "utf8"));
  writeFile(join(skillOut, "references", "clearing-state.md"), readFileSync(join(sdkSkill, "references", "clearing-state.md"), "utf8"));
  writeFile(join(skillOut, "agents", "openai.yaml"), readFileSync(join(sdkSkill, "agents", "openai.yaml"), "utf8"));
  const learnings = join(sdkSkill, "learnings");
  if (existsSync(learnings)) copyDir(learnings, join(skillOut, "learnings"));

  // Self-check: no other product's name in what an agent reads.
  const files = [];
  for (const root of [join(sdkOut, "btwin"), skillOut]) {
    for (const f of walk(root)) {
      files.push(f);
      if (!TEXT_EXT.test(f)) continue;
      const v = findBrandViolations(readFileSync(f, "utf8"), f.replace(/\\/g, "/"));
      if (v.length) throw new Error(`brand violation after render in ${f}:${v[0].line}: ${v[0].context}`);
    }
  }
  return { guideVersion, files };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const args = parseArgs(process.argv.slice(2));
  if (!args.out) {
    console.error("usage: render-skill.mjs --out <dir> [--sdk <dir>]");
    process.exit(2);
  }
  const r = renderSkills({ out: args.out, sdk: args.sdk });
  console.log(`rendered guide v${r.guideVersion}: ${r.files.length} files -> ${args.out}`);
}
