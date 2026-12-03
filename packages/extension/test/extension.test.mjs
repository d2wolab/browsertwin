// Static isolation rules of the extension and service-worker behaviour with a fake `chrome`.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import crypto from "node:crypto";
import { extensionDir, EXTENSION_ID, EMIT_BINDING, TOGGLE_COMMAND } from "../dist/index.js";

const dir = extensionDir();
const manifest = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8"));
const content = fs.readFileSync(path.join(dir, "content.js"), "utf8");
const swSrc = fs.readFileSync(path.join(dir, "sw.js"), "utf8");

test("extension: id derives from the manifest key", () => {
  const der = Buffer.from(manifest.key, "base64");
  const h = crypto.createHash("sha256").update(der).digest("hex").slice(0, 32);
  const id = [...h].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join("");
  assert.equal(id, EXTENSION_ID);
});

test("extension: manifest follows the isolation rules (MV3, isolated world, no web_accessible_resources)", () => {
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.web_accessible_resources, undefined);
  assert.equal(manifest.externally_connectable, undefined);
  for (const cs of manifest.content_scripts) {
    assert.notEqual(cs.world, "MAIN");
    assert.ok(cs.js.length === 1 && ["content.js", "barclick.js"].includes(cs.js[0]), String(cs.js));
    assert.equal(cs.css, undefined);
  }
  assert.ok(manifest.commands[TOGGLE_COMMAND].suggested_key.default === "Ctrl+Shift+Y");
  assert.ok(manifest.commands[TOGGLE_COMMAND].suggested_key.mac === "Command+Shift+Y");
  assert.ok(manifest.action && !manifest.action.default_popup, "icon click must reach onClicked");
  assert.equal(manifest.side_panel, undefined, "side panel is out of scope (9.1)");
});

