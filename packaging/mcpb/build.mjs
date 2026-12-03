#!/usr/bin/env node
/**
 * Builds the Claude Desktop extension `btwin.mcpb` (MCPB: a ZIP with manifest.json at
 * the root). The bundle holds only the manifest, the launcher and the logo; the server is
 * the installed `btwin mcp`.
 *
 *   node packaging/mcpb/build.mjs [--out <file>] [--version <x.y.z>]
 *
 * Default output: dist/mcpb/btwin.mcpb; default version: the root package.json version.
 * No dependencies (the ZIP writer is below), so the release scripts can call it as is.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateRawSync } from "node:zlib";

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "..", "..");

/** Product version: the root package.json (the one source, scripts/sync-version.mjs). */
export function cliVersion() {
  return JSON.parse(readFileSync(join(repo, "package.json"), "utf8")).version;
}

/** Bundle entries: [path in zip, bytes]. */
export function bundleFiles(version = cliVersion()) {
  const manifest = readFileSync(join(here, "manifest.json"), "utf8").replace("{{VERSION}}", version);
  JSON.parse(manifest);
  return [
    ["manifest.json", Buffer.from(manifest)],
    ["server/launch.cjs", readFileSync(join(here, "server", "launch.cjs"))],
    // The BrowserTwin logo (white mark on the black tile).
    ["icon.png", readFileSync(join(repo, "apps", "menubar", "icons", "icon.png"))],
  ];
}

/** Minimal ZIP (deflate, no extras); fixed timestamp so builds are reproducible. */
export function zip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  const DOS_TIME = 0;
  const DOS_DATE = (2026 - 1980) << 9 | 1 << 5 | 1;
  for (const [name, data] of entries) {
    const nameBuf = Buffer.from(name, "utf8");
    const packed = deflateRawSync(data, { level: 9 });
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x031e, 4); // made by: Unix, 3.0
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(packed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBuf, packed);
    centrals.push(central, nameBuf);
    offset += local.length + nameBuf.length + packed.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const opt = (n) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : undefined);
  const out = resolve(opt("--out") ?? join(repo, "dist", "mcpb", "btwin.mcpb"));
  mkdirSync(dirname(out), { recursive: true });
  const bytes = zip(bundleFiles(opt("--version") ?? cliVersion()));
  writeFileSync(out, bytes);
  console.log(`built ${out} (${bytes.length} bytes)`);
}
