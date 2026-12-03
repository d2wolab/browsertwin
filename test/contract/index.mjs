/**
 * Entry of `node --test test/contract/` (this folder's package.json points
 * `main` here, so Node runs it when given the directory).
 *
 * Runs the contract suite once per adapter in ./adapters. Select with
 * WWT_CONTRACT_ADAPTERS=fake,worker (default: every adapter file present;
 * each adapter's available() may skip itself, e.g. daemon-real without the
 * real-browser lock opt-in).
 */
import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { defineContractSuite } from "./suite.mjs";

const dir = join(dirname(fileURLToPath(import.meta.url)), "adapters");
const wanted = process.env.WWT_CONTRACT_ADAPTERS?.split(",").map((s) => s.trim()).filter(Boolean);
const files = readdirSync(dir)
  .filter((f) => f.endsWith(".mjs"))
  .sort((a, b) => (a === "fake.mjs" ? -1 : b === "fake.mjs" ? 1 : a.localeCompare(b)));

for (const file of files) {
  const name = file.replace(/\.mjs$/, "");
  if (wanted && !wanted.includes(name)) continue;
  const adapter = (await import(pathToFileURL(join(dir, file)).href)).default;
  defineContractSuite(adapter);
}
