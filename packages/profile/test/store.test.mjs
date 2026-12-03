import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, symlinkSync, existsSync, readFileSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { ProfileError, toLongPath, icaclsArgs, secureDirectory, removeTree } from "../dist/index.js";
import { makeStore, tempRoot, walk } from "./helpers.mjs";

test("list creates the default profile once, with a user-only folder request", async () => {
  const t = tempRoot();
  try {
    const secured = [];
    const store = makeStore(t.root, { secure: (d) => secured.push(d) });
    const a = await store.list();
    assert.equal(a.length, 1);
    assert.equal(a[0].id, "default");
    assert.equal(a[0].isDefault, true);
    assert.equal(a[0].userDataDir, join(t.root, "profiles", "default"));
    assert.equal(await store.defaultId(), "default");
    assert.deepEqual(secured, [a[0].userDataDir]);
    await store.list();
    assert.equal(secured.length, 1, "already existing folder is not re-secured");
    assert.equal((await store.create("work", "Work")).name, "Work");
    assert.deepEqual((await store.list()).map((p) => p.id), ["default", "work"]);
    await assert.rejects(() => store.userDataDir("../x"), (e) => e instanceof ProfileError && e.code === "INVALID_ID");
  } finally {
    t.cleanup();
  }
});

test("retention is stored in config.json, keeps other keys, rejects bad values", async () => {
  const t = tempRoot();
  try {
    const store = makeStore(t.root);
    assert.equal(await store.retention(), "keep");
    writeFileSync(join(t.root, "config.json"), JSON.stringify({ other: 1 }));
    await store.setRetention("deleteOnUninstall");
    assert.equal(await store.retention(), "deleteOnUninstall");
    assert.deepEqual(JSON.parse(readFileSync(join(t.root, "config.json"), "utf8")), { other: 1, retention: "deleteOnUninstall" });
    assert.equal(await makeStore(t.root).retention(), "deleteOnUninstall", "persisted");
    await assert.rejects(() => store.setRetention("nope"), RangeError);
  } finally {
    t.cleanup();
  }
});

test("data root that is a drive root or the home folder is refused", () => {
  assert.throws(() => makeStore(process.platform === "win32" ? "C:\\" : "/"), (e) => e.code === "UNSAFE_PATH");
});

test("remove: >260 char path tree is deleted, backup copy has the same files", async () => {
  const t = tempRoot();
  try {
    const store = makeStore(t.root);
    const dir = await store.userDataDir("long");
    let deep = dir;
    for (let i = 0; deep.length < 300; i++) deep = join(deep, "d".repeat(40) + i);
    mkdirSync(toLongPath(deep), { recursive: true });
    writeFileSync(toLongPath(join(deep, "f.bin")), "x");
    writeFileSync(join(dir, "top.txt"), "y");
    assert.ok(deep.length > 260);
    const res = await store.remove("long", { backup: true });
    assert.ok(res.backupPath && res.backupPath.startsWith(join(t.root, "backups")));
    assert.ok(existsSync(toLongPath(join(res.backupPath, deep.slice(dir.length + 1), "f.bin"))), "backup includes the deep file");
    assert.equal(existsSync(dir), false);
    assert.ok(!(await store.list()).some((p) => p.id === "long"));
  } finally {
    t.cleanup();
  }
});

test("remove: refuses while Chrome holds the profile, keeps everything", async () => {
  const t = tempRoot();
  try {
    const store = makeStore(t.root, { isInUse: () => true });
    const dir = await store.userDataDir("busy");
    writeFileSync(join(dir, "keep.txt"), "k");
    await assert.rejects(() => store.remove("busy"), (e) => e instanceof ProfileError && e.code === "PROFILE_IN_USE");
    assert.ok(existsSync(join(dir, "keep.txt")));
  } finally {
    t.cleanup();
  }
});

test("remove: unknown id and bad id", async () => {
  const t = tempRoot();
  try {
    const store = makeStore(t.root);
    await store.list();
    await assert.rejects(() => store.remove("nothere"), (e) => e.code === "PROFILE_NOT_FOUND");
    await assert.rejects(() => store.remove(".."), (e) => e.code === "INVALID_ID");
    await assert.rejects(() => store.remove("a/b"), (e) => e.code === "INVALID_ID");
  } finally {
    t.cleanup();
  }
});

test("remove: junction/symlink inside the profile is unlinked, its target is untouched", async () => {
  const t = tempRoot();
  try {
    const store = makeStore(t.root);
    const dir = await store.userDataDir("lnk");
    const outside = join(t.base, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "canary.txt"), "alive");
    symlinkSync(outside, join(dir, "link"), process.platform === "win32" ? "junction" : "dir");
    await store.remove("lnk");
    assert.equal(existsSync(dir), false);
    assert.equal(readFileSync(join(outside, "canary.txt"), "utf8"), "alive");
  } finally {
    t.cleanup();
  }
});

test("remove: the profile folder itself being a junction is refused, target untouched", async () => {
  const t = tempRoot();
  try {
    const store = makeStore(t.root);
    await store.list();
    const outside = join(t.base, "victim");
    mkdirSync(outside);
    writeFileSync(join(outside, "canary.txt"), "alive");
    symlinkSync(outside, join(t.root, "profiles", "evil"), process.platform === "win32" ? "junction" : "dir");
    await assert.rejects(() => store.remove("evil"), (e) => e.code === "UNSAFE_PATH");
    assert.equal(readFileSync(join(outside, "canary.txt"), "utf8"), "alive");
    assert.ok(lstatSync(join(t.root, "profiles", "evil")).isSymbolicLink(), "link left in place");
    assert.ok(!(await store.list()).some((p) => p.id === "evil"), "linked folders are not listed");
  } finally {
    t.cleanup();
  }
});

