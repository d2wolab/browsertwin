// Composition pieces that need no Chrome (names start with "compose").
import test from "node:test";
import assert from "node:assert/strict";

import { parseBrowser, parseOffFlag, parseOnFlag, parseUiCloudLook, parseUiLang, parseUiStyle, readDaemonConfig } from "../dist/compose/config.js";
import { UiRouter } from "../dist/compose/ui-router.js";

test("compose: readDaemonConfig — flags, env, defaults", () => {
  const d = readDaemonConfig([], {});
  assert.equal(d.serverName, "default");
  assert.equal(d.profileId, "default");
  assert.equal(d.windowSize, undefined);
  assert.equal(d.chromeIdleMs, 0, "idle close off by default (stuck chrome.exe after close)");
  assert.match(d.extensionPath ?? "", /ext$/, "extension on by default");
  assert.equal(d.uiStyle, "rich", "default: rich");
  assert.equal(d.uiLang, parseUiLang(undefined), "default: the OS language (ko on a Korean Mac, en on CI)");
  assert.equal(d.uiGrid, true, "default: grid on (drawn in rich only)");
  // Dot edge level 2, ripple and busy-page drawing on
  assert.deepEqual({ edge: d.uiEdge, level: d.uiEdgeLevel, ripple: d.uiRipple, adapt: d.uiEdgeAdapt }, { edge: "cloud", level: 2, ripple: true, adapt: true });
  const off = readDaemonConfig([], { WWT_UI_EDGE: "none", WWT_UI_EDGE_LEVEL: "3", WWT_UI_RIPPLE: "0", WWT_UI_EDGE_ADAPT: "0" });
  assert.deepEqual({ edge: off.uiEdge, level: off.uiEdgeLevel, ripple: off.uiRipple, adapt: off.uiEdgeAdapt }, { edge: "none", level: 3, ripple: false, adapt: false });
  const odd = readDaemonConfig([], { WWT_UI_EDGE: "dots", WWT_UI_EDGE_LEVEL: "9" });
  assert.deepEqual({ edge: odd.uiEdge, level: odd.uiEdgeLevel }, { edge: "dots", level: 2 }, "the dot edge stays an option; an unknown level is the default");
  assert.equal(readDaemonConfig([], { WWT_UI_EDGE: "odd" }).uiEdge, "cloud", "an unknown edge is the default");
  // Cloud look: not set = not passed (the layer's default "ab")
  assert.ok(!("uiCloudLook" in d), "WWT_UI_CLOUD_LOOK unset: nothing passed");
  assert.equal(readDaemonConfig([], { WWT_UI_CLOUD_LOOK: "plain" }).uiCloudLook, "plain");
  assert.equal(readDaemonConfig([], { WWT_UI_CLOUD_LOOK: "ab" }).uiCloudLook, "ab");
  assert.equal(readDaemonConfig([], { WWT_UI_CLOUD_LOOK: "b" }).uiCloudLook, "b");
  assert.equal(d.tabGroups, true, "default: tab groups on");
  assert.equal(d.toolbarPanel, false, "C4 default: toolbar panel off");
  const c = readDaemonConfig(["--server-name=e2e", "--profile=work"], { WWT_WINDOW_SIZE: "800x600", WWT_CHROME_IDLE_MS: "0", WWT_EXTENSION: "0" });
  assert.deepEqual(
    { s: c.serverName, p: c.profileId, w: c.windowSize, i: c.chromeIdleMs, e: c.extensionPath },
    { s: "e2e", p: "work", w: { width: 800, height: 600 }, i: 0, e: undefined },
  );
  assert.equal(readDaemonConfig([], { WWT_WINDOW_SIZE: "big", WWT_CHROME_IDLE_MS: "-1" }).windowSize, undefined);
  assert.equal(readDaemonConfig([], { WWT_CHROME_IDLE_MS: "-1" }).chromeIdleMs, 0);
  assert.equal(readDaemonConfig([], { WWT_EXTENSION_PATH: "/x/ext2" }).extensionPath, "/x/ext2");
});

test("compose: readDaemonConfig — WWT_UI_* / WWT_TOOLBAR_PANEL", () => {
  assert.equal(parseUiStyle(undefined), "rich");
  assert.equal(parseUiStyle("rich"), "rich");
  assert.equal(parseUiStyle("quiet"), "quiet");
  assert.equal(parseUiStyle("loud"), "rich");
  // Twelve UI languages; unset or unknown → the OS language, else English.
  assert.equal(parseUiLang("en"), "en");
  assert.equal(parseUiLang("ko"), "ko");
  assert.equal(parseUiLang("fr"), "fr");
  assert.equal(parseUiLang("zh-TW"), "zh-Hant");
  assert.equal(parseUiLang(undefined, { LANG: "ja_JP.UTF-8" }, "linux"), "ja");
  assert.equal(parseUiLang("xx", { LANG: "de_DE.UTF-8" }, "linux"), "de");
  assert.equal(parseUiLang(undefined, { LANG: "sv_SE.UTF-8" }, "linux") === "sv" ? "bad" : "ok", "ok");
  assert.equal(parseOnFlag(undefined), false);
  assert.equal(parseOnFlag("1"), true);
  assert.equal(parseOnFlag("0"), false);
  assert.equal(parseOnFlag("true"), false);
  assert.equal(parseOffFlag(undefined), true);
  assert.equal(parseOffFlag("1"), true);
  assert.equal(parseOffFlag(""), true);
  assert.equal(parseOffFlag("0"), false);

  const on = readDaemonConfig([], {
    WWT_UI_STYLE: "rich",
    WWT_UI_LANG: "en",
    WWT_UI_GRID: "1",
    WWT_TOOLBAR_PANEL: "1",
  });
  assert.deepEqual(
    { style: on.uiStyle, lang: on.uiLang, grid: on.uiGrid, panel: on.toolbarPanel },
    { style: "rich", lang: "en", grid: true, panel: true },
  );

  const off = readDaemonConfig([], {
    WWT_UI_STYLE: "quiet",
    WWT_UI_LANG: "ko",
    WWT_UI_GRID: "0",
    WWT_TOOLBAR_PANEL: "",
  });
  assert.deepEqual(
    { style: off.uiStyle, lang: off.uiLang, grid: off.uiGrid, panel: off.toolbarPanel },
    { style: "quiet", lang: "ko", grid: false, panel: false },
  );

  // Unset = rich with the grid; WWT_UI_GRID=0 turns only the grid off; quiet keeps the grid flag but draws no layer.
  const unset = readDaemonConfig([], {});
  assert.deepEqual({ style: unset.uiStyle, grid: unset.uiGrid }, { style: "rich", grid: true });
  const noGrid = readDaemonConfig([], { WWT_UI_GRID: "0" });
  assert.deepEqual({ style: noGrid.uiStyle, grid: noGrid.uiGrid }, { style: "rich", grid: false });
  assert.equal(readDaemonConfig([], { WWT_UI_STYLE: "quiet" }).uiStyle, "quiet");
});

