// Options for an app that embeds the engine. Defaults stay as before; each is opt-in.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseToggleShortcut, readDaemonConfig } from "../dist/compose/config.js";
import { applySettingsFile } from "../dist/compose/settings-file.js";
import { extensionFolder, manifestWithShortcut, shortcutLabel } from "../dist/ui/extension-copy.js";
import { BarFeed } from "../dist/hostapi/bar-feed.js";
import { handoffMessage, handoffTitle, iconTooltip } from "../dist/ui/attach.js";

test("embed options: nothing set = as before (display on, the manifest's shortcut)", () => {
  const c = readDaemonConfig([], {});
  assert.equal(c.display, undefined);
  assert.equal(c.toggleShortcut, undefined);
});

test("embed options: display off from the environment or the daemon's argv", () => {
  assert.equal(readDaemonConfig([], { WWT_DISPLAY: "0" }).display, false);
  assert.equal(readDaemonConfig(["--no-display"], {}).display, false);
  assert.equal(readDaemonConfig([], { WWT_DISPLAY: "1" }).display, undefined);
});

test("embed options: the toggle shortcut is off, another Chrome key, or (a bad key) the default", () => {
  assert.equal(parseToggleShortcut("off"), "off");
  assert.equal(parseToggleShortcut("none"), "off");
  assert.equal(parseToggleShortcut("ctrl+shift+u"), "Ctrl+Shift+U");
  assert.equal(parseToggleShortcut("Shift+Alt+7"), "Alt+Shift+7");
  assert.equal(parseToggleShortcut("Command+Shift+K"), "Command+Shift+K");
  assert.equal(parseToggleShortcut("Ctrl+F5"), "Ctrl+F5");
  // Chrome refuses these in a manifest (the extension would not load): the default stays
  for (const bad of ["Shift+U", "U", "Ctrl+Alt+U", "Ctrl+Shift+Ctrl+U", "Ctrl+Shift+ü", "Ctrl+Shift+Enter", "Hyper+U", ""]) assert.equal(parseToggleShortcut(bad), undefined, bad);
  assert.equal(readDaemonConfig([], { WWT_TOGGLE_SHORTCUT: "off" }).toggleShortcut, "off");
  assert.equal(readDaemonConfig(["--toggle-shortcut=Alt+Shift+Y"], { WWT_TOGGLE_SHORTCUT: "off" }).toggleShortcut, "Alt+Shift+Y");
  assert.equal(readDaemonConfig([], { WWT_TOGGLE_SHORTCUT: "Shift+Y" }).toggleShortcut, undefined);
});

test("embed options: an embedding app can set them in its data root's daemon-settings.json (the environment wins)", () => {
  const dir = mkdtempSync(join(tmpdir(), "wwt-embed-settings-"));
  const file = join(dir, "daemon-settings.json");
  writeFileSync(file, JSON.stringify({ schema: 1, env: { WWT_DISPLAY: "0", WWT_TOGGLE_SHORTCUT: "Ctrl+Shift+U", WWT_UPDATES: "0" } }));
  const env = {};
  const r = applySettingsFile(file, env);
  assert.deepEqual(r.applied.sort(), ["WWT_DISPLAY", "WWT_TOGGLE_SHORTCUT", "WWT_UPDATES"]);
  assert.equal(readDaemonConfig([], env).display, false);
  assert.equal(readDaemonConfig([], env).toggleShortcut, "Ctrl+Shift+U");
  writeFileSync(file, JSON.stringify({ env: { WWT_DISPLAY: "maybe", WWT_TOGGLE_SHORTCUT: "rm -rf" } }));
  assert.deepEqual(applySettingsFile(file, {}).ignored.sort(), ["WWT_DISPLAY", "WWT_TOGGLE_SHORTCUT"]);
});