test("extension: content script never touches the DOM or the page world", () => {
  const banned = [
    /document\.(createElement|write|body|documentElement|head)/,
    /\.(appendChild|insertBefore|setAttribute|innerHTML|outerHTML|attachShadow|textContent\s*=)/,
    /postMessage|dispatchEvent|CustomEvent|localStorage|sessionStorage|document\.cookie/,
    /chrome\.runtime\.getURL|<script/,
    /preventDefault|stopPropagation|stopImmediatePropagation/,
  ];
  for (const re of banned) assert.ok(!re.test(content), `content.js matches ${re}`);
  assert.match(content, /passive: true/);
  assert.match(content, /capture: true/);
  // Only trusted events are forwarded.
  const listeners = content.match(/addEventListener\(/g).length;
  const trusted = content.match(/if \(!e\.isTrusted \|\| ours\(e\)\) return;/g).length;
  assert.equal(trusted, listeners);
});

test("extension: content script forwards trusted events only", () => {
  const handlers = new Map();
  const sent = [];
  const win = { addEventListener: (t, fn) => handlers.set(t, fn) };
  win.top = win;
  const ctx = { window: win, chrome: { runtime: { sendMessage: (m) => (sent.push(m), Promise.resolve()) } }, Date };
  ctx.globalThis = ctx;
  vm.runInNewContext(content, ctx);
  assert.deepEqual([...handlers.keys()].sort(), ["dragstart", "drop", "keydown", "paste", "pointerdown", "wheel"]);
  handlers.get("pointerdown")({ isTrusted: false, clientX: 1, clientY: 1 });
  handlers.get("pointerdown")({ isTrusted: true, clientX: 10, clientY: 20, screenX: 110, screenY: 220, button: 0, pointerType: "mouse" });
  handlers.get("keydown")({ isTrusted: true, key: "c", code: "KeyC", keyCode: 67, ctrlKey: true });
  handlers.get("wheel")({ isTrusted: true, clientX: 1, clientY: 1 });
  handlers.get("wheel")({ isTrusted: true, clientX: 1, clientY: 1 }); // throttled
  assert.equal(sent.length, 3);
  assert.deepEqual({ ...sent[0].rec, at: 0 }, { type: "pointerdown", at: 0, top: true, x: 10, y: 20, sx: 110, sy: 220, button: 0, pointerType: "mouse" });
  assert.equal(sent[1].rec.mods, 1);
  assert.equal(sent[2].rec.type, "wheel");
  // Second injection is a no-op.
  vm.runInNewContext(content, ctx);
});

function fakeChrome() {
  const ev = () => {
    const ls = [];
    return { addListener: (f) => ls.push(f), fire: (...a) => ls.forEach((f) => f(...a)) };
  };
  const tabs = new Map([
    [11, { id: 11, windowId: 5, index: 0, active: true, url: "https://a/", title: "A" }],
    [12, { id: 12, windowId: 5, index: 1, active: false, url: "https://b/", title: "B" }],
  ]);
  const targets = [
    { id: "T11", tabId: 11, type: "page" },
    { id: "T12", tabId: 12, type: "page" },
  ];
  const calls = [];
  let nextTab = 13;
  const chrome = {
    _tabs: tabs,
    _targets: targets,
    _calls: calls,
    runtime: { getManifest: () => ({ version: "0.1.0" }), onMessage: ev(), onInstalled: ev() },
    debugger: { getTargets: async () => targets.slice() },
    tabs: {
      onActivated: ev(), onCreated: ev(), onRemoved: ev(), onMoved: ev(), onAttached: ev(), onUpdated: ev(),
      get: async (id) => tabs.get(id),
      query: async ({ windowId, active }) => [...tabs.values()].filter((t) => (windowId === undefined || t.windowId === windowId) && (active === undefined || t.active === active)).sort((a, b) => a.index - b.index),
      create: async ({ windowId, url, active }) => {
        const t = { id: nextTab++, windowId, url, active, index: tabs.size, title: "" };
        tabs.set(t.id, t);
        setTimeout(() => targets.push({ id: `T${t.id}`, tabId: t.id }), 5);
        calls.push(["create", windowId, url, active]);
        return t;
      },
      update: async (id, p) => (calls.push(["update", id, p]), tabs.get(id)),
      move: async (id, p) => (calls.push(["move", id, p]), tabs.get(id)),
    },
    webNavigation: { onCommitted: ev(), onDOMContentLoaded: ev() },
    action: {
      onClicked: ev(),
      setBadgeText: async (p) => calls.push(["badge", p.tabId, p.text]),
      setBadgeBackgroundColor: async (p) => calls.push(["color", p.tabId, p.color]),
      setTitle: async (p) => calls.push(["title", p.tabId, p.title]),
      getUserSettings: async () => ({ isOnToolbar: true }),
    },
    commands: { onCommand: ev() },
  };
  return chrome;
}

function loadSw(extra = {}) {
  const chrome = fakeChrome();
  const ctx = { chrome, setTimeout, clearTimeout, Promise, JSON, Date, Error, Map, ...extra };
  ctx.globalThis = ctx;
  vm.runInNewContext(swSrc, ctx);
  return { chrome, g: ctx };
}

const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

test("extension sw: queues until the binding exists, then delivers in order", async () => {
  const { chrome, g } = loadSw();
  chrome.tabs.onActivated.fire({ tabId: 12, windowId: 5 });
  await tick();
  assert.equal(g.wwt.ping().queued, 1);
  const got = [];
  g[EMIT_BINDING] = (s) => got.push(JSON.parse(s));
  chrome.action.onClicked.fire({ id: 11, windowId: 5 });
  await tick();
  assert.deepEqual(got.map((m) => m.ev + ":" + (m.kind || m.action)), ["tab:activated", "toolbar:toggle"]);
  assert.equal(got[0].targetId, "T12");
  assert.equal(got[1].targetId, "T11");
  assert.equal(got[1].via, "icon");
});

test("extension sw: flush drains the queue", async () => {
  const { chrome, g } = loadSw();
  chrome.commands.onCommand.fire(TOGGLE_COMMAND, { id: 12, windowId: 5 });
  chrome.commands.onCommand.fire("other", { id: 12, windowId: 5 });
  await tick();
  const q = g.wwt.flush();
  assert.equal(q.length, 1);
  assert.equal(q[0].via, "shortcut");
  assert.equal(g.wwt.flush().length, 0);
});

test("extension sw: input from content script carries target id", async () => {
  const { chrome, g } = loadSw();
  const got = [];
  g[EMIT_BINDING] = (s) => got.push(JSON.parse(s));
  chrome.runtime.onMessage.fire({ wwt: "input", rec: { type: "pointerdown", at: 1, top: true, x: 1, y: 2 } }, { tab: { id: 11, windowId: 5 }, frameId: 0 });
  chrome.runtime.onMessage.fire({ wwt: "other" }, { tab: { id: 11, windowId: 5 } });
  await tick();
  assert.equal(got.length, 1);
  assert.equal(got[0].ev, "input");
  assert.equal(got[0].targetId, "T11");
  assert.equal(got[0].rec.type, "pointerdown");
});

test("extension sw: createTab never asks for a foreground tab; an active tab is activated with tabs.update (R4)", async () => {
  const { chrome, g } = loadSw();
  const t = await g.wwt.createTab(5, "https://a/", true);
  assert.equal(t, "T13");
  assert.deepEqual(chrome._calls[0], ["create", 5, "https://a/", false], "created in the background");
  assert.equal(JSON.stringify(chrome._calls[1]), JSON.stringify(["update", 13, { active: true }]), "then activated in its window");
  assert.ok(!chrome._calls.some((c) => c[0] === "create" && c[3] === true));
});

test("extension sw: createTab/activate/move/query/badge", async () => {
  const { chrome, g } = loadSw();
  const t = await g.wwt.createTab(5, "https://c/", false);
  assert.equal(t, "T13");
  assert.deepEqual(chrome._calls[0], ["create", 5, "https://c/", false]);
  await g.wwt.activateTab("T12");
  assert.equal(JSON.stringify(chrome._calls.at(-1)), JSON.stringify(["update", 12, { active: true }]));
  await g.wwt.moveTab("T12", 5, 0);
  assert.equal(JSON.stringify(chrome._calls.at(-1)), JSON.stringify(["move", 12, { windowId: 5, index: 0 }]));
  const q = await g.wwt.queryTabs(5);
  assert.equal(JSON.stringify(q.map((x) => x.targetId)), JSON.stringify(["T11", "T12", "T13"]));
  await g.wwt.setBadge(5, "AI", "#F76707");
  await g.wwt.paintIdle();
  assert.ok(chrome._calls.some((c) => c[0] === "badge" && c[1] === 11 && c[2] === "AI"));
  await g.wwt.setTitle(5, "working");
  await g.wwt.paintIdle();
  assert.ok(chrome._calls.some((c) => c[0] === "title" && c[2] === "working"));
  // Badge follows new tabs of the window.
  chrome._tabs.set(14, { id: 14, windowId: 5, index: 3, active: false, url: "about:blank", title: "" });
  chrome.tabs.onCreated.fire({ id: 14, windowId: 5 });
  await tick();
  await g.wwt.paintIdle();
  assert.ok(chrome._calls.some((c) => c[0] === "badge" && c[1] === 14 && c[2] === "AI"));
  await assert.rejects(() => g.wwt.activateTab("NOPE"), /no tab/);
  assert.equal(await g.wwt.isPinned(), true);
});

test("extension sw: toolbar paints are coalesced, per field and diffed per tab (Windows 19: chrome.action 0.8-1.6 s per call)", async () => {
  const { chrome, g } = loadSw();
  const icons = [];
  const queries = [];
  chrome.action.setIcon = async (p) => void icons.push(p.tabId);
  const query = chrome.tabs.query;
  chrome.tabs.query = async (q) => (queries.push(q.windowId), query(q));
  const paints = () => chrome._calls.filter((c) => ["badge", "color", "title"].includes(c[0])).length + icons.length;
  // A burst of state changes for one window: one tabs.query, one call per field per tab.
  g.wwt.setIconState(5, "agent");
  g.wwt.setBadge(5, "AI", "#F76707");
  g.wwt.setTitle(5, "working");
  g.wwt.setTitle(5, "working 2");
  await g.wwt.paintIdle();
  assert.deepEqual(queries, [5]);
  assert.equal(icons.length, 2);
  assert.equal(chrome._calls.filter((c) => c[0] === "title").length, 2, "only the last title is sent");
  assert.ok(chrome._calls.filter((c) => c[0] === "title").every((c) => c[2] === "working 2"));
  // A title change sends only setTitle (no icon reload, no badge).
  const before = paints();
  g.wwt.setTitle(5, "idle");
  await g.wwt.paintIdle();
  assert.equal(paints() - before, 2);
  assert.equal(icons.length, 2);
  // The same values again send nothing.
  const same = paints();
  g.wwt.setIconState(5, "agent");
  g.wwt.setBadge(5, "AI", "#F76707");
  g.wwt.setTitle(5, "idle");
  await g.wwt.paintIdle();
  assert.equal(paints(), same);
  // A navigation clears that tab's action values in Chrome: only that tab is painted again, every field.
  chrome.tabs.onUpdated.fire(12, { status: "loading" }, { id: 12, windowId: 5 });
  await g.wwt.paintIdle();
  assert.equal(paints() - same, 4);
  assert.deepEqual(icons.slice(2), [12]);
});

/** OffscreenCanvas / fetch stand-ins: enough for the worker to draw the agent-at-work dot icon. */
function canvasFakes(draws) {
  class OffscreenCanvas {
    constructor(w, h) {
      this.w = w;
      this.h = h;
    }
    getContext() {
      const c = this;
      return {
        drawImage: () => draws.push(["image", c.w]),
        beginPath() {},
        arc: (x, y, r) => draws.push(["arc", c.w, Math.round(x), Math.round(y), Math.round(r)]),
        fill() {},
        getImageData: (x, y, w, h) => ({ width: w, height: h, dot: true }),
      };
    }
  }
  return { OffscreenCanvas, createImageBitmap: async () => ({}), fetch: async () => ({ blob: async () => ({}) }) };
}

test("extension sw: agent-at-work dot blinks on the active tab only, slowly, through the paint queue; none for the person or idle", async () => {
  const draws = [];
  const { chrome, g } = loadSw(canvasFakes(draws));
  chrome.runtime.getURL = (p) => `chrome-extension://x/${p}`;
  const icons = [];
  chrome.action.setIcon = async (p) => void icons.push([p.tabId, p.imageData ? "dot" : p.path[16]]);
  await g.wwt.setIconState(5, "agent");
  await g.wwt.paintIdle();
  assert.deepEqual(JSON.parse(JSON.stringify(icons)), [[11, "icons/agent-16.png"], [12, "icons/agent-16.png"]], "body is the agent icon");
  icons.length = 0;
  await g.wwt.blinkNow();
  assert.deepEqual(JSON.parse(JSON.stringify(icons)), [[11, "dot"]], "dot on the active tab only, one call");
  assert.ok(draws.some((d) => d[0] === "arc" && d[1] === 16 && d[2] > 8 && d[3] > 8), "dot drawn at the bottom-right");
  await g.wwt.blinkNow();
  assert.deepEqual(JSON.parse(JSON.stringify(icons)), [[11, "dot"], [11, "icons/agent-16.png"]], "dot off again");
  // Switching tabs repaints the tab now in front only if its phase is stale.
  icons.length = 0;
  await g.wwt.blinkNow(); // phase on, tab 11
  chrome.tabs.onActivated.fire({ tabId: 12, windowId: 5 });
  await g.wwt.paintIdle();
  assert.deepEqual(JSON.parse(JSON.stringify(icons)), [[11, "dot"], [12, "dot"]]);
  // A tick waits while a tab call runs (no extra work for the daemon's tab path).
  let release;
  const gate = new Promise((r) => (release = r));
  const create = chrome.tabs.create;
  chrome.tabs.create = async (p) => (await gate, create(p));
  const pending = g.wwt.createTab(5, "https://slow/", false);
  icons.length = 0;
  const before = (await g.wwt.paintIdle()).blinks;
  await g.wwt.blinkNow();
  assert.equal((await g.wwt.paintIdle()).blinks, before, "tick skipped while createTab runs");
  assert.deepEqual(icons, []);
  release();
  await pending;
  // The person takes over: the user icon, no dot, and ticks change nothing.
  await g.wwt.setIconState(5, "user");
  await g.wwt.paintIdle();
  icons.length = 0;
  await g.wwt.blinkNow();
  await g.wwt.blinkNow();
  assert.deepEqual(icons, [], "no blink outside the agent state");
});

test("extension sw: groupTabs sends only what changed (tab group title/colour, membership)", async () => {
  const { chrome, g } = loadSw();
  const groups = new Map();
  const calls = [];
  chrome.tabs.group = async ({ tabIds, groupId }) => {
    const id = groupId ?? 900;
    calls.push(["group", [...tabIds], groupId]);
    for (const t of tabIds) chrome._tabs.get(t).groupId = id;
    if (!groups.has(id)) groups.set(id, { id, title: "", color: "grey", collapsed: false });
    return id;
  };
  chrome.tabGroups = {
    get: async (id) => {
      if (!groups.has(id)) throw new Error("no group");
      return { ...groups.get(id) };
    },
    update: async (id, p) => (calls.push(["update", id, p.title, p.color]), Object.assign(groups.get(id), p)),
  };
  for (const t of chrome._tabs.values()) t.groupId = -1;
  assert.equal(await g.wwt.groupTabs(5, ["T11", "T12"], "AI 작업 · 검색 중", "grey"), 900);
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [["group", [11, 12], null], ["update", 900, "AI 작업 · 검색 중", "grey"]]);
  calls.length = 0;
  assert.equal(await g.wwt.groupTabs(5, ["T11", "T12"], "AI 작업 · 검색 중", "grey", 900), 900);
  assert.deepEqual(calls, [], "same tabs, same title: no call");
  assert.equal(await g.wwt.groupTabs(5, ["T11", "T12"], "내가 조작 중 · 검색", "grey", 900), 900);
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [["update", 900, "내가 조작 중 · 검색", "grey"]], "title only");
});

