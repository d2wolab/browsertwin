#!/usr/bin/env node
/**
 * `npm run build:sdk` — builds the script SDK from `packages/sdk` (our copy, derived from an
 * MIT-licensed SDK; see packages/sdk/LICENSE) into `dist/sdk/`, the layout shipped as
 * `<version>/sdk/`: the bundle `index.js`, the full usage guides (`guide/`), the entry skill with the
 * site learnings (`agent-skills/btwin/`), the core of each guide and its topics (`btwin/`, what
 * `btwin skill` prints).
 *
 * Nothing is fetched: the source is in this repository.
 */
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { build } from "esbuild";

import { renderGuides } from "./release/render-skill.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const sdkSrc = join(root, "packages", "sdk");
const outDir = join(root, "dist", "sdk");

const { guidePlatforms, renderGuide } = await import(pathToFileURL(join(sdkSrc, "scripts", "render-guide.mjs")).href);
const { SDK_GUIDE_DIR, SDK_ENTRY_SKILL_DIR } = await import(pathToFileURL(join(sdkSrc, "scripts", "layout.mjs")).href);

rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

await build({
  entryPoints: [join(sdkSrc, "src", "index.ts")],
  outfile: join(outDir, "index.js"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  logLevel: "warning",
  legalComments: "none",
});

// Usage guide (`skill`): one file per platform plus the all-platform one.
const guideSource = join(sdkSrc, "skill-body", "SKILL.md");
const guideMarkdown = readFileSync(guideSource, "utf8");
const guideDir = join(outDir, SDK_GUIDE_DIR);
mkdirSync(guideDir, { recursive: true });
writeFileSync(join(guideDir, "SKILL.md"), renderGuide(guideMarkdown, { name: guideSource }));
for (const platform of guidePlatforms) writeFileSync(join(guideDir, `SKILL.${platform}.md`), renderGuide(guideMarkdown, { platform, name: guideSource }));

// Entry skill with the site learnings (the runtime reads them from this copy).
for (const entry of ["SKILL.md", "references", "scripts", "agents", "assets", "learnings"]) {
  const from = join(sdkSrc, "skill", entry);
  if (existsSync(from)) cpSync(from, join(outDir, "agent-skills", SDK_ENTRY_SKILL_DIR, entry), { recursive: true });
}

cpSync(join(sdkSrc, "LICENSE"), join(outDir, "LICENSE"));
const pkg = JSON.parse(readFileSync(join(sdkSrc, "package.json"), "utf8"));
writeFileSync(join(outDir, "wwt-sdk.json"), `${JSON.stringify({ source: "packages/sdk", version: pkg.version, builtAt: new Date().toISOString() }, null, 2)}\n`);

// Core of each guide and its topics in dist/sdk/btwin/ (the CLI reads that folder first).
renderGuides(outDir, outDir);

console.log(`SDK bundle ready: ${outDir}`);