test("embed options: the extension copy has the shortcut changed and every other file the same", () => {
  const root = mkdtempSync(join(tmpdir(), "wwt-embed-ext-"));
  const src = join(root, "ext");
  mkdirSync(join(src, "icons"), { recursive: true });
  const manifest = { manifest_version: 3, version: "1.2.3", commands: { "wwt-toggle-control": { suggested_key: { default: "Ctrl+Shift+Y", mac: "Command+Shift+Y" }, description: "Take over / give back control of this window" } } };
  writeFileSync(join(src, "manifest.json"), JSON.stringify(manifest));
  writeFileSync(join(src, "sw.js"), "// worker\n");
  writeFileSync(join(src, "icons", "a.png"), "png");
  assert.equal(extensionFolder(src, undefined, join(root, "copy")), src, "no option: the extension's own folder");
  const off = extensionFolder(src, "off", join(root, "copy"));
  assert.equal(off, join(root, "copy"));
  const m = JSON.parse(readFileSync(join(off, "manifest.json"), "utf8"));
  assert.equal(m.commands["wwt-toggle-control"].suggested_key, undefined, "off: the command stays (toolbar icon), no key");
  assert.equal(m.commands["wwt-toggle-control"].description, manifest.commands["wwt-toggle-control"].description);
  assert.equal(m.version, "1.2.3");
  assert.equal(readFileSync(join(off, "sw.js"), "utf8"), "// worker\n");
  assert.equal(readFileSync(join(off, "icons", "a.png"), "utf8"), "png");
  // another key; the copy follows a newer worker on disk
  writeFileSync(join(src, "sw.js"), "// worker 2\n");
  const other = extensionFolder(src, "Ctrl+Shift+U", join(root, "copy"));
  assert.deepEqual(JSON.parse(readFileSync(join(other, "manifest.json"), "utf8")).commands["wwt-toggle-control"].suggested_key, { default: "Ctrl+Shift+U" });
  assert.equal(readFileSync(join(other, "sw.js"), "utf8"), "// worker 2\n");
  assert.deepEqual(manifestWithShortcut(manifest, "Command+Shift+K").commands["wwt-toggle-control"].suggested_key, { mac: "Command+Shift+K" });
  // an unreadable extension: the original folder (the default shortcut), never a throw
  const notes = [];
  assert.equal(extensionFolder(join(root, "missing"), "off", join(root, "copy2"), (n) => notes.push(n)), join(root, "missing"));
  assert.match(notes[0], /default shortcut stays/);
});

test("embed options: the shortcut as a person reads it, and the words that mention it", () => {
  assert.equal(shortcutLabel(undefined, "darwin"), "⌘⇧Y");
  assert.equal(shortcutLabel(undefined, "win32"), "Ctrl+Shift+Y");
  assert.equal(shortcutLabel("Alt+Shift+U", "darwin"), "⌥⇧U");
  assert.equal(shortcutLabel("off", "win32"), undefined);
  assert.match(iconTooltip("user", undefined, "en"), /Ctrl\+Shift\+Y/, "default as before");
  assert.equal(iconTooltip("user", undefined, "en", null), "You are in control");
  assert.match(iconTooltip("user", undefined, "ko", "⌥⇧U"), /⌥⇧U로 돌려주기/);
  const space = { name: "t", stateText: "" };
  assert.match(handoffMessage(space), /툴바 버튼이나 Ctrl\+Shift\+Y로/);
  assert.match(handoffMessage(space, null), /툴바 버튼으로 돌려주세요/);
  assert.equal(handoffMessage(space, null), "t: AI가 제어권을 넘겼습니다.\n끝나면 툴바 버튼으로 돌려주세요.");
  assert.equal(handoffTitle(), "BrowserTwin: 사용자 차례");
  assert.equal(handoffMessage(space, "⌥⇧U", "en"), "t: the agent handed control to you.\nWhen done, hand back with the toolbar button or ⌥⇧U.");
  assert.equal(handoffTitle("en"), "BrowserTwin: your turn");
});

test("embed options: bar.poll says display: false only when the product's display is off", () => {
  const registry = { list: () => [], get: () => undefined, spaceOfTarget: () => undefined };
  const on = new BarFeed({ registry, browser: () => undefined });
  assert.equal("display" in on.snapshot(), false, "on: the answer is exactly as before");
  const off = new BarFeed({ registry, browser: () => undefined, display: false });
  assert.equal(off.snapshot().display, false);
  on.dispose();
  off.dispose();
});

test("embed options: Chrome's words for the shortcut against the manifest key (the daemon reinstalls when they differ)", async () => {
  const { sameShortcut } = await import("../dist/ui/extension-bridge.js");
  assert.equal(sameShortcut("⇧⌘U", "Ctrl+Shift+U", "darwin"), true, "macOS reads Ctrl as ⌘");
  assert.equal(sameShortcut("⇧⌘Y", "Ctrl+Shift+U", "darwin"), false, "a profile that kept the old key");
  assert.equal(sameShortcut("⌥⇧F5", "Alt+Shift+F5", "darwin"), true);
  assert.equal(sameShortcut("Ctrl+Shift+U", "Ctrl+Shift+U", "win32"), true);
  assert.equal(sameShortcut("Ctrl+Shift+Y", "Ctrl+Shift+U", "win32"), false);
  assert.equal(sameShortcut("", "off"), true);
  assert.equal(sameShortcut("Ctrl+Shift+Y", "off", "win32"), false);
  assert.equal(sameShortcut("", "Ctrl+Shift+U", "win32"), false, "another extension holds the key: none given");
});
