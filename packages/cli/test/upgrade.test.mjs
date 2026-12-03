import test from "node:test";
import assert from "node:assert/strict";

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { currentPlatform } from "@wwt/protocol/paths";
import { runCli } from "../dist/main.js";

function isolated() {
  const dir = mkdtempSync(join(tmpdir(), "btwin-upgrade-test-"));
  const env = { WWT_INSTALL_ROOT: join(dir, "BrowserTwin"), WWT_INSTALL_HOME: dir, WWT_UPDATE_SOURCE: join(dir, "no-such-source") };
  for (const k of Object.keys(env)) env[`BTWIN_${k.slice(4)}`] = env[k];
  return env;
}

function io() {
  const err = [];
  const out = [];
  return {
    err,
    out,
    io: {
      readStdin: async () => Buffer.alloc(0),
      stdout: (c) => out.push(String(c)),
      stderr: (c) => err.push(String(c)),
      stdinIsTTY: false,
      stdoutIsTTY: false,
      // Never the real install or the network: an empty temp install root and a missing local source.
      platform: { ...currentPlatform(), env: { ...process.env, ...isolated() } },
      cwd: process.cwd(),
      onInterrupt: () => () => {},
    },
  };
}

test("upgrade: without an update source (or without upgrade.ts) it fails with exit 1 and says why", async () => {
  const t = io();
  const code = await runCli(["upgrade"], t.io);
  assert.equal(code, 1);
  assert.match(t.err.join(""), /upgrade/);
});

test("upgrade: --help prints the topic text; network sources are never fetched", async () => {
  const t = io();
  assert.equal(await runCli(["upgrade", "--help"], t.io), 0);
  assert.match(t.out.join(""), /btwin upgrade/);
  const n = io();
  const code = await runCli(["upgrade", "--from", "https://example.invalid/latest.json"], n.io);
  assert.equal(code, 1, "refused, not downloaded");
});

test("help: no 'an wwt-browser' typo", async () => {
  const { HELP_NODEJS, HELP_GENERAL, HELP_SKILL, HELP_IMPORT, HELP_UPGRADE } = await import("../dist/help-text.js");
  for (const text of [HELP_NODEJS, HELP_GENERAL, HELP_SKILL, HELP_IMPORT, HELP_UPGRADE]) assert.doesNotMatch(text, /\ban (wwt-browser|btwin)/);
});

test("import: not supported (login data is never copied); exit 1 without touching the daemon; general help does not list it", async () => {
  const t = io();
  assert.equal(await runCli(["import", "list"], t.io), 1);
  assert.match(t.err.join(""), /not available/);
  assert.match(t.err.join(""), /never copies passwords,\s+cookies, sign-ins/);
  assert.match(t.err.join(""), /btwin setup/);
  assert.equal(await runCli(["import", "--browser", "chrome"], io().io), 1);
  const { generalHelp } = await import("../dist/main.js");
  assert.doesNotMatch(generalHelp(), /import/);
  // the help topic is the same text, and nothing in it names browsers we do not support or other products' features
  const { HELP_IMPORT } = await import("../dist/help-text.js");
  assert.doesNotMatch(HELP_IMPORT, /default browser|Comet|Firefox|Zen|Arc|Dia|Brave|Opera|Vivaldi|Yandex/);
});

// An app that ships the engine manages its version; `btwin upgrade` then installs nothing.
test("upgrade: updates off (BTWIN_UPDATES=0, install.json, or the data root's daemon-settings.json) installs nothing", async () => {
  const { writeFileSync: write, mkdirSync: mkdir } = await import("node:fs");
  const cases = [
    (env) => ({ ...env, BTWIN_UPDATES: "0" }),
    (env) => {
      mkdir(env.BTWIN_INSTALL_ROOT, { recursive: true });
      write(join(env.BTWIN_INSTALL_ROOT, "install.json"), JSON.stringify({ version: "0.1.0", updates: "off" }));
      return env;
    },
    (env) => {
      const data = join(env.BTWIN_INSTALL_HOME, "data");
      mkdir(data, { recursive: true });
      write(join(data, "daemon-settings.json"), JSON.stringify({ env: { WWT_UPDATES: "0" } }));
      return { ...env, BTWIN_DATA_ROOT: data, WWT_DATA_ROOT: data };
    },
  ];
  for (const [i, make] of cases.entries()) {
    for (const args of [["upgrade"], ["upgrade", "--check"]]) {
      const t = io();
      t.io.platform = { ...t.io.platform, env: make({ ...t.io.platform.env }) };
      const code = await runCli(args, t.io);
      assert.equal(code, 0, `case ${i} ${args.join(" ")}: ${t.err.join("")}`);
      assert.match(t.out.join(""), /Updates are off \((BTWIN_UPDATES=0|install\.json|daemon-settings\.json)\).*Nothing was installed/, `case ${i}`);
    }
  }
  // without the option the missing source still fails as before (updates are on by default)
  const t = io();
  assert.equal(await runCli(["upgrade"], t.io), 1);
});
