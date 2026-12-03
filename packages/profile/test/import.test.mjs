import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { FORBIDDEN_NAME_PATTERNS, PREFERENCE_ALLOWLIST, readSigninStatus, localStateHasAccount } from "../dist/index.js";
import { fakeSource, makeStore, tempRoot, walk } from "./helpers.mjs";

const SECRETS = ["SECRET-COOKIE-VALUE", "SECRET-PASSWORD", "SECRET-TOKEN", "SECRET-SYNC-TOKEN", "SECRET-GAIA", "secret@example.com", "SECRET-KEY"];

function allText(root) {
  return walk(root).map((f) => readFileSync(join(root, f), "latin1")).join("\n");
}

test("import: only non-secret parts arrive; zero cookies/Login Data/tokens anywhere in the data root", async () => {
  const t = tempRoot();
  try {
    const src = join(t.base, "src");
    fakeSource(src);
    const store = makeStore(t.root);
    const res = await store.importFrom({ browser: "chrome", dataPath: src }, { parts: ["bookmarks", "preferences", "extensions", "history"] });
    assert.deepEqual(res.imported.sort(), ["bookmarks", "extensions", "history", "preferences"]);
    assert.deepEqual(res.extensionIds, ["a".repeat(32)], "only web store extensions");
    const files = walk(t.root);
    for (const f of files) {
      for (const base of f.split(/[\\/]/)) {
        assert.ok(!FORBIDDEN_NAME_PATTERNS.some((r) => r.test(base)), `forbidden name imported: ${f}`);
      }
    }
    const text = allText(t.root);
    for (const s of SECRETS) assert.ok(!text.includes(s), `secret leaked: ${s}`);
    const prefs = JSON.parse(readFileSync(join(t.root, "profiles", "default", "Default", "Preferences"), "utf8"));
    assert.equal(prefs.intl.accept_languages, "ko,en");
    assert.equal(prefs.webkit.webprefs.default_font_size, 18);
    assert.equal(prefs.homepage, undefined, "protected pref left out");
    assert.equal(prefs.sync, undefined);
    assert.ok(existsSync(join(t.root, "profiles", "default", "Default", "Bookmarks")));
    assert.deepEqual(store.readImportedExtensions("default"), ["a".repeat(32)]);
    assert.ok(!existsSync(join(t.root, "profiles", "default", "Default", "Cookies")));
    assert.ok(!existsSync(join(t.root, "profiles", "default", "Local State")));
  } finally {
    t.cleanup();
  }
});

test("import again: existing bookmarks skipped, clearExisting backs up then replaces", async () => {
  const t = tempRoot();
  try {
    const src = join(t.base, "src");
    fakeSource(src);
    const store = makeStore(t.root, { now: () => 1_700_000_000_000 });
    await store.importFrom({ browser: "chrome", dataPath: src });
    const target = join(t.root, "profiles", "default", "Default", "Bookmarks");
    writeFileSync(target, "USER-CHANGED");
    const second = await store.importFrom({ browser: "chrome", dataPath: src });
    assert.ok(second.skipped.some((s) => s.part === "bookmarks"));
    assert.equal(readFileSync(target, "utf8"), "USER-CHANGED");
    const third = await store.importFrom({ browser: "chrome", dataPath: src }, { clearExisting: true });
    assert.ok(third.imported.includes("bookmarks"));
    assert.notEqual(readFileSync(target, "utf8"), "USER-CHANGED");
    const backups = walk(join(t.root, "backups"));
    assert.ok(backups.some((f) => f.endsWith("Bookmarks")), "old Bookmarks backed up");
    assert.equal(readFileSync(join(t.root, "backups", backups.find((f) => f.endsWith("Bookmarks"))), "utf8"), "USER-CHANGED");
  } finally {
    t.cleanup();
  }
});

test("import merges preferences into an existing Preferences without losing its keys", async () => {
  const t = tempRoot();
  try {
    const src = join(t.base, "src");
    fakeSource(src);
    const store = makeStore(t.root);
    const dir = await store.userDataDir("default");
    mkdirSync(join(dir, "Default"), { recursive: true });
    writeFileSync(join(dir, "Default", "Preferences"), JSON.stringify({ mine: { keep: true }, intl: { accept_languages: "de" } }));
    await store.importFrom({ browser: "chrome", dataPath: src }, { parts: ["preferences"] });
    const p = JSON.parse(readFileSync(join(dir, "Default", "Preferences"), "utf8"));
    assert.equal(p.mine.keep, true);
    assert.equal(p.intl.accept_languages, "ko,en");
  } finally {
    t.cleanup();
  }
});

