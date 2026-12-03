#!/usr/bin/env node
/**
 * Builds the single-executable CLI (Node SEA) for the host platform:
 *
 *   node scripts/release/build-cli-sea.mjs --out <dir> [--node-binary <path>]
 *
 * Writes `<dir>/wwt-browser(.exe)` and `<dir>/wwt-browserd(.exe)` (same binary; the name
 * selects CLI or daemon launcher, see packaging/sea/entry.mjs).
 *
 * Steps: esbuild (CJS bundle of packages/cli/dist) → `node --experimental-sea-config` (blob,
 * made by the same Node that is copied) → postject into a copy of that Node.
 * `node --build-sea` (Node 25.5+) is used when the Node binary supports it.
 * esbuild comes from the root `node_modules` or, until the root adds it, from the SDK build.
 * postject is installed into `.wwt-build/tools` (not globally).
 *
 * Authenticode / codesign signing is NOT done here (no certificates): see sign-*.mjs.
 *
 * @module
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { buildRoot, mustExist, parseArgs, repoRoot, target } from "./lib.mjs";
import { fetchNode } from "./fetch-node.mjs";

const SENTINEL = "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2";

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { stdio: "inherit", windowsHide: true, ...opts });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")} failed (exit ${r.status})`);
}

function findEsbuild() {
  const candidates = [join(repoRoot, "node_modules")];
  for (const base of candidates) {
    if (existsSync(join(base, "esbuild", "package.json"))) return createRequire(join(base, "esbuild", "package.json"))("./lib/main.js");
  }
  throw new Error("esbuild not found (npm run build:sdk installs it with the SDK build; root should add it as a devDependency)");
}

function ensurePostject() {
  const dir = join(buildRoot, "tools");
  const bin = join(dir, "node_modules", "postject", "dist", "cli.js");
  if (!existsSync(bin)) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "package.json"), '{"name":"wwt-build-tools","private":true}\n');
    // Run outside `npm run` there is no npm_execpath: Windows keeps npm next to node.exe,
    // macOS/Linux (official installer, nvm) under <prefix>/lib/node_modules.
    const npmCli = process.env.npm_execpath?.endsWith(".js")
      ? process.env.npm_execpath
      : [join(process.execPath, "..", "node_modules", "npm", "bin", "npm-cli.js"), join(process.execPath, "..", "..", "lib", "node_modules", "npm", "bin", "npm-cli.js")].find((f) => existsSync(f)) ??
        join(process.execPath, "..", "node_modules", "npm", "bin", "npm-cli.js");
    run(process.execPath, [npmCli, "install", "--no-audit", "--no-fund", "--save-exact", "postject@1.0.0-alpha.6"], { cwd: dir });
  }
  return bin;
}

/**
 * @param {{out: string, nodeBinary?: string, platform?: string, arch?: string}} o
 * @returns {Promise<{cli: string, daemon: string}>}
 */
export async function buildCliSea(o) {
  const t = target(o.platform, o.arch);
  if (t.platform !== process.platform || t.arch !== process.arch) throw new Error(`SEA can only be built for the host (${process.platform}-${process.arch}), not ${t.platform}-${t.arch}`);
  mustExist(join(repoRoot, "packages", "cli", "dist", "main.js"), "run: npm run build");
  const nodeBinary = o.nodeBinary ?? (await fetchNode({ platform: t.platform, arch: t.arch })).binary;
  const work = join(buildRoot, "sea");
  rmSync(work, { recursive: true, force: true });
  mkdirSync(work, { recursive: true });
  mkdirSync(o.out, { recursive: true });

  const esbuild = findEsbuild();
  const bundle = join(work, "entry.cjs");
  await esbuild.build({
    entryPoints: [join(repoRoot, "packaging", "sea", "entry.mjs")],
    outfile: bundle,
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node24",
    legalComments: "none",
    define: { "import.meta.url": "__wwtImportMetaUrl" },
    banner: { js: 'const __wwtImportMetaUrl = require("node:url").pathToFileURL(__filename).href;' },
    logLevel: "warning",
  });

  const blob = join(work, "sea-prep.blob");
  const config = join(work, "sea-config.json");
  writeFileSync(config, JSON.stringify({ main: bundle, output: blob, disableExperimentalSEAWarning: true, useCodeCache: false }));
  run(nodeBinary, ["--experimental-sea-config", config]);

  const cli = join(o.out, t.cli);
  copyFileSync(nodeBinary, cli);
  // macOS (Apple silicon) kills a binary whose signature no longer matches (exit 137), and
  // injection invalidates Node's signature: drop it first, re-sign ad hoc after (Node SEA docs).
  // A real Developer ID signature is applied later by the pkg step when a certificate is set.
  if (t.platform === "darwin") run("codesign", ["--remove-signature", cli]);
  const postject = ensurePostject();
  const args = [postject, cli, "NODE_SEA_BLOB", blob, "--sentinel-fuse", SENTINEL];
  if (t.platform === "darwin") args.push("--macho-segment-name", "NODE_SEA");
  run(nodeBinary, args);
  if (t.platform === "darwin") run("codesign", ["--force", "--sign", "-", cli]);

  const daemon = join(o.out, t.daemon);
  copyFileSync(cli, daemon);
  return { cli, daemon, entrySize: readFileSync(bundle).length };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const a = parseArgs(process.argv.slice(2));
  if (!a.out) {
    console.error("usage: build-cli-sea.mjs --out <dir> [--node-binary <path>]");
    process.exit(2);
  }
  const r = await buildCliSea({ out: a.out, nodeBinary: a.nodeBinary });
  console.log(`built ${r.cli}\nbuilt ${r.daemon}`);
}
