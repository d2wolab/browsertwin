import test from "node:test";
import assert from "node:assert/strict";
import * as P from "../dist/paths.js";

const mac = { platform: "darwin", env: {}, homedir: "/Users/alice", username: "alice" };
const win = {
  platform: "win32",
  env: { LOCALAPPDATA: String.raw`C:\Users\alice\AppData\Local` },
  homedir: String.raw`C:\Users\alice`,
  username: "alice",
};

test("paths: names (BrowserTwin rename; old CLI name is an alias, IPC name unchanged)", () => {
  assert.equal(P.NAMES.product, "BrowserTwin");
  assert.equal(P.NAMES.cli, "btwin");
  assert.deepEqual([...P.NAMES.cliAliases], ["wwt-browser"]);
  assert.equal(P.NAMES.daemon, "wwt-browserd");
  assert.equal(P.NAMES.skill, "btwin");
  assert.equal(P.NAMES.folder, "BrowserTwin");
  assert.equal(P.NAMES.legacyFolder, "wwt-lite");
  assert.equal(P.NAMES.ipc, "wwt-lite");
  assert.equal(P.cliExecutableName(win), "btwin.exe");
  assert.equal(P.cliExecutableName(mac), "btwin");
});

test("paths: darwin branch (injected platform)", () => {
  assert.equal(P.dataRoot(mac), "/Users/alice/Library/Application Support/BrowserTwin");
  assert.equal(P.runDir(mac), "/Users/alice/Library/Application Support/BrowserTwin/run");
  assert.equal(P.profileDir(mac, "default"), "/Users/alice/Library/Application Support/BrowserTwin/profiles/default");
  assert.equal(P.socketPath(mac), "/Users/alice/Library/Application Support/BrowserTwin/run/default.sock");
  assert.equal(P.realBrowserLockFile(mac), "/Users/alice/Library/Application Support/BrowserTwin/run/realbrowser.lock");
  assert.equal(P.tokenFile(mac, "e2e"), "/Users/alice/Library/Application Support/BrowserTwin/run/e2e.token");
  assert.equal(P.installRoot(mac), "/Users/alice/Library/Application Support/BrowserTwin");
  assert.equal(P.agentSkillDir(mac), "/Users/alice/.agents/skills/btwin");
  assert.equal(P.guideFile(mac, "/x/sdk"), "/x/sdk/btwin/SKILL.macos.md");
  for (const value of Object.values(P.describePaths(mac))) assert.ok(!value.includes("\\"), value);
});

test("paths: darwin long home falls back to /tmp socket", () => {
  const long = { ...mac, homedir: "/Users/" + "a".repeat(80) };
  const sock = P.socketPath(long);
  assert.match(sock, /^\/tmp\/wwt-lite-[0-9a-f]{12}\/default\.sock$/);
  assert.ok(Buffer.byteLength(sock) <= P.UNIX_SOCKET_MAX_BYTES);
});

test("paths: win32 branch", () => {
  assert.equal(P.dataRoot(win), String.raw`C:\Users\alice\AppData\Local\BrowserTwin`);
  assert.equal(P.realBrowserLockFile(win), String.raw`C:\Users\alice\AppData\Local\BrowserTwin\run\realbrowser.lock`);
  assert.match(P.socketPath(win), /^\\\\\.\\pipe\\wwt-lite-[0-9a-f]{12}-default$/);
  assert.equal(P.installRoot(win), String.raw`C:\Users\alice\AppData\Local\Programs\BrowserTwin`);
  assert.equal(P.guideFile(win, String.raw`C:\i\sdk`, false), String.raw`C:\i\sdk\guide\SKILL.windows.md`);
  const noLocal = { ...win, env: {} };
  assert.equal(P.dataRoot(noLocal), String.raw`C:\Users\alice\AppData\Local\BrowserTwin`);
});

test("paths: overrides and validation", () => {
  assert.equal(P.dataRoot({ ...mac, env: { WWT_DATA_ROOT: "/tmp/x" } }), "/tmp/x");
  assert.throws(() => P.socketPath(mac, "Bad Name"), RangeError);
  assert.throws(() => P.profileDir(mac, "../etc"), RangeError);
  assert.equal(P.userHash(win), P.userHash({ ...win }));
  assert.notEqual(P.userHash(win), P.userHash({ ...win, username: "bob" }));
  const cur = P.currentPlatform();
  assert.ok(["win32", "darwin", "linux"].includes(cur.platform));
});

test("paths: the 0.1.0-beta.1 folders are used only while the new ones do not exist", () => {
  const exists = (set) => (p) => set.includes(p);
  const oldMac = "/Users/alice/Library/Application Support/wwt-lite";
  const newMac = "/Users/alice/Library/Application Support/BrowserTwin";
  assert.equal(P.dataRoot({ ...mac, exists: exists([oldMac]) }), oldMac);
  assert.equal(P.installRoot({ ...mac, exists: exists([oldMac]) }), oldMac);
  assert.equal(P.socketPath({ ...mac, exists: exists([oldMac]) }), `${oldMac}/run/default.sock`);
  assert.equal(P.dataRoot({ ...mac, exists: exists([oldMac, newMac]) }), newMac);
  assert.equal(P.dataRoot({ ...mac, exists: exists([]) }), newMac);
  assert.equal(P.dataRoot({ ...mac, exists: () => { throw new Error("x"); } }), newMac);
  const oldWin = String.raw`C:\Users\alice\AppData\Local\wwt-lite`;
  assert.equal(P.dataRoot({ ...win, exists: exists([oldWin]) }), oldWin);
  assert.equal(P.installRoot({ ...win, exists: exists([oldWin]) }), String.raw`C:\Users\alice\AppData\Local\Programs\BrowserTwin`, "install root has its own fallback");
  assert.equal(P.defaultDataRoot(win, "wwt-lite"), oldWin);
  assert.equal(P.defaultInstallRoot(mac, "wwt-lite"), oldMac);
});

test("paths: BTWIN_ environment names, WWT_ still read", () => {
  assert.equal(P.dataRoot({ ...mac, env: { BTWIN_DATA_ROOT: "/tmp/b" } }), "/tmp/b");
  assert.equal(P.dataRoot({ ...mac, env: { BTWIN_DATA_ROOT: "/tmp/b", WWT_DATA_ROOT: "/tmp/w" } }), "/tmp/b");
  assert.equal(P.dataRoot({ ...mac, env: { BTWIN_DATA_ROOT: "", WWT_DATA_ROOT: "/tmp/w" } }), "/tmp/w");
  assert.equal(P.readEnv({ WWT_UI_LANG: "ko" }, "UI_LANG"), "ko");
  assert.equal(P.readEnv({ BTWIN_UI_LANG: "en", WWT_UI_LANG: "ko" }, "UI_LANG"), "en");
  assert.equal(P.readEnv({}, "UI_LANG"), undefined);
  const env = { BTWIN_UI_LANG: "en", WWT_UI_LANG: "ko", BTWIN_WHEEL_MODE: "jump", BTWIN_: "x", BTWIN_EMPTY: "", WWT_KEEP: "1" };
  P.applyEnvAliases(env);
  assert.deepEqual(env, { BTWIN_UI_LANG: "en", WWT_UI_LANG: "en", BTWIN_WHEEL_MODE: "jump", WWT_WHEEL_MODE: "jump", BTWIN_: "x", BTWIN_EMPTY: "", WWT_KEEP: "1" });
});
