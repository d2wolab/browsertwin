import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runCli } from "../dist/main.js";

const GUIDE = "[btwin:skill] btwin usage guide v1 (macos)\nPrints `[btwin:notice]` once; fails with BTWIN_TIMEOUT.\n[btwin:skill] end of guide v1\n";
// Bytes that are not text in the new spelling: printed as they are.
const OTHER = "[other-tool:skill] guide v1\nOTHER_TIMEOUT é\n";

function sdkDir(guide) {
  const dir = mkdtempSync(join(tmpdir(), "wwt-cli-spelling-"));
  writeFileSync(join(dir, "index.js"), "export {};\n");
  mkdirSync(join(dir, "btwin"));
  writeFileSync(join(dir, "btwin", "SKILL.macos.md"), guide);
  return dir;
}

async function skill(dir, env = {}) {
  const out = [];
  const code = await runCli(["skill"], {
    readStdin: async () => Buffer.alloc(0),
    stdout: (c) => out.push(Buffer.from(c)),
    stderr: () => {},
    stdinIsTTY: false,
    stdoutIsTTY: false,
    platform: { platform: "darwin", env: { WWT_SDK_PATH: dir, ...env }, homedir: tmpdir(), username: "t" },
    cwd: process.cwd(),
    onInterrupt: () => () => {},
  });
  assert.equal(code, 0);
  const text = Buffer.concat(out).toString("utf8");
  return { override: text.slice(0, text.indexOf("\n") + 1), guide: text.slice(text.indexOf("\n") + 1) };
}

test("skill: the guide is printed as the file holds it", async () => {
  assert.equal((await skill(sdkDir(GUIDE))).guide, GUIDE);
  assert.equal((await skill(sdkDir(OTHER))).guide, OTHER, "nothing is rewritten");
});

test("skill: BTWIN_MARKERS no longer changes anything", async () => {
  assert.equal((await skill(sdkDir(GUIDE), { BTWIN_MARKERS: "legacy" })).guide, GUIDE);
  assert.equal((await skill(sdkDir(GUIDE), { BTWIN_MARKERS: "btwin" })).guide, GUIDE);
});

test("skill: the override line uses [btwin:skill]", async () => {
  assert.match((await skill(sdkDir(GUIDE))).override, /^\[btwin:skill\] source=env dir=/);
  assert.match((await skill(sdkDir(GUIDE), { BTWIN_MARKERS: "legacy" })).override, /^\[btwin:skill\] source=env dir=/);
});
