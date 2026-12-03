#!/usr/bin/env node
/**
 * Compiles packaging/windows/wwt-lite.iss with Inno Setup (ISCC) into dist/wwt-lite-setup.exe.
 *
 *   node scripts/release/build-installer-win.mjs [--bundle <dir>] [--out dist] [--iscc <path>]
 *
 * ISCC is looked up in `--iscc`, `WWT_ISCC`, the default Inno Setup folders and the PATH. It is
 * NEVER installed here: when it is missing the script exits with code 3 and says what to do.
 * Signing (optional): set `WWT_SIGNTOOL_CMD` to a command line that signs `$f` (for example
 * `signtool sign /fd sha256 /tr <timestamp-url> /f <pfx> /p <password-from-secret-store> $f`);
 * it is passed to ISCC as a sign tool named `wwtsign`. No certificate exists in the 2-week scope.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { buildRoot, parseArgs, productVersion, repoRoot, target } from "./lib.mjs";

function findIscc(explicit) {
  const candidates = [explicit, process.env.WWT_ISCC].filter(Boolean);
  const bases = [process.env["ProgramFiles(x86)"], process.env.ProgramFiles, process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, "Programs")].filter(Boolean);
  for (const base of bases) candidates.push(join(base, "Inno Setup 6", "ISCC.exe"));
  for (const c of candidates) if (existsSync(c)) return c;
  const where = spawnSync("where.exe", ["iscc"], { encoding: "utf8" });
  if (where.status === 0) return where.stdout.split(/\r?\n/)[0];
  return undefined;
}

/** @returns {{status: "missing-tool"} | {status: "built", file: string}} */
export function buildInstallerWin(o = {}) {
  if (process.platform !== "win32") throw new Error("the Windows installer is built on Windows");
  const t = target();
  const version = productVersion();
  const bundle = resolve(o.bundle ?? join(buildRoot, "package", t.bundleName(version)));
  const out = resolve(o.out ?? join(repoRoot, "dist"));
  const iscc = findIscc(o.iscc);
  if (!iscc) return { status: "missing-tool" };
  if (!existsSync(join(bundle, "wwt-bundle.json"))) throw new Error(`no bundle at ${bundle}: run node scripts/release/build-bundle.mjs`);
  mkdirSync(out, { recursive: true });
  const args = [`/DAppVersion=${version}`, `/DSourceDir=${bundle}`, `/DOutputDir=${out}`];
  if (process.env.WWT_SIGNTOOL_CMD) args.push(`/Swwtsign=${process.env.WWT_SIGNTOOL_CMD}`, "/DSignToolName=wwtsign");
  args.push(join(repoRoot, "packaging", "windows", "wwt-lite.iss"));
  const r = spawnSync(iscc, args, { stdio: "inherit" });
  if (r.status !== 0) throw new Error(`ISCC failed (exit ${r.status})`);
  return { status: "built", file: join(out, "btwin-setup.exe") };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const r = buildInstallerWin(parseArgs(process.argv.slice(2)));
  if (r.status === "missing-tool") {
    console.error("Inno Setup (ISCC.exe) was not found. It is not installed automatically. Install Inno Setup 6 (needs user approval) or pass --iscc <path>, then run this again.");
    process.exitCode = 3;
  } else console.log(`built ${r.file}`);
}
