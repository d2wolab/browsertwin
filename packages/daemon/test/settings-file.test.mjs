import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { applySettingsFile, settingsFile, SETTINGS_KEYS } from "../dist/compose/settings-file.js";

function withFile(content, fn) {
  const dir = mkdtempSync(join(tmpdir(), "wwt-settings-"));
  try {
    const file = join(dir, "daemon-settings.json");
    if (content !== undefined) writeFileSync(file, content);
    return fn(file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("settings file: missing file changes nothing (defaults stay)", () => {
  withFile(undefined, (file) => {
    const env = {};
    const r = applySettingsFile(file, env);
    assert.deepEqual(env, {});
    assert.deepEqual(r, { applied: [], overridden: [], ignored: [] });
  });
});

test("settings file: accepted keys are applied, environment wins, unknown keys and bad values are ignored", () => {
  const content = JSON.stringify({ schema: 1, env: { WWT_COWORK: "1", WWT_WHEEL_MODE: "human", WWT_ISOLATE_PROBES: "1", WWT_TAB_GROUPS: "yes", WWT_DATA_ROOT: "/x", WWT_STALL_HANDOFF: 1 } });
  withFile(content, (file) => {
    const env = { WWT_ISOLATE_PROBES: "0" };
    const r = applySettingsFile(file, env);
    assert.deepEqual(env, { WWT_ISOLATE_PROBES: "0", WWT_COWORK: "1", WWT_WHEEL_MODE: "human" });
    assert.deepEqual(r.applied, ["WWT_COWORK", "WWT_WHEEL_MODE"]);
    assert.deepEqual(r.overridden, ["WWT_ISOLATE_PROBES"]);
    assert.deepEqual(r.ignored, ["WWT_TAB_GROUPS", "WWT_DATA_ROOT", "WWT_STALL_HANDOFF"]);
  });
});

test("settings file: WWT_UI_GRID / WWT_TAB_GROUPS \"0\" turn the defaults off", () => {
  withFile(JSON.stringify({ schema: 1, env: { WWT_UI_GRID: "0", WWT_TAB_GROUPS: "0" } }), (file) => {
    const env = {};
    assert.deepEqual(applySettingsFile(file, env).applied, ["WWT_UI_GRID", "WWT_TAB_GROUPS"]);
    assert.deepEqual(env, { WWT_UI_GRID: "0", WWT_TAB_GROUPS: "0" });
  });
});

test("settings file: broken JSON is reported, not thrown", () => {
  withFile("{nope", (file) => {
    const env = {};
    assert.deepEqual(applySettingsFile(file, env).ignored, ["(not JSON)"]);
    assert.deepEqual(env, {});
  });
});

test("settings file: path is under the data root; key list matches the menu bar app", () => {
  const p = { platform: "darwin", homedir: "/Users/x", username: "x", env: { WWT_DATA_ROOT: "/tmp/root" } };
  assert.equal(settingsFile(p), "/tmp/root/daemon-settings.json");
  assert.deepEqual(Object.keys(SETTINGS_KEYS).sort(), ["WWT_COWORK", "WWT_ISOLATE_PROBES", "WWT_SHOW_WINDOW", "WWT_STALL_HANDOFF", "WWT_TAB_GROUPS", "WWT_UI_GRID", "WWT_UI_LANG", "WWT_USER_TABS", "WWT_WHEEL_MODE"]);
  assert.deepEqual(SETTINGS_KEYS.WWT_SHOW_WINDOW, ["0", "1"], "quiet windows by default, listed first");
  assert.equal(SETTINGS_KEYS.WWT_UI_LANG.length, 12, "the twelve UI languages");
  assert.deepEqual(SETTINGS_KEYS.WWT_UI_GRID, ["1", "0"], "default on, listed first");
  assert.deepEqual(SETTINGS_KEYS.WWT_TAB_GROUPS, ["1", "0"], "default on, listed first");
  assert.deepEqual(SETTINGS_KEYS.WWT_ISOLATE_PROBES, ["1", "0"], "default on, listed first");
});

test("--prewarm (menu bar keep-ready) is off unless passed", async () => {
  const { readDaemonConfig } = await import("../dist/compose/config.js");
  assert.equal(readDaemonConfig([], {}).prewarm, undefined);
  assert.equal(readDaemonConfig(["--server-name=x", "--prewarm"], {}).prewarm, true);
});

test("settings file: the user's snapshot limits are accepted from the file (numbers only), env wins", async () => {
  const { USER_SETTINGS_KEYS } = await import("../dist/compose/settings-file.js");
  assert.deepEqual(Object.keys(USER_SETTINGS_KEYS).sort(), ["WWT_DISPLAY", "WWT_INFER_NAMES", "WWT_SNAPSHOT_FOLD", "WWT_SNAPSHOT_HIDDEN", "WWT_SNAPSHOT_MAX_CHARS", "WWT_TOGGLE_SHORTCUT", "WWT_UI_CLOUD_LOOK", "WWT_UI_EDGE", "WWT_UI_EDGE_ADAPT", "WWT_UI_EDGE_LEVEL", "WWT_UI_RIPPLE", "WWT_UPDATES"]);
  // options for an app that embeds the engine (see embed-options.test.mjs)
  // the page edge options, default first (cloud, level 2, ripple and busy-page drawing on)
  assert.deepEqual(USER_SETTINGS_KEYS.WWT_UI_EDGE, ["cloud", "dots", "none"]);
  assert.deepEqual(USER_SETTINGS_KEYS.WWT_UI_EDGE_LEVEL, ["2", "1", "3"]);
  assert.deepEqual(USER_SETTINGS_KEYS.WWT_UI_RIPPLE, ["1", "0"]);
  assert.deepEqual(USER_SETTINGS_KEYS.WWT_UI_EDGE_ADAPT, ["1", "0"]);
  assert.deepEqual(USER_SETTINGS_KEYS.WWT_UI_CLOUD_LOOK, ["ab", "b", "plain"]);
  withFile(JSON.stringify({ schema: 1, env: { WWT_SNAPSHOT_MAX_CHARS: "40000", WWT_SNAPSHOT_HIDDEN: "exclude" } }), (file) => {
    const env = {};
    assert.deepEqual(applySettingsFile(file, env).applied.sort(), ["WWT_SNAPSHOT_HIDDEN", "WWT_SNAPSHOT_MAX_CHARS"]);
    assert.equal(env.WWT_SNAPSHOT_MAX_CHARS, "40000");
  });
  withFile(JSON.stringify({ schema: 1, env: { WWT_SNAPSHOT_MAX_CHARS: "1e9", WWT_SNAPSHOT_HIDDEN: "maybe" } }), (file) => {
    const env = {};
    assert.deepEqual(applySettingsFile(file, env).ignored.sort(), ["WWT_SNAPSHOT_HIDDEN", "WWT_SNAPSHOT_MAX_CHARS"]);
  });
});