test("import: source browser running -> nothing copied, guidance in skipped; target in use -> PROFILE_IN_USE", async () => {
  const t = tempRoot();
  try {
    const src = join(t.base, "src");
    fakeSource(src);
    const store = makeStore(t.root, { isInUse: (d) => d === src });
    const res = await store.importFrom({ browser: "chrome", dataPath: src });
    assert.deepEqual(res.imported, []);
    assert.ok(res.skipped.length >= 3 && res.skipped.every((s) => /running/.test(s.reason)));
    assert.ok(!existsSync(join(t.root, "profiles", "default", "Default", "Bookmarks")));
    const busy = makeStore(t.root, { isInUse: () => true });
    await assert.rejects(() => busy.importFrom({ browser: "chrome", dataPath: src }), (e) => e.code === "PROFILE_IN_USE");
  } finally {
    t.cleanup();
  }
});

test("import: missing source and bad folder names are rejected; listImportSources shows folder names only", async () => {
  const t = tempRoot();
  try {
    const store = makeStore(t.root);
    await assert.rejects(() => store.importFrom({ browser: "edge", dataPath: join(t.base, "none") }), (e) => e.code === "SOURCE_NOT_FOUND");
    const src = join(t.base, "src");
    fakeSource(src);
    await assert.rejects(() => store.importFrom({ browser: "chrome", dataPath: src, profile: "../../x" }), (e) => e.code === "SOURCE_NOT_FOUND");
    const list = store.listImportSources("chrome", src);
    assert.deepEqual(list, { dataFolderFound: true, running: false, profiles: [{ folder: "Default", lastUsed: true }] });
    assert.ok(!JSON.stringify(list).includes("secret"));
  } finally {
    t.cleanup();
  }
});

test("preference allow-list never contains secret-like keys", () => {
  for (const k of PREFERENCE_ALLOWLIST) assert.ok(!/token|password|cookie|account|gaia|sync|credential|secret|key/i.test(k), k);
});

test("signin judged by presence only: Local State account entry + account storage files", async () => {
  const t = tempRoot();
  try {
    const store = makeStore(t.root);
    const dir = await store.userDataDir("s1");
    assert.deepEqual(readSigninStatus(dir), { signedIn: false, accountStorage: false, complete: false });
    writeFileSync(join(dir, "Local State"), "{half written");
    assert.equal(readSigninStatus(dir).signedIn, false, "corrupt file is tolerated");
    writeFileSync(join(dir, "Local State"), JSON.stringify({ profile: { info_cache: { Default: { name: "Person 1", gaia_id: "", user_name: "" } } } }));
    assert.equal(readSigninStatus(dir).signedIn, false, "empty account fields = not signed in");
    writeFileSync(join(dir, "Local State"), JSON.stringify({ profile: { info_cache: { Default: { gaia_id: "SECRET-GAIA" } } } }));
    assert.deepEqual(readSigninStatus(dir), { signedIn: true, accountStorage: false, complete: false });
    mkdirSync(join(dir, "Default"), { recursive: true });
    writeFileSync(join(dir, "Default", "AccountBookmarks"), "");
    assert.equal(readSigninStatus(dir).accountStorage, false, "empty file does not count");
    writeFileSync(join(dir, "Default", "AccountBookmarks"), "x");
    assert.deepEqual(readSigninStatus(dir), { signedIn: true, accountStorage: true, complete: true });
    // I9 state: no account value leaks by default
    const state = await store.signinState("s1");
    assert.deepEqual(state, { accountStorage: true });
    assert.ok(!JSON.stringify(readSigninStatus(dir)).includes("SECRET"));
    const marked = makeStore(t.root, { markSignedInAccount: true });
    assert.equal((await marked.signinState("s1")).account, "signed-in");
    assert.equal(localStateHasAccount(null), false);
    assert.equal(localStateHasAccount({ profile: { info_cache: { A: { user_name: "u" } } } }), true);
  } finally {
    t.cleanup();
  }
});