test("extension sw: toolbar paints wait while a tab call is in flight (createTab first)", async () => {
  const { chrome, g } = loadSw();
  let release;
  const gate = new Promise((r) => (release = r));
  const create = chrome.tabs.create;
  chrome.tabs.create = async (p) => (await gate, create(p));
  const pending = g.wwt.createTab(5, "https://slow/", false);
  g.wwt.setTitle(5, "working");
  await tick(150);
  assert.equal(chrome._calls.filter((c) => c[0] === "title").length, 0, "no paint while createTab runs");
  release();
  assert.equal(await pending, "T13");
  const stats = await g.wwt.paintIdle();
  assert.ok(chrome._calls.filter((c) => c[0] === "title" && c[2] === "working").length >= 2);
  assert.ok(stats.deferredMs >= 100, `deferred ${stats.deferredMs} ms`);
});

test("extension sw: removed tab emits with cached target id", async () => {
  const { chrome, g } = loadSw();
  const got = [];
  g[EMIT_BINDING] = (s) => got.push(JSON.parse(s));
  await g.wwt.queryTabs(5); // fill the cache
  chrome.tabs.onRemoved.fire(12, { windowId: 5, isWindowClosing: false });
  await tick();
  assert.deepEqual(got.map((m) => [m.kind, m.targetId]), [["removed", "T12"]]);
});

test("extension sw: committed main-frame navigation reports transition", async () => {
  const { chrome, g } = loadSw();
  const got = [];
  g[EMIT_BINDING] = (s) => got.push(JSON.parse(s));
  chrome.webNavigation.onCommitted.fire({ tabId: 11, frameId: 0, transitionType: "typed", transitionQualifiers: ["from_address_bar"], url: "https://x/" });
  chrome.webNavigation.onCommitted.fire({ tabId: 11, frameId: 3, transitionType: "auto_subframe", transitionQualifiers: [] });
  await tick();
  assert.equal(got.length, 1);
  assert.equal(got[0].transitionType, "typed");
});

test("extension sw: injectExisting reaches pre-existing web tabs only; simulateToolbar emits like the icon", async () => {
  const { chrome, g } = loadSw();
  chrome._tabs.set(20, { id: 20, windowId: 5, index: 2, active: false, url: "chrome://settings/", title: "S" });
  const injected = [];
  chrome.scripting = { executeScript: async (o) => injected.push(JSON.stringify(o)) };
  assert.equal(await g.wwt.injectExisting(), 2);
  assert.ok(injected.every((s) => s.includes('"files":["content.js"]') && s.includes('"allFrames":true')));
  const got = [];
  g[EMIT_BINDING] = (s) => got.push(JSON.parse(s));
  await g.wwt.simulateToolbar(5);
  assert.equal(got.at(-1).ev, "toolbar");
  assert.equal(got.at(-1).targetId, "T11");
});

test("extension sw: notify / click / showWindow", async () => {
  const { chrome, g } = loadSw();
  const made = [];
  const clicked = [];
  chrome.notifications = {
    create: async (id, o) => void made.push([id, o.type, o.iconUrl, o.title, o.message]),
    clear: async (id) => true,
    getAll: async () => ({}),
    onClicked: { addListener: (f) => clicked.push(f) },
  };
  // listeners are registered at load: reload with notifications present
  const ctx = { chrome, setTimeout, Promise, JSON, Date, Error, Map, Number, String, Object };
  ctx.globalThis = ctx;
  vm.runInNewContext(swSrc, ctx);
  await ctx.wwt.notify(3, "t", "m");
  assert.equal(JSON.stringify(made[0]), JSON.stringify(["wwt-space-3", "basic", "icons/icon-128.png", "t", "m"]));
  const got = [];
  ctx[EMIT_BINDING] = (s) => got.push(JSON.parse(s));
  clicked[0]("wwt-space-3");
  clicked[0]("other");
  assert.equal(got.length, 1);
  assert.equal(got[0].ev, "notification");
  assert.equal(got[0].spaceId, 3);
  const upd = [];
  chrome.windows = { get: async () => ({ state: "minimized" }), update: async (id, p) => void upd.push([id, p]) };
  await ctx.wwt.showWindow(5, "T12");
  assert.equal(JSON.stringify(upd[0]), JSON.stringify([5, { focused: true, state: "normal" }]));
  assert.equal(JSON.stringify(chrome._calls.at(-1)), JSON.stringify(["update", 12, { active: true }]));
  assert.ok(fs.existsSync(path.join(dir, "icons", "icon-128.png")));
  void g;
});

