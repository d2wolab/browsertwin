#!/usr/bin/env node
// Toolbar icon set (states agent / user / idle / attention, sizes 16·32·48·128, icons/svg/*.svg, ext/icon-svg.js):
// the wwt-lite globe mark, drawn by
// scripts/logo/apply.mjs from scripts/logo/mark.mjs. This forwards to it so the old command still works.
// The earlier two-card drawing (Tabler glyphs, scripts/icon-render.mjs) is no longer written.
//   node packages/extension/scripts/make-icons.mjs
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const r = spawnSync(process.execPath, [path.join(repo, "scripts/logo/apply.mjs"), "--only", "extension"], { stdio: "inherit" });
process.exit(r.status ?? 1);