test("remove: profiles folder replaced by a junction is refused", async () => {
  const t = tempRoot();
  try {
    const store = makeStore(t.root);
    const outsideProfiles = join(t.base, "elsewhere");
    mkdirSync(join(outsideProfiles, "p1"), { recursive: true });
    writeFileSync(join(outsideProfiles, "p1", "canary.txt"), "alive");
    symlinkSync(outsideProfiles, join(t.root, "profiles"), process.platform === "win32" ? "junction" : "dir");
    await assert.rejects(() => store.remove("p1"), (e) => e.code === "UNSAFE_PATH");
    assert.equal(readFileSync(join(outsideProfiles, "p1", "canary.txt"), "utf8"), "alive");
  } finally {
    t.cleanup();
  }
});

test("removing a non-default profile that was the default falls back to 'default'", async () => {
  const t = tempRoot();
  try {
    const store = makeStore(t.root);
    await store.setDefault("main");
    assert.equal(await store.defaultId(), "main");
    await store.remove("main");
    assert.equal(await store.defaultId(), "default");
    assert.ok((await store.list()).some((p) => p.id === "default"));
  } finally {
    t.cleanup();
  }
});

test("secureDirectory: win32 builds the icacls call; darwin chmods 0700", () => {
  const calls = [];
  secureDirectory("C:\\x", { platform: "win32", account: "PC\\me", run: (f, a) => (calls.push([f, a]), "") });
  assert.deepEqual(calls, [["icacls", ["C:\\x", "/inheritance:r", "/grant:r", "PC\\me:(OI)(CI)F"]]]);
  assert.deepEqual(icaclsArgs("d", "u"), ["d", "/inheritance:r", "/grant:r", "u:(OI)(CI)F"]);
  const t = tempRoot();
  try {
    const d = join(t.base, "m");
    mkdirSync(d);
    secureDirectory(d, { platform: "darwin" });
    if (process.platform !== "win32") assert.equal(lstatSync(d).mode & 0o777, 0o700);
  } finally {
    t.cleanup();
  }
});

test("toLongPath: win32 prefixes, UNC, others untouched", () => {
  assert.equal(toLongPath("C:\\a\\b", "win32"), "\\\\?\\C:\\a\\b");
  assert.equal(toLongPath("\\\\srv\\share\\a", "win32"), "\\\\?\\UNC\\srv\\share\\a");
  assert.equal(toLongPath("\\\\?\\C:\\a", "win32"), "\\\\?\\C:\\a");
  assert.equal(toLongPath("/Users/a", "darwin"), "/Users/a");
});

test("real Windows ACL: owner-only, inheritance cut, children inherit", { skip: process.platform !== "win32" }, async () => {
  const t = tempRoot("acl");
  try {
    const store = makeStore(t.root, { secure: (d) => secureDirectory(d) });
    const dir = await store.userDataDir("sec");
    writeFileSync(join(dir, "child.txt"), "c");
    const out = execFileSync("icacls", [dir], { encoding: "utf8" });
    assert.ok(!/Everyone|BUILTIN\\Users|Authenticated Users/i.test(out), `unexpected broad ACE:\n${out}`);
    assert.ok(/\(OI\)\(CI\)\(F\)/.test(out), `owner full-control ACE missing:\n${out}`);
    const child = execFileSync("icacls", [join(dir, "child.txt")], { encoding: "utf8" });
    assert.ok(/\(I\)\(F\)/.test(child), `child does not inherit the owner grant:\n${child}`);
    assert.ok(!/Everyone|BUILTIN\\Users|Authenticated Users/i.test(child));
    await store.remove("sec");
    assert.equal(existsSync(dir), false);
  } finally {
    t.cleanup();
  }
});

test("removeTree on a missing path throws, on a plain tree reports counts", () => {
  const t = tempRoot();
  try {
    const d = join(t.base, "tree");
    mkdirSync(join(d, "a", "b"), { recursive: true });
    writeFileSync(join(d, "a", "b", "f"), "1");
    const s = removeTree(d);
    assert.equal(s.files, 1);
    assert.equal(existsSync(d), false);
    assert.throws(() => removeTree(d));
    assert.deepEqual(walk(t.base), []);
  } finally {
    t.cleanup();
  }
});

test("role names (menu bar badge) are kept in profiles.json, trimmed, cleared by an empty string", async () => {
  const t = tempRoot();
  try {
    const store = makeStore(t.root);
    await store.list(); // creates default
    await store.create("ops", "ops");
    await store.setRole("ops", "  운영자 ");
    assert.equal((await store.list()).find((p) => p.id === "ops").role, "운영자");
    assert.equal((await makeStore(t.root).list()).find((p) => p.id === "ops").role, "운영자", "persisted");
    const reg = JSON.parse(readFileSync(join(t.root, "profiles.json"), "utf8"));
    assert.equal(reg.profiles.find((p) => p.id === "ops").role, "운영자");
    await store.setRole("ops", "");
    assert.equal((await store.list()).find((p) => p.id === "ops").role, undefined);
    assert.equal((await store.list()).find((p) => p.id === "default").role, undefined);
    await assert.rejects(() => store.setRole("nobody", "x"), (e) => e instanceof ProfileError && e.code === "PROFILE_NOT_FOUND");
    await assert.rejects(() => store.setRole("../x", "x"), (e) => e instanceof ProfileError && e.code === "INVALID_ID");
  } finally {
    t.cleanup();
  }
});