test("extension sw: rich layer is injected on demand (not a manifest script), re-sent, and reports bar actions", async () => {
  assert.ok(!manifest.content_scripts.some((c) => c.js.includes("layer.js")), "quiet mode puts nothing extra in pages");
  const { chrome, g } = loadSw();
  const sent = [];
  const injected = [];
  let hasLayer = false;
  chrome.tabs.sendMessage = async (tabId, msg, opts) => {
    if (!hasLayer) throw new Error("Could not establish connection. Receiving end does not exist.");
    sent.push(JSON.stringify([tabId, msg, opts]));
    return true;
  };
  chrome.scripting = { executeScript: async (o) => (injected.push(JSON.stringify(o)), (hasLayer = true), []) };
  assert.equal(await g.wwt.layer("T11", { mode: "agent", title: "t", label: "l" }), true);
  assert.equal(injected.length, 1);
  assert.ok(injected[0].includes('"files":["palette.js","icon-svg.js","bar-css.js","i18n.js","mesh-pace.js","confirm-ring.js","layer.js"]'), injected[0]);
  assert.match(injected[0], /"frameIds":\[0\]/);
  await g.wwt.layer("T11", { armedUntil: 5 });
  assert.match(sent.at(-1), /"mode":"agent".*"armedUntil":5/, "states merge");
  assert.equal(await g.wwt.layerSuspend("T11", true), true);
  // after a main-frame navigation the state is pushed again, and the daemon hears whether it shows (36-blue-frame)
  const got = [];
  g[EMIT_BINDING] = (s) => got.push(JSON.parse(s));
  hasLayer = false;
  chrome.webNavigation.onDOMContentLoaded.fire({ tabId: 11, frameId: 0 });
  await tick();
  assert.equal(injected.length, 2);
  assert.deepEqual(got.map((m) => [m.ev, m.targetId, m.ok]), [["layerShown", "T11", true]]);
  // a page the layer cannot reach (chrome://, PDF viewer): reported as not shown
  chrome.scripting.executeScript = async () => {
    throw new Error("Cannot access a chrome:// URL");
  };
  hasLayer = false;
  chrome.webNavigation.onDOMContentLoaded.fire({ tabId: 11, frameId: 0 });
  await tick();
  assert.deepEqual(got.at(-1), { ...got.at(-1), ev: "layerShown", targetId: "T11", ok: false });
  chrome.scripting.executeScript = async (o) => (injected.push(JSON.stringify(o)), (hasLayer = true), []);
  got.length = 0;
  // bar buttons and hovers from the page go to the daemon
  chrome.runtime.onMessage.fire({ wwt: "layer", action: "stop" }, { tab: { id: 11, windowId: 5 }, frameId: 0 });
  chrome.runtime.onMessage.fire({ wwt: "layer", hover: { x: 3, y: 4, at: 9 } }, { tab: { id: 11, windowId: 5 }, frameId: 0 });
  chrome.runtime.onMessage.fire({ wwt: "layer", action: "stop" }, { tab: { id: 11, windowId: 5 }, frameId: 2 }); // subframe: ignored
  await tick();
  assert.deepEqual(got.map((m) => m.ev + ":" + (m.action ?? m.x)), ["layerAction:stop", "layerHover:3"]);
  // hidden removes the state: no more re-sends
  hasLayer = true;
  await g.wwt.layer("T11", { mode: "hidden" });
  const n = injected.length;
  hasLayer = false;
  chrome.webNavigation.onDOMContentLoaded.fire({ tabId: 11, frameId: 0 });
  await tick();
  assert.equal(injected.length, n);
});

test("extension sw: toolbar panel — status of the active window, explicit actions, only from our own page", async () => {
  assert.equal(manifest.action.default_popup, undefined, "icon click toggles by default");
  const { chrome, g } = loadSw();
  chrome.tabs.query = async (q) => (q.active ? [chrome._tabs.get(11)] : [...chrome._tabs.values()]);
  const popups = [];
  chrome.action.setPopup = async (p) => void popups.push(p.popup);
  await g.wwt.setPanel(true);
  await g.wwt.setPanel(false);
  assert.deepEqual(popups, ["popup.html", ""]);
  g.wwt.setStatus(5, { mode: "agent", title: "작업", label: "탐색 중", lang: "ko" });
  const ask = (msg, sender = {}) => new Promise((r) => chrome.runtime.onMessage.fire(msg, sender, r));
  assert.equal((await ask({ wwt: "panel", q: "status" })).title, "작업");
  const got = [];
  g[EMIT_BINDING] = (s) => got.push(JSON.parse(s));
  await ask({ wwt: "panel", action: "takeOver" });
  await ask({ wwt: "panel", action: "stop" });
  await tick();
  assert.deepEqual(got.map((m) => `${m.ev}:${m.action}:${m.via ?? ""}`), ["toolbar:takeOver:panel", "layerAction:stop:"]);
  // a web page cannot drive the panel channel
  chrome.runtime.onMessage.fire({ wwt: "panel", action: "takeOver" }, { tab: { id: 11, windowId: 5 } }, () => {});
  await tick();
  assert.equal(got.length, 2);
  g.wwt.setStatus(5, null);
  assert.equal(await ask({ wwt: "panel", q: "status" }), null);
});