function fakeUi(name, calls) {
  const listeners = new Map();
  return {
    overlay: {
      setSpaceState: async (s, st) => void calls.push([name, "state", s, st]),
      moveCursor: async (t, x, y) => void calls.push([name, "cursor", t, x, y]),
      suspend: async (t) => (calls.push([name, "suspend", t]), async () => {}),
      forget: (t) => void calls.push([name, "forget", t]),
    },
    hideForCapture: async (t) => (calls.push([name, "hideForCapture", t]), async () => void calls.push([name, "restore", t])),
    watcher: {
      on(ev, fn) {
        listeners.set(ev, [...(listeners.get(ev) ?? []), fn]);
        return () => listeners.set(ev, (listeners.get(ev) ?? []).filter((f) => f !== fn));
      },
      watch: async (s, t) => void calls.push([name, "watch", s, t]),
      unwatch: (t) => void calls.push([name, "unwatch", t]),
    },
    emit(ev, payload) {
      for (const fn of listeners.get(ev) ?? []) fn(payload);
    },
    async dispose() {},
  };
}

test("compose: UiRouter routes overlay/watcher calls to the owning profile's UI and fans in events", async () => {
  const calls = [];
  const targets = { tA: "a", tB: "b" };
  const spaces = { 1: "a", 2: "b" };
  const r = new UiRouter((t) => targets[t], (s) => spaces[s]);
  const seen = [];
  const off = r.on("userInput", (e) => seen.push(e.targetId)); // subscribed before any UI exists
  const a = fakeUi("a", calls);
  const b = fakeUi("b", calls);
  r.add("a", a);
  r.add("b", b);
  await r.moveCursor("tB", 1, 2);
  await r.setSpaceState(1, "agent");
  await r.watch(2, "tB");
  await r.suspend("tA");
  const restore = await r.hideForCapture("tB");
  await restore();
  r.forget("tA");
  assert.deepEqual(calls.slice(0, 6), [
    ["b", "cursor", "tB", 1, 2],
    ["a", "state", 1, "agent"],
    ["b", "watch", 2, "tB"],
    ["a", "suspend", "tA"],
    ["b", "hideForCapture", "tB"],
    ["b", "restore", "tB"],
  ]);
  a.emit("userInput", { targetId: "tA" });
  b.emit("userInput", { targetId: "tB" });
  assert.deepEqual(seen, ["tA", "tB"]);
  assert.equal(r.remove("a"), a);
  a.emit("userInput", { targetId: "tA2" });
  assert.deepEqual(seen, ["tA", "tB"], "removed UI no longer feeds listeners");
  off();
  b.emit("userInput", { targetId: "tB2" });
  assert.deepEqual(seen, ["tA", "tB"], "unsubscribed");
  await r.moveCursor("unknown", 0, 0); // no owner and more than zero UIs → single UI fallback
  assert.deepEqual(calls.at(-1), ["b", "cursor", "unknown", 0, 0]);
});

test("compose: WWT_BROWSER picks the browser family (default chrome)", () => {
  assert.equal(readDaemonConfig([], {}).browser, "chrome");
  assert.equal(readDaemonConfig([], { WWT_BROWSER: "edge" }).browser, "edge");
  assert.equal(parseBrowser(" Edge "), "edge");
  assert.equal(parseBrowser("firefox"), "chrome");
});

test("config: WWT_UI_CLOUD_LOOK takes ab / b / plain; an unknown value is ab with one warning", () => {
  const warned = [];
  const w = (m) => warned.push(m);
  assert.equal(parseUiCloudLook(undefined, w), undefined);
  assert.equal(parseUiCloudLook("", w), undefined);
  assert.equal(parseUiCloudLook("plain", w), "plain");
  assert.equal(parseUiCloudLook("ab", w), "ab");
  assert.equal(parseUiCloudLook("b", w), "b");
  assert.equal(warned.length, 0);
  assert.equal(parseUiCloudLook("fluffy", w), "ab");
  assert.equal(warned.length, 1);
  assert.match(warned[0], /unknown cloudLook "fluffy": using "ab"/);
});
