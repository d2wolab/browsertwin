/**
 * `wwt-bundle.json`: version, target and SHA-256 of every file of a bundle folder.
 * The installer verifies it before copying anything (integrity of an unpacked bundle).
 * @module
 */
import { join } from "node:path";

import { listFiles, sha256File, writeFile } from "./lib.mjs";

/** Writes the manifest into `dir` (the manifest itself is not listed). */
export async function writeBundleManifest(dir, { version, platform, arch, extra = {} }) {
  const files = [];
  for (const rel of listFiles(dir)) {
    if (rel === "wwt-bundle.json") continue;
    files.push({ path: rel, sha256: await sha256File(join(dir, ...rel.split("/"))) });
  }
  const manifest = { product: "BrowserTwin", version, platform, arch, builtAt: new Date().toISOString(), ...extra, files };
  writeFile(join(dir, "wwt-bundle.json"), JSON.stringify(manifest, null, 2) + "\n");
  return manifest;
}

/** Recomputes the file hashes of an existing manifest (after stapling changed the .app), keeping its other fields. */
export async function rewriteBundleManifest(dir) {
  const { readFileSync } = await import("node:fs");
  const { files, product, version, platform, arch, builtAt, ...extra } = JSON.parse(readFileSync(join(dir, "wwt-bundle.json"), "utf8"));
  return writeBundleManifest(dir, { version, platform, arch, extra });
}