test("extension: icon set exists for every state and size; setIconState swaps the toolbar icon per tab", async () => {
  for (const st of ["agent", "user", "idle", "attention"]) {
    for (const n of [16, 32, 48, 128]) assert.ok(fs.existsSync(path.join(dir, "icons", `${st}-${n}.png`)), `${st}-${n}`);
    assert.ok(fs.existsSync(path.join(dir, "icons", "svg", `${st}.svg`)));
  }
  const inline = fs.readFileSync(path.join(dir, "icon-svg.js"), "utf8");
  assert.match(inline, /__wwtIconSvg/);
  assert.ok(!/https?:\/\//.test(inline.replaceAll("http://www.w3.org/2000/svg", "")), "no external resources");
  const { chrome, g } = loadSw();
  const set = [];
  chrome.action.setIcon = async (p) => void set.push([p.tabId, p.path[16]]);
  await g.wwt.setIconState(5, "user");
  await g.wwt.paintIdle();
  assert.deepEqual(JSON.parse(JSON.stringify(set)), [[11, "icons/user-16.png"], [12, "icons/user-16.png"]]);
  await assert.rejects(() => g.wwt.setIconState(5, "nope"), /unknown icon state/);
});

test("extension: globe-mark icons — state by tile colour and mark shape, readable on light and dark toolbars", async () => {
  const { BLUE: B, TOOLBAR, contrast, hex } = await import("../scripts/palette.mjs");
  const ink = [17, 17, 17];
  // each state tile: the white mark reads on it, and the icon reads on both toolbars (tile or mark ≥ 3:1)
  for (const face of [B.front, B.coral, B.idleFront, ink]) {
    assert.ok(contrast(B.white, face) >= 3, `white mark on ${face}`);
    for (const tb of [TOOLBAR.light, TOOLBAR.dark]) assert.ok(Math.max(contrast(face, tb), contrast(B.white, tb)) >= 3, `${face} on toolbar ${tb}`);
  }
  for (const c of [B.deep, B.glow, B.glow2, B.light, B.front, B.status, B.focus, B.cursorTip]) assert.ok(c[2] > c[1] && c[1] > c[0], `one blue hue: ${c}`);
  // our colours: brand blue #2F67CC for the agent at work, neutral greys (no hue) for the page effects
  assert.equal(hex(B.front), "#2f67cc");
  const { MONO, BAR_WARM } = await import("../scripts/palette.mjs");
  for (const k of ["g1", "g2", "g3", "g4", "cloudDark", "cloudLight", "cursorBody"]) assert.ok(new Set(MONO[k]).size === 1, `neutral grey: ${k}`);
  // status text, the warm words, title on the translucent ink bar, over a white and a black page (text ≥ 4.5:1)
  const { BAR } = await import("../scripts/palette.mjs");
  const bar = (bg) => BAR.rgb.map((v, i) => v * BAR.alpha + bg[i] * (1 - BAR.alpha));
  for (const [name, c] of [["status", B.status], ["ask", BAR_WARM.ask], ["attention", BAR_WARM.attention]]) {
    assert.ok(contrast(c, bar([255, 255, 255])) >= 4.5 && contrast(c, bar([0, 0, 0])) >= 4.5, `${name} text readable on the bar`);
  }
  assert.ok(contrast(B.focus, bar([255, 255, 255])) >= 3 && contrast(B.focus, bar([0, 0, 0])) >= 3, "focus ring visible on the bar");
  assert.ok(contrast([246, 248, 247], bar([255, 255, 255])) >= 4.5, "title text on the bar over a white page");
  // tile colour and mark shape per state (shape too, not colour alone)
  const want = { agent: [hex(B.front), "filled"], user: ["#111111", "line"], idle: [hex(B.idleFront), "line"], attention: [hex(B.coral), "alert"] };
  for (const [st, [ground, shape]] of Object.entries(want)) {
    const s = fs.readFileSync(path.join(dir, "icons", "svg", `${st}.svg`), "utf8").toLowerCase();
    assert.ok(s.includes(`rx="108" fill="${ground}"`), `${st}: ${ground} tile`);
    assert.ok(s.includes('stroke-width="24"'), `${st}: workworktwin ring line 24`);
    if (shape === "filled") assert.match(s, /<ellipse /, `${st}: globe meridian`);
    if (shape === "line") assert.match(s, /fill="none" stroke="#ffffff" stroke-width="24"\/>/, `${st}: hollow front`);
    if (shape === "alert") assert.match(s, /stroke-linecap="round"/, `${st}: exclamation`);
  }
  // the bar's inline copies use ids starting "wwt-" so the chip copy can rename them
  const inline = fs.readFileSync(path.join(dir, "icon-svg.js"), "utf8");
  for (const id of inline.matchAll(/id=\\"([^\\"]+)\\"/g)) assert.match(id[1], /wwt-/, id[1]);
});

test("icon renderer: SVG path flattening fills Tabler glyphs with the nonzero rule (holes stay empty)", async () => {
  const { tablerGlyph, raster } = await import("../scripts/icon-render.mjs");
  const at = (r, n, x, y) => r[(y * n + x) * 4 + 3];
  const n = 48;
  const alert = raster([tablerGlyph("attention", 64, 64, 128, [0, 0, 0])], n);
  assert.ok(at(alert, n, 12, 24) > 200, "circle body filled");
  assert.ok(at(alert, n, 24, 18) < 60, "exclamation bar is a hole");
  assert.ok(at(alert, n, 1, 1) === 0, "no bounding box fill");
  const pause = raster([tablerGlyph("idle", 64, 64, 128, [0, 0, 0])], n);
  assert.ok(at(pause, n, 24, 24) === 0 && at(pause, n, 15, 24) > 200, "two bars with a gap");
});

test("extension layer: monotone palette from one source, transform-only motion, reduced motion stops it, dot grid only when the daemon says so", async () => {
  const { EFFECT } = await import("../scripts/palette.mjs");
  const pal = fs.readFileSync(path.join(dir, "palette.js"), "utf8");
  const ctx = {};
  vm.runInNewContext(pal.replace("globalThis", "this"), ctx);
  assert.deepEqual(JSON.parse(JSON.stringify(ctx.__wwtPalette)), JSON.parse(JSON.stringify(EFFECT)), "ext/palette.js is stale: run scripts/make-palette.mjs");
  // the bar's look is shared with the floating bar window (bar-ui/bar.css, injected as bar-css.js)
  const layer = fs.readFileSync(path.join(dir, "layer.js"), "utf8") + fs.readFileSync(path.join(dir, "..", "bar-ui", "bar.css"), "utf8");
  for (const old of ["#2dd4bf", "#38bdf8", "#6366f1", "#ff2eaa", "#00e0ff"]) assert.ok(!layer.toLowerCase().includes(old), `old colour ${old}`);
  // monotone: every glow shade is a neutral grey (channels within 16 of each other), darker at the edge
  for (const h of [...EFFECT.glow, EFFECT.dots.haze, ...EFFECT.user]) { const c = [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16)); assert.ok(Math.max(...c) - Math.min(...c) <= 16, h); }
  // the agent at work is marked in our blue on the bar (status, spinner, focus) and at the cursor tip (user decision: palette A)
  for (const h of [EFFECT.status, EFFECT.focus, EFFECT.cursor.glow]) { const [r, g, b] = [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16)); assert.ok(b > g && g > r && b - r >= 80, `blue: ${h}`); }
  const lum = (h) => parseInt(h.slice(1, 3), 16);
  assert.ok(EFFECT.glow.every((h, i) => i === 0 || lum(h) > lum(EFFECT.glow[i - 1])), "edge → inward gets lighter");
  // dots are white, small, 12 px apart, with a thin soft edge
  assert.equal(EFFECT.dots.color, "#ffffff");
  assert.match(layer, /const DOT_GAP = 8;\n  const DOT_R = 0\.35;/, "the dot radius stays at the small value");
  assert.match(layer, /const DOT_REST_A = 0\.12;/, "fainter, picked from 0.22 / 0.16 / 0.12 / 0.08");
  // the work-time white (crest, pointer patch and pulse, tail) follows DOT_REST_A at the same ratio: one value to change
  assert.match(layer, /const DOT_LIT_K = DOT_REST_A \/ 0\.22;/);
  assert.match(layer, /const PATCH_A = 0\.7 \* DOT_LIT_K;/);
  assert.match(layer, /dotCrest: 0\.4 \* DOT_LIT_K,/);
  assert.match(layer, /const A = \(RIP_A\[state\.edgeLevel\] \|\| RIP_A\[2\]\) \* \(press \? 1 : 0\.6\) \* DOT_LIT_K;/, "the ripple too");
  assert.equal((layer.match(/rgba\(DOT\.color, DOT\.lit \* DOT_LIT_K\)/g) || []).length, 3, "pulse centre and tail core and rim");
  assert.doesNotMatch(layer, /rgba\(DOT\.color, DOT\.lit\)/);
  assert.match(layer, /const DOTS_REST = dot\(rgba\(C2, DOT_REST_A\), DOT_R\);/, "neutral grey, one constant");
  // canvas dots (cloth and ripple): about the CSS diameter in device px, rounded up, so 1 px at scale 1 (not 2 CSS px)
  assert.equal((layer.match(/const size = Math\.max\(1, Math\.ceil\(DOT_R \* 2 \* dpr\)\);/g) || []).length, 2);
  assert.doesNotMatch(layer, /Math\.max\(2, Math\.round\(DOT_R/);
  assert.match(layer, /transparent \$\{\(r \+ 0\.45\)\.toFixed\(2\)\}px/);
  assert.match(layer, /const PULSE = 96;/);
  assert.match(layer, /const SWELL = 1400;\n  const SWELL_S = 14;/);
  assert.match(layer, /repeating-linear-gradient\(90deg/, "the light band runs left to right");
  assert.ok(!/BAND1|BAND2|waveBand/.test(layer), "no trial wave bands");
  assert.match(layer, /\.on \.thin \{ display: none; \}/, "no outer line while the agent works");
  // the grid fades out and stops covering the page when the person takes control
  assert.match(layer, /\.on \.grid\.show \{ opacity: 1; visibility: visible;/);
  // every keyframe animates only transform or opacity (no layout per frame)
  const frames = layer.split("\n").filter((l) => l.startsWith("@keyframes ")).map((l) => l.replace(/\$\{[^}]*\}/g, "0"));
  assert.equal(frames.length, 11, String(frames.length)); // flow (per wave), dens, cloud0, cloud1, drift, breathe, ebreathe (dot edge, 307), float, swell, pulse, spin
  for (const k of frames) for (const prop of k.matchAll(/\{\s*([a-z-]+)\s*:/g)) assert.ok(["transform", "translate", "opacity"].includes(prop[1]), `${k} animates ${prop[1]}`);
  assert.match(layer, /prefers-reduced-motion: reduce\)[^@]*\.wave, \.on \.edge, \.fx-dots\.on \.efx, \.edots, \.cloud i, \.dens, \.grid \.swell, \.cur\.float, \.pill\.float, \.pulse b, \.pulse i, \.lead \.ringdots, \.chip \.ring \{ animation: none !important; \}/);
  assert.match(layer, /grid: false, activity: "" \}/, "grid default off");
  assert.match(layer, /toggle\("show", state\.grid === true\)/, "full dot grid only when explicitly true");
  assert.match(layer, /toggle\("dots", state\.grid === true\)/, "grid is on/off only");
  assert.ok(/\.user \.edge \{ height: \$\{THIN\}px; \}/.test(layer) && Number(/const THICK = (\d+)/.exec(layer)[1]) > Number(/const THIN = (\d+)/.exec(layer)[1]), "thick for agent, thin for user");
});

test("extension layer: control bar drags by pointer capture on its own grip, folds to an icon-sized chip, keeps nothing in page storage", () => {
  // the bar's look is shared with the floating bar window (bar-ui/bar.css, injected as bar-css.js)
  const layer = fs.readFileSync(path.join(dir, "layer.js"), "utf8") + fs.readFileSync(path.join(dir, "..", "bar-ui", "bar.css"), "utf8");
  // window listeners only for the agent's pointer (trusted move, press, release; isolated world, passive)
  // mousemove (the person's pointer over the bar) + the input shield's guard loop (presses, clicks, keys)
  // + the agent's wheel ticks, which hold the cloth mesh (ext/mesh-pace.js)
  // + a passive resize, which redraws the dot edge (it is drawn once per window size)
  assert.equal((layer.match(/window\.addEventListener\(/g) || []).length, 4);
  assert.match(layer, /window\.addEventListener\("resize", \(\) => \{[^}]*edgeKind\(\) === "dots"[^}]*\}, \{ passive: true \}\)/, "resize only redraws the dot edge (passive)");
  assert.match(layer, /window\.addEventListener\("wheel", \(e\) => e\.isTrusted && state\.mode === "agent" && paceInput\(\), \{ capture: true, passive: true \}\)/, "the wheel listener only watches (passive)");
  // the agent's cursor never follows page mouse events (the person's mouse makes the same ones): it moves on the daemon's reports
  assert.ok(!/px = e\.clientX/.test(layer) && /function applyAim\(aim\)/.test(layer), "cursor position comes from state.aim only");
  assert.ok(!/["']mouse(over|out|enter|leave)["']/.test(layer));
  assert.ok(!/document\.addEventListener\("(pointer|mouse|click)/.test(layer), "no document pointer listeners");
  assert.match(layer, /handle\.setPointerCapture\(e\.pointerId\)/);
  assert.match(layer, /node\.addEventListener\(type, \(e\) => e\.stopPropagation\(\)\)/, "bar/chip events do not bubble to the page");
  assert.ok(!/localStorage|sessionStorage|document\.cookie|indexedDB/.test(layer), "no page storage");
  assert.match(layer, /\.chip \{ width: 36px; height: 36px;/, "folded chip is about one icon");
  assert.match(layer, /next\.attention === true && !state\.attention && local\.collapsed/, "unfolds once when the agent asks for attention");
  // the person's position / fold are kept by the service worker for the tab
  assert.match(swSrc, /st\.local = \{ pos: msg\.local\.pos \?\? null, collapsed: !!msg\.local\.collapsed \}/);
  // the pointer pulse reuses the layer's own pointer position (no extra input source)
  assert.match(layer, /function placePointer\(\) \{\n    placeCursor\(\);\n    placePill\(\);\n    placePulse\(\);/, "cursor, label and pulse move together");
});

test("extension layer: agent cursor, label, comet tail and ■ stop", () => {
  // the bar's look is shared with the floating bar window (bar-ui/bar.css, injected as bar-css.js)
  const layer = fs.readFileSync(path.join(dir, "layer.js"), "utf8") + fs.readFileSync(path.join(dir, "..", "bar-ui", "bar.css"), "utf8");
  // cursor D: rounded dark arrow, white 2 px rim (larger and clearer), soft circle at the tip; drawn only when the daemon says so (rich)
  assert.match(layer, /const drawCursor = \(\) => state\.cursor === true && state\.mode === "agent"/);
  assert.match(layer, /stroke-width="2" stroke-linejoin="round"/);
  assert.match(layer, /const CUR_SCALE = 1\.22;/, "about a fifth larger");
  assert.match(layer, /const REST = 0\.92;/, "clear at rest (was 0.35)");
  assert.match(layer, /r="8" fill="\$\{CUR\.glow\}" fill-opacity="\.25"/);
  // the click point is the arrow tip: the box is shifted by the tip offset
  assert.match(layer, /translate3d\(\$\{\(s\.x - TIP_PX\.x\)\.toFixed\(1\)\}px,\$\{\(s\.y - TIP_PX\.y\)\.toFixed\(1\)\}px,0\)/);
  // comet tail: a fixed set of reused dots inside the shadow root, snapped to the grid, off with reduced motion or no grid
  assert.match(layer, /const TAIL = 10;\n  const TAIL_MS = 500;/);
  assert.match(layer, /<div class="tail">\$\{"<i><\/i>"\.repeat\(TAIL\)\}<\/div>/);
  assert.match(layer, /if \(!el\.tail \|\| reduced \|\| state\.grid !== true \|\| state\.mode !== "agent"\)/);
  assert.match(layer, /\.tail \{ display: none !important; \}/);
  // bar: Stop is an icon that asks once; Take over / Resume stay words
  assert.match(layer, /stopAsk: "Stop this task\?"/);
  assert.match(layer, /on\(el\.stop, \(\) => \{\n      asking = true;/);
  assert.match(layer, /on\(el\.yes, [\s\S]{0,120}send\(\{ action: "stop" \}\)/);
  assert.match(layer, /color: #f2938a/);
});

test("extension layer: the agent stays visible without the mouse (reading / navigating words, cursor lingers then dims)", () => {
  const layer = fs.readFileSync(path.join(extensionDir(), "layer.js"), "utf8");
  // Words: from the language tables (bar.nav, bar.read), English built in.
  assert.match(layer, /nav: "Navigating", read: "Reading page"/);
  assert.match(layer, /state\.activity === "nav" \|\| state\.activity === "read" \? t\[state\.activity\]/, "bar status and pill say what the agent does");
  // Cursor: never vanishes while the agent is in control; full for LINGER_MS after a move, then dims to REST.
  assert.match(layer, /const drawCursor = \(\) => state\.cursor === true && state\.mode === "agent";/);
  assert.match(layer, /const LINGER_MS = 3000;/);
  assert.match(layer, /\.cur\.rest \{ opacity: \$\{REST\}; transition: opacity 1\.2s ease; \}/);
  assert.match(layer, /\.cur svg, \.cur, \.cur\.rest \{ transition: none; \}/, "reduced motion: no fade");
  // A new page: the daemon's last pointer of the tab, else near the middle; drawn dim (not a live move).
  assert.match(layer, /const p = state\.pointer;/);
  assert.match(layer, /vh \* 0\.42/);
  // No new element: the same .cur and .pill inside the closed shadow root.
  assert.equal((layer.match(/class="cur"/g) || []).length, 1);
  assert.equal((layer.match(/class="pill"/g) || []).length, 1);
});

test("extension layer: the control bar host is put back when the page removes or covers it", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../ext/layer.js", import.meta.url), "utf8");
  const fn = src.slice(src.indexOf("function guardHost()"), src.indexOf("function detach()"));
  assert.match(fn, /new MutationObserver/);
  assert.match(fn, /guard\.observe\(document, \{ childList: true \}\)/, "a replaced <html> is followed");
  assert.match(fn, /r\.lastElementChild === host/, "stays the last child (on top of same-z-index page layers)");
  assert.match(fn, /moves >= GUARD_MOVES/, "a page that keeps fighting cannot make it loop");
  assert.match(fn, /state\.mode === "hidden"/, "never re-attached while it should be hidden");
  assert.match(src, /function attach\(\) \{[\s\S]*?guardHost\(\);/);
});

test("extension sw: site-rule confirm window — opens over the Space window, answers only from our confirm page, a daemon time-out closes it", async () => {
  const { chrome, g } = loadSw();
  const ev = () => {
    const ls = [];
    return { addListener: (f) => ls.push(f), fire: (...a) => ls.forEach((f) => f(...a)) };
  };
  chrome.runtime.id = EXTENSION_ID;
  chrome.runtime.getURL = (p) => `chrome-extension://${EXTENSION_ID}/${p}`;
  const created = [];
  const removed = [];
  chrome.windows = { get: async () => ({ left: 100, top: 50, width: 1240 }), create: async (o) => (created.push(o), { id: 900 + created.length }), remove: async (id) => void removed.push(id), onRemoved: ev() };
  const got = [];
  g[EMIT_BINDING] = (s) => got.push(JSON.parse(s));
  await g.wwt.confirmAction({ id: "c1", windowId: 5, site: "shop.test", action: "click", target: 'button "Pay"', reason: "x", timeoutMs: 60000 });
  assert.equal(created[0].type, "popup");
  assert.equal(created[0].focused, true);
  assert.equal(created[0].left, 100 + (1240 - 440) / 2);
  assert.ok(created[0].url.startsWith(`chrome-extension://${EXTENSION_ID}/confirm.html#`));
  // a content script (web page) or another extension cannot answer
  chrome.runtime.onMessage.fire({ wwt: "confirm", id: "c1", answer: "approve" }, { id: EXTENSION_ID, url: "https://shop.test/", tab: { id: 11 } }, () => {});
  chrome.runtime.onMessage.fire({ wwt: "confirm", id: "c1", answer: "approve" }, { id: "other", url: `chrome-extension://${EXTENSION_ID}/confirm.html#x` }, () => {});
  await tick();
  assert.equal(got.filter((m) => m.ev === "confirm").length, 0);
  chrome.runtime.onMessage.fire({ wwt: "confirm", id: "c1", answer: "approve" }, { id: EXTENSION_ID, url: `chrome-extension://${EXTENSION_ID}/confirm.html#x`, tab: { id: 77 } }, () => {});
  await tick();
  assert.deepEqual(got.filter((m) => m.ev === "confirm").map((m) => [m.id, m.answer]), [["c1", "approve"]]);
  assert.deepEqual(removed, [901]);
  // timeout from the daemon: closed without an answer
  await g.wwt.confirmAction({ id: "c2", site: "s", action: "a", target: "t", reason: "r" });
  await g.wwt.closeConfirm("c2");
  assert.deepEqual(removed, [901, 902]);
  const html = fs.readFileSync(path.join(dir, "confirm.html"), "utf8");
  const js = fs.readFileSync(path.join(dir, "confirm.js"), "utf8");
  assert.ok(!/autofocus/.test(html), "no default button");
  assert.match(js, /e\.isTrusted && ready && answer\("approve"\)/, "Approve needs a real click after a short delay");
  assert.match(js, /if \(e\.key === "Enter"\) e\.preventDefault\(\)/, "Enter does not answer");
});

test("extension layer: grid dots sit on device-pixel centres (a 0.35 px dot on a pixel corner vanished at scale 1)", () => {
  const layer = fs.readFileSync(path.join(dir, "layer.js"), "utf8");
  assert.match(layer, /radial-gradient\(circle at \$\{DOT_AT\}px \$\{DOT_AT\}px,/, "every dot gradient uses the pixel-centred position");
  assert.ok(!/radial-gradient\(circle, \$\{c\} 0/.test(layer), "no dot centred on the tile's middle (a pixel corner at scale 1)");
  const m = /const dotCentre = \(dpr\) => \{([\s\S]*?)\n  \};/.exec(layer);
  assert.ok(m, "dotCentre");
  const dotCentre = new Function("DOT_GAP", `return (dpr) => {${m[1]}\n};`)(12);
  for (const dpr of [1, 1.25, 1.5, 2, 3]) {
    const dev = dotCentre(dpr) * dpr;
    assert.ok(Math.abs(dev - Math.floor(dev) - 0.5) < 0.01, `scale ${dpr}: centre on a pixel centre (${dev})`);
    assert.ok(Math.abs(dotCentre(dpr) - 6) <= 0.5, `scale ${dpr}: within half a pixel of the tile middle`);
  }
  assert.match(layer, /matchMedia\(`\(resolution: \$\{dpr\}dppx\)`\)/, "moved to a screen with another scale: recomputed");
});

test("extension sw: tabState says whether a tab is in front of its window, and which tab is when it is not", async () => {
  const { chrome, g } = loadSw();
  assert.deepEqual(JSON.parse(JSON.stringify(await g.wwt.tabState("T11"))), { windowId: 5, active: true });
  const behind = JSON.parse(JSON.stringify(await g.wwt.tabState("T12")));
  assert.equal(behind.windowId, 5);
  assert.equal(behind.active, false);
  assert.deepEqual(behind.front, { tabId: 11, targetId: "T11", title: "A", url: "https://a/" }, "the tab in front, with the daemon's target id");
  // a front tab the daemon has no target for (the person's own tab)
  chrome._tabs.set(20, { id: 20, windowId: 5, index: 2, active: false, url: "https://mail/", title: "Mail" });
  chrome._tabs.get(11).active = false;
  chrome._tabs.get(20).active = true;
  const personal = JSON.parse(JSON.stringify(await g.wwt.tabState("T12")));
  assert.equal(personal.front.targetId, null);
  assert.equal(personal.front.title, "Mail");
  await assert.rejects(() => g.wwt.tabState("NOPE"), /no tab/);
  assert.equal(chrome._calls.some((c) => c[0] === "update"), false, "asking changes nothing");
});

test("extension: a press on the control bar is taken before any page listener (pages that stop clicks at the window)", () => {
  const bar = fs.readFileSync(path.join(dir, "barclick.js"), "utf8");
  const layer = fs.readFileSync(path.join(dir, "layer.js"), "utf8");
  // its own content script at document_start in the top frame only: registered ahead of every page listener
  const cs = manifest.content_scripts.find((c) => c.js[0] === "barclick.js");
  assert.ok(cs && cs.run_at === "document_start" && cs.all_frames === false && cs.world !== "MAIN");
  // one capture listener for trusted clicks; the page's click is stopped only when the layer took it
  assert.equal((bar.match(/addEventListener\(/g) || []).length, 1);
  assert.match(bar, /window\.addEventListener\(\n\s+"click",/);
  assert.match(bar, /if \(!e\.isTrusted\) return;/);
  assert.match(bar, /!layer\.hit\(e\)\) return;\n\s+e\.stopImmediatePropagation\(\);\n\s+e\.preventDefault\(\);/);
  assert.ok(!/document\.|querySelector|innerHTML|chrome\./.test(bar.replace(/\/\/.*$/gm, "")), "no DOM access, no extension API");
  // the layer runs the pressed button's own action: only for a trusted click on the layer itself, on a known button
  assert.match(layer, /function hit\(e\) \{\n    if \(!host \|\| !root \|\| !e \|\| e\.isTrusted !== true \|\| e\.target !== host\) return false;/);
  assert.match(layer, /while \(n && !presses\.has\(n\)\) n = n\.parentElement;\n    if \(!n\) return false;\n    presses\.get\(n\)\(\);\n    return true;/);
  // buttons still take trusted clicks only when the click reaches them the ordinary way
  assert.match(layer, /node\.addEventListener\("click", \(e\) => \{\n        if \(e\.isTrusted\) fn\(\);/);
  for (const k of ["el.fold", "el.stop", "el.yes", "el.no"]) assert.ok(layer.includes(`on(${k}, `), k);
  assert.match(layer, /for \(const \[k, action\] of \[\["take", "takeOver"\], \["give", "giveBack"\]\]\) on\(el\[k\], \(\) => send\(\{ action \}\)\);/);
});

test("extension layer: clouds and cursor ripple by default, dot-grid edge and busy-page drawing as options, each can be turned off, drawn once / opacity only, off when hidden", () => {
  const layer = fs.readFileSync(path.join(dir, "layer.js"), "utf8");
  // edge "cloud" unless the daemon says "dots" or "none"; ripple and
  // busy-page drawing (dots only) unless false
  assert.match(layer, /const edgeKind = \(\) => \(state\.edge === "dots" \|\| state\.edge === "none" \? state\.edge : "cloud"\);/);
  assert.match(layer, /const rippleOn = \(\) => state\.ripple !== false;/);
  assert.match(layer, /const adaptOn = \(\) => state\.edgeAdapt !== false;/);
  // cloud looks: "ab" (a's dot fringe + b's click swell) by default, "plain" the clouds as before
  assert.match(layer, /const CLOUD_LOOKS = \["ab", "b", "plain", "a", "c"\];\n\s*const cloudLook = \(\) => \(CLOUD_LOOKS\.includes\(state\.cloudLook\) \? state\.cloudLook : "ab"\);/, "unknown or missing look = ab");
  // the cloud's dots are the grid's dots (same square formula, same spacing), not 1.3 px discs
  assert.match(layer, /const size = Math\.max\(1, Math\.ceil\(DOT_R \* 2 \* d\)\);\n\s*const at = \(Math\.round\(\(DOT_GAP \/ 2\) \* d\) - Math\.floor\(size \/ 2\)\) \/ d;/);
  assert.match(layer, /\.cl-a \.cw, \.cl-ab \.cw \{ -webkit-mask: none; mask: [^\n]*\n\s*\$\{CL_GRID_DOT\}, /);
  assert.doesNotMatch(layer, /CL_DOT\("#000", 1\.3\)/);
  // looks apply only over the clouds; a click swell is opacity only
  assert.match(layer, /for \(const k of \["a", "c", "ab"\]\) el\.wrap\.classList\.toggle\(`cl-\$\{k\}`, fx === "cloud" && cloudLook\(\) === k\);/);
  assert.match(layer, /if \(press && \(cloudLook\(\) === "b" \|\| cloudLook\(\) === "ab"\) && edgeKind\(\) === "cloud"\) cloudSwell\(px, py\);/);
  assert.match(layer, /cw\.animate\(\[\{ opacity: CLOUD_A \}, \{ opacity: CLOUD_A \* \(1 \+ 0\.9 \* k\), offset: 0\.25 \}, \{ opacity: CLOUD_A \}\]/);
  assert.match(layer, /if \(!rippleOn\(\) \|\| reduced \|\| state\.mode !== "agent" \|\| !el\.rips \|\| document\.visibilityState !== "visible"\) return;/);
  // the edge is drawn again only when the window size, scale or level changes
  assert.match(layer, /if \(key === edgeKey\) return;/);
  // the ripple animates opacity only, and a slow PC (mesh-pace level 2) gets clicks only, fewer rings from level 1
  assert.match(layer, /cv\.animate\(\[\{ opacity: 0 \}, \{ opacity: a, offset: 0\.3 \}, \{ opacity: 0 \}\]/);
  assert.match(layer, /if \(!press && slow >= 2\) return;/);
  assert.match(layer, /const n = press \? \(slow >= 1 \? 3 : RIP_N\) : 3;/);
  // dot sizes stay on the 8 px grid and end at the grid's resting dot inward
  assert.match(layer, /const r = DOT_R \+ \(\(busy \? rB : lv\.r\) - DOT_R\) \* m;\n\s*const a = DOT_REST_A \+ \(\(busy \? aB : lv\.a\) - DOT_REST_A\) \* m;/);
  // busy pages (edgeAdapt, off unless explicitly true): only over a picture, redrawn only when the edge cells change
  assert.match(layer, /const busy = adapt && pageBusyAt\(x, y\);/);
  assert.match(layer, /const adapt = adaptOn\(\);/);
  assert.match(layer, /if \(sig !== edgeBusySig\) \{\n\s*edgeBusySig = sig;\n\s*if \(adaptOn\(\) && edgeKind\(\) === "dots"\) edgeSync\(\);/);
  assert.match(layer, /:\$\{adaptOn\(\) \? edgeBusySig : "-"\}`;/);
  // the haze is drawn with the dots (no CSS gradient per strip: no seam where the strips meet)
  assert.match(layer, /if \(lv\.haze > 0\) edgeHaze\(c, k, b, W, H, D, lv\.haze\);/);
  // strip borders on multiples of DOT_GAP (between dot rows): no dot cut in half where two strips meet
  assert.match(layer, /const yB = Math\.max\(yT, Math\.floor\(\(H - D\) \/ DOT_GAP\) \* DOT_GAP\);/);
  assert.match(layer, /const side = y < yT \? "et" : y >= yB \? "eb" : x < xL \? "el" : "er";/);
});

test("extension layer: rest — 3 s without agent work holds everything still where it is (CPU below 1 % at rest)", () => {
  const layer = fs.readFileSync(path.join(dir, "layer.js"), "utf8");
  assert.match(layer, /const REST_MS = 3000;/);
  // every CSS animation paused in place (no jump), the cloth's loop stopped with its last frame kept
  assert.match(layer, /\.wrap\.rest, \.wrap\.rest \* \{ animation-play-state: paused !important; \}/);
  // the bar's spinner holds too (nothing turns at rest, no exception to the pause)
  assert.doesNotMatch(layer, /\.wrap\.rest[^{]*\{[^}]*animation-play-state: running/);
  assert.match(layer, /const run = on && !resting;/);
  assert.match(layer, /if \(!resting\) meshRaf = requestAnimationFrame\(meshFrame\);/);
  // what wakes it: the agent's input (aim, keys, wheel via paceInput), the daemon's activity, the agent taking control
  assert.match(layer, /const paceInput = \(\) => \{\n\s*wake\(\);/);
  assert.match(layer, /if \(state\.mode === "agent" && \(\(next\.mode === "agent" && was !== "agent"\) \|\| \(next\.activity && next\.activity !== ""\) \|\| next\.aim\)\) wake\(\);/);
  // nav / read keep it awake; the cloth's clock stops while resting (mesh-pace rest)
  assert.match(layer, /const working = \(\) => state\.activity === "nav" \|\| state\.activity === "read";/);
  assert.match(layer, /if \(pace && pace\.rest\) pace\.rest\(on, performance\.now\(\)\);/);
});

test("extension layer: cloud look from the state — ab when missing or unknown, b / plain and the drafts as given", () => {
  const layer = fs.readFileSync(path.join(dir, "layer.js"), "utf8");
  const src = /const CLOUD_LOOKS = [^\n]*\n\s*const cloudLook = [^\n]*\n/.exec(layer)[0];
  const look = (st) => vm.runInNewContext(`${src}; cloudLook()`, { state: st });
  assert.equal(look({}), "ab");
  assert.equal(look({ cloudLook: "b" }), "b");
  assert.equal(look({ cloudLook: "plain" }), "plain");
  assert.equal(look({ cloudLook: "ab" }), "ab");
  assert.equal(look({ cloudLook: "c" }), "c");
  assert.equal(look({ cloudLook: "storm" }), "ab");
  assert.equal(look({ cloudLook: 3 }), "ab");
  // the cloud's grid dot: one device px at scale 1 (on x 4), two at scale 2 (from 3.5, one CSS px wide), as the cloth's
  const tile = /const clGridDot = \(dpr\) => \{[\s\S]*?\n  \};/.exec(layer)[0];
  const rect = (dpr) => decodeURIComponent(vm.runInNewContext(`${tile}; clGridDot(${dpr})`, { DOT_R: 0.35, DOT_GAP: 8 })).match(/<rect [^>]*>/)[0];
  assert.equal(rect(1), '<rect x="4" y="4" width="1" height="1"/>');
  assert.equal(rect(2), '<rect x="3.5" y="3.5" width="1" height="1"/>');
  assert.equal(rect(1.25), '<rect x="4" y="4" width="0.8" height="0.8"/>');
});
