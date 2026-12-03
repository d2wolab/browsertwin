#!/usr/bin/env node
/**
 * Gets the Node.js runtime to bundle (and to use as the SEA base) from the official
 * distribution and verifies it against the published SHASUMS256.txt.
 *
 *   node scripts/release/fetch-node.mjs [--platform win32] [--arch x64] [--version 24.19.0]
 *
 * Output: `.wwt-build/cache/node/<version>-<platform>-<arch>/node(.exe)` (git-ignored), plus
 * Node's LICENSE for the notices. Prints the binary path on the last line.
 *
 * Limits: the checksum file comes from the same host over HTTPS; it is not GPG-verified
 * (the signature check needs the release keys).
 *
 * @module
 */
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { NODE_VERSION, buildRoot, parseArgs, target } from "./lib.mjs";

const DIST = "https://nodejs.org/dist";

async function download(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`GET ${url} -> ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

/**
 * @param {{platform?: string, arch?: string, version?: string}} [o]
 * @returns {Promise<{binary: string, license: string, version: string}>}
 */
export async function fetchNode(o = {}) {
  const t = target(o.platform, o.arch);
  const version = o.version ?? NODE_VERSION;
  const dir = join(buildRoot, "cache", "node", `${version}-${t.platform}-${t.arch}`);
  const binary = join(dir, t.node);
  const license = join(dir, "LICENSE");
  if (existsSync(binary) && existsSync(license)) return { binary, license, version };

  const slug = `node-v${version}-${t.platform === "win32" ? "win" : "darwin"}-${t.arch}`;
  const file = `${slug}.${t.platform === "win32" ? "zip" : "tar.gz"}`;
  mkdirSync(dir, { recursive: true });
  const sums = (await download(`${DIST}/v${version}/SHASUMS256.txt`)).toString("utf8");
  const line = sums.split("\n").find((l) => l.trim().endsWith(` ${file}`));
  if (!line) throw new Error(`no checksum for ${file} in SHASUMS256.txt`);
  const expected = line.trim().split(/\s+/)[0];
  const archive = await download(`${DIST}/v${version}/${file}`);
  const actual = createHash("sha256").update(archive).digest("hex");
  if (actual !== expected) throw new Error(`checksum mismatch for ${file}: expected ${expected}, got ${actual}`);

  const archivePath = join(dir, file);
  writeFileSync(archivePath, archive);
  const extractDir = join(dir, "x");
  rmSync(extractDir, { recursive: true, force: true });
  mkdirSync(extractDir);
  // bsdtar reads both .zip and .tar.gz (Windows 10+ tar.exe, macOS tar)
  const tarBin = t.platform === "win32" && process.platform === "win32" ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";
  const r = spawnSync(tarBin, ["-xf", archivePath, "-C", extractDir], { stdio: "inherit" });
  if (r.status !== 0) throw new Error("tar extraction failed");
  const root = join(extractDir, readdirSync(extractDir).find((n) => n.startsWith("node-v")));
  copyFileSync(join(root, t.platform === "win32" ? "node.exe" : join("bin", "node")), binary);
  copyFileSync(join(root, "LICENSE"), license);
  writeFileSync(join(dir, "checksum.txt"), `${expected}  ${file}\n`);
  rmSync(extractDir, { recursive: true, force: true });
  rmSync(archivePath, { force: true });
  return { binary, license, version };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const a = parseArgs(process.argv.slice(2));
  const r = await fetchNode({ platform: a.platform, arch: a.arch, version: a.version });
  console.log(r.binary);
}
