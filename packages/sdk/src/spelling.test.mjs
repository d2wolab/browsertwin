// Derived from an MIT-licensed SDK (see packages/sdk/LICENSE); modified for BrowserTwin.
import test from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import * as spelling from "../dist/src/spelling.js";
import { CANONICAL_CODE_PREFIX, marker } from "../dist/src/spelling.js";

const builtModule = fileURLToPath(new URL("../dist/src/spelling.js", import.meta.url));

test("markers are always [btwin:<name>]", () => {
  assert.equal(marker("notice"), "[btwin:notice]");
  assert.equal(marker("pages"), "[btwin:pages]");
  assert.equal(marker("skill-stale"), "[btwin:skill-stale]");
  assert.equal(CANONICAL_CODE_PREFIX, "BTWIN_");
});

test("the module has no spelling switch: no file beside it and no BTWIN_MARKERS change the markers", async () => {
  for (const key of Object.keys(spelling)) assert.doesNotMatch(key, /legacy|publicCode|canonicalCode|setSpelling|resolveSpelling/i, key);
  const dir = mkdtempSync(join(tmpdir(), "btwin-spelling-load-"));
  const previousEnv = process.env.BTWIN_MARKERS;
  try {
    copyFileSync(builtModule, join(dir, "copy.mjs"));
    writeFileSync(join(dir, "compat-legacy.json"), JSON.stringify({ markerPrefix: "other-name:", codePrefix: "OTHER_" }));
    process.env.BTWIN_MARKERS = "legacy";
    const copy = await import(pathToFileURL(join(dir, "copy.mjs")).href);
    assert.equal(copy.marker("notice"), "[btwin:notice]");
  } finally {
    if (previousEnv === undefined) delete process.env.BTWIN_MARKERS;
    else process.env.BTWIN_MARKERS = previousEnv;
    rmSync(dir, { recursive: true, force: true });
  }
});
