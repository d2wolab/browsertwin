import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";
import { FileProfileStore } from "@wwt/profile";
import { HOSTAPI_ERROR } from "@wwt/protocol/hostapi";
import { ProfilesService, createProfileCommands, parseSetupArgs, parseImportArgs } from "../dist/profiles/index.js";

function env() {
  const base = mkdtempSync(join(tmpdir(), "wwt-profiles-daemon-"));
  const root = join(base, "wwt-lite"); // always an injected temp root, never the real data root
  mkdirSync(root);
  const store = new FileProfileStore({
    platform: { platform: process.platform, env: { WWT_DATA_ROOT: root }, homedir: homedir(), username: "t" },
    secure: () => {},
    isInUse: () => false,
  });
  const calls = [];
  const state = { agentSpaces: new Set(), running: new Set() };
  const host = {
    openSettingsSpace: async (p, url) => (calls.push(["open", p, url]), state.running.add(p), 7),
    openTab: async (s, url) => void calls.push(["tab", s, url]),
    showWindow: async (s) => void calls.push(["show", s]),
    hasAgentSpaces: (p) => state.agentSpaces.has(p),
    isRunning: (p) => state.running.has(p),
    closeProfile: async (p) => (calls.push(["close", p]), void state.running.delete(p)),
    notifyCompleted: (x) => void calls.push(["completed", x]),
  };
  let now = 1000;
  const timers = [];
  const clock = {
    now: () => now,
    setInterval: (fn) => (timers.push(fn), timers.length - 1),
    clearInterval: (h) => void (timers[h] = null),
  };
  const service = new ProfilesService({ store, host, clock, pollMs: 5000, firstRunWindowMs: 120000 });
  const tick = async () => {
    for (const fn of timers.filter(Boolean)) fn();
    await new Promise((r) => setImmediate(r));
  };
  return { base, root, store, host, calls, state, service, tick, advance: (ms) => (now += ms), cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

function io() {
  const out = [];
  const err = [];
  return { stdout: (t) => out.push(t), stderr: (t) => err.push(t), out: () => out.join(""), err: () => err.join("") };
}

async function signIn(store, id) {
  const dir = await store.userDataDir(id);
  mkdirSync(join(dir, "Default"), { recursive: true });
  writeFileSync(join(dir, "Local State"), JSON.stringify({ profile: { info_cache: { Default: { gaia_id: "SECRET-GAIA", user_name: "secret@example.com" } } } }));
  writeFileSync(join(dir, "Default", "AccountBookmarks"), "x");
}

test("profiles: setup opens the settings window, never sends input, completes on Local State + account storage", async () => {
  const e = env();
  try {
    const started = await e.service.startSetup({ sites: ["https://example.com/", "javascript:alert(1)"] });
    assert.deepEqual(started, { spaceId: 7, profileId: "default" });
    assert.deepEqual(e.calls.slice(0, 3), [["open", "default", "chrome://settings/people"], ["tab", 7, "https://example.com/"], ["show", 7]]);
    assert.equal(e.calls.filter((c) => c[0] === "tab").length, 1, "non-http site dropped");
    assert.equal(e.service.isFirstRunWindow("default"), true);
    await e.tick();
    assert.ok(!e.calls.some((c) => c[0] === "completed"));
    await signIn(e.store, "default");
    const waiting = e.service.waitForSetup("default", 60000);
    await e.tick();
    const status = await waiting;
    assert.equal(status?.complete, true);
    const done = e.calls.filter((c) => c[0] === "completed");
    assert.deepEqual(done, [["completed", { profileId: "default" }]], "notification carries no account data");
    e.advance(119000);
    assert.equal(e.service.isFirstRunWindow("default"), true);
    e.advance(2000);
    assert.equal(e.service.isFirstRunWindow("default"), false, "first-run window ends 2 minutes after completion");
  } finally {
    e.cleanup();
  }
});

test("profiles: setup twice reuses the window; already signed in completes at once", async () => {
  const e = env();
  try {
    const a = await e.service.startSetup();
    const b = await e.service.startSetup();
    assert.equal(a.spaceId, b.spaceId);
    assert.equal(e.calls.filter((c) => c[0] === "open").length, 1, "window reused while the check runs");
    e.service.stopSetup("default");
    assert.equal(e.service.isFirstRunWindow("default"), false);
    await signIn(e.store, "default");
    await e.service.startSetup();
    assert.ok((await e.service.waitForSetup("default", 1000))?.complete);
  } finally {
    e.cleanup();
  }
});

test("profiles: list / setRetention / remove through the service", async () => {
  const e = env();
  try {
    await e.store.create("work");
    const l = await e.service.list();
    assert.deepEqual(l.profiles.map((p) => [p.id, p.isDefault, p.running]), [["default", true, false], ["work", false, false]]);
    assert.equal(l.retention, "keep");
    assert.deepEqual(await e.service.setRetention("deleteOnUninstall"), { retention: "deleteOnUninstall" });
    await assert.rejects(() => e.service.setRetention("x"), (x) => x.code === HOSTAPI_ERROR.INVALID_PARAMS);

    e.state.agentSpaces.add("work");
    await assert.rejects(() => e.service.remove("work"), (x) => x.code === HOSTAPI_ERROR.PROFILE_IN_USE);
    assert.ok(existsSync(join(e.root, "profiles", "work")));
    e.state.agentSpaces.clear();
    e.state.running.add("work");
    const r = await e.service.remove("work", true);
    assert.equal(r.removed, "work");
    assert.ok(r.backupPath && existsSync(r.backupPath));
    assert.deepEqual(e.calls.filter((c) => c[0] === "close"), [["close", "work"]], "daemon's Chrome closed first");
    await assert.rejects(() => e.service.remove("nothere"), (x) => x.code === HOSTAPI_ERROR.PROFILE_NOT_FOUND);
    await assert.rejects(() => e.service.remove("../x"), (x) => x.code === HOSTAPI_ERROR.INVALID_PARAMS);
  } finally {
    e.cleanup();
  }
});

test("profiles: CLI commands setup / retention / delete", async () => {
  const e = env();
  try {
    const { commands } = createProfileCommands(e.service, e.store, { WWT_LANG: "en" });
    let o = io();
    assert.equal(await commands["profile.retention"]({}, o), 0);
    assert.equal(o.out(), "keep\n");
    o = io();
    assert.equal(await commands["profile.retention"]({ value: "delete" }, o), 0);
    assert.equal(o.out(), "retention: deleteOnUninstall\n");
    assert.equal(await e.store.retention(), "deleteOnUninstall");
    o = io();
    assert.equal(await commands["profile.retention"]({ value: "bogus" }, o), 2);

    o = io();
    const pending = commands.setup({ argv: ["--timeout", "30", "--retention", "keep", "--sites", "https://a.example/"] }, o);
    await new Promise((r) => setTimeout(r, 20));
    await signIn(e.store, "default");
    await e.tick();
    assert.equal(await pending, 0);
    const text = o.out();
    assert.match(text, /Security notice/);
    assert.match(text, /dedicated profile/i);
    assert.match(text, /retention \(current: keep\)/);
    assert.match(text, /Sign-in detected/);
    assert.ok(!/SECRET|secret@/.test(text + o.err()), "no account data in output");
    assert.equal(await e.store.retention(), "keep", "--retention applied");

    o = io();
    assert.equal(await commands.setup({ argv: ["--no-wait", "--lang", "ko", "--profile", "p2"] }, o), 0);
    assert.match(o.out(), /보안 안내/);
    o = io();
    assert.equal(await commands.setup({ argv: ["--bogus"] }, o), 2);

    await e.store.create("tmp1");
    o = io();
    assert.equal(await commands["profile.delete"]({ profileId: "tmp1", backup: true }, o), 0);
    assert.match(o.out(), /deleted profile tmp1/);
    assert.match(o.out(), /backup: /);
    o = io();
    assert.equal(await commands["profile.delete"]({ profileId: "tmp1" }, o), 1);
    assert.match(o.err(), /not found/);
    o = io();
    assert.equal(await commands["profile.delete"]({}, o), 2);
  } finally {
    e.service.dispose();
    e.cleanup();
  }
});

test("profiles: import handler lists sources and imports non-secret parts only", async () => {
  const e = env();
  try {
    const src = join(e.base, "User Data");
    const def = join(src, "Default");
    mkdirSync(def, { recursive: true });
    writeFileSync(join(def, "Preferences"), JSON.stringify({ intl: { accept_languages: "ko" } }));
    writeFileSync(join(def, "Bookmarks"), "{}");
    writeFileSync(join(def, "Cookies"), "SECRET-COOKIE-VALUE");
    writeFileSync(join(src, "Local State"), "{}");
    const { importHandler } = createProfileCommands(e.service, e.store);
    let o = io();
    assert.equal(await importHandler(["--browser", "chrome", "--data-path", src], o), 0);
    assert.match(o.out(), /imported bookmarks, preferences/);
    assert.ok(!existsSync(join(e.root, "profiles", "default", "Default", "Cookies")));
    o = io();
    assert.equal(await importHandler(["--browser", "brave"], o), 2);
    o = io();
    assert.equal(await importHandler(["list"], o), 0);
    assert.match(o.out(), /chrome:|edge:/);
  } finally {
    e.cleanup();
  }
});

test("profiles: argument parsers", () => {
  assert.deepEqual(parseSetupArgs(["--profile", "x", "--sites", "https://a.b,https://c.d", "--retention", "delete"]), {
    sites: ["https://a.b", "https://c.d"],
    wait: true,
    timeoutS: 900,
    profile: "x",
    retention: "deleteOnUninstall",
  });
  assert.equal(typeof parseSetupArgs(["--sites", "ftp://x"]), "string");
  assert.equal(typeof parseSetupArgs(["--retention", "maybe"]), "string");
  assert.deepEqual(parseImportArgs(["--browser", "chrome", "--profile", "Default", "Profile 1", "--browser", "edge", "--clear-existing-profiles"]), {
    list: false,
    clearExisting: true,
    blocks: [{ browser: "chrome", profiles: ["Default", "Profile 1"] }, { browser: "edge", profiles: [] }],
  });
  assert.equal(typeof parseImportArgs([]), "string");
  assert.equal(typeof parseImportArgs(["--profile", "x"]), "string");
});

test("profiles: names (menu bar): createNamed makes a new profile with that role; setRole renames and clears", async () => {
  const t = env();
  try {
    const a = await t.service.createNamed(" 관리자 ");
    const b = await t.service.createNamed("운영자");
    assert.notEqual(a.id, b.id, "two names created in the same millisecond get different ids");
    assert.equal(a.role, "관리자");
    let list = (await t.service.list()).profiles;
    assert.equal(list.find((p) => p.id === a.id).role, "관리자");
    assert.deepEqual(await t.service.setRole(b.id, "사용자"), { id: b.id, role: "사용자" });
    assert.deepEqual(await t.service.setRole(b.id, ""), { id: b.id });
    list = (await t.service.list()).profiles;
    assert.equal(list.find((p) => p.id === b.id).role, undefined);
    await assert.rejects(() => t.service.setRole("nobody", "x"), (e) => e.code === HOSTAPI_ERROR.PROFILE_NOT_FOUND);
  } finally {
    t.cleanup();
  }
});
