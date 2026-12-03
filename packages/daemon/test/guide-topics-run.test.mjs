// Inside a real `btwin nodejs` run (real worker and SDK bundle, fake browser host), help("guide:<topic>")
// prints the part of the usage guide that `btwin skill` names in one line.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";

import { startTestDaemon, repoRoot } from "./runner-helpers.mjs";

const built = existsSync(join(repoRoot, "dist", "sdk", "btwin", "topics"));

test("runner: help(\"guide\") lists the topics and help(\"guide:files\") prints one", { skip: !built && "run `npm run build:sdk` first" }, async () => {
  const t = await startTestDaemon();
  try {
    const list = await t.cli(["nodejs"], { stdin: 'help("guide")' });
    assert.equal(list.code, 0, list.stderr);
    for (const topic of ["files", "js", "popups", "selectors", "visual"]) assert.match(list.stdout, new RegExp(`help\\("guide:${topic}"\\)`));
    const files = await t.cli(["nodejs"], { stdin: 'help("guide:files")' });
    assert.equal(files.code, 0, files.stderr);
    assert.match(files.stdout, /^\[btwin:guide-topic\] files \(usage guide v/);
    assert.match(files.stdout, /download\.saveAs\(\)/);
    const api = await t.cli(["nodejs"], { stdin: 'help("page.click")' });
    assert.equal(api.code, 0);
    assert.doesNotMatch(api.stdout, /guide-topic/, "API help is the SDK's own");
  } finally {
    await t.close();
  }
});
