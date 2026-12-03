import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { HOSTAPI_ERROR } from "@wwt/protocol";
import { CHROME_ACCOUNT, LOGIN_RECHECK_DAYS, LoginHelper, loginCommands, parseLoginAddress, resolveLoginSites } from "../dist/profiles/index.js";

const DAY = 86_400_000;

function helper() {
  const dir = mkdtempSync(join(tmpdir(), "wwt-login-"));
  const opened = [];
  const shown = [];
  const host = {
    profileIds: async () => ["default", "n-1"],
    defaultProfileId: async () => "default",
    openLoginSpace: async (profileId, urls) => (opened.push([profileId, [...urls]]), 7),
    showWindow: async (id) => void shown.push(id),
  };
  const clock = { t: Date.UTC(2026, 10, 22) };
  const h = new LoginHelper(host, join(dir, "login-helper.json"), () => new Date((clock.t += 1000)));
  return { h, opened, shown, clock, file: join(dir, "login-helper.json"), done: () => rmSync(dir, { recursive: true, force: true }) };
}

test("addresses: no scheme means https, intranet hosts and ports work, other schemes and credentials refused", () => {
  assert.equal(parseLoginAddress("shop.example.com").href, "https://shop.example.com/");
  assert.equal(parseLoginAddress("intranet:8443/portal").href, "https://intranet:8443/portal");
  assert.equal(parseLoginAddress("http://10.0.0.20/gw").href, "http://10.0.0.20/gw");
  assert.match(parseLoginAddress("javascript:alert(1)"), /http\(s\)/);
  assert.match(parseLoginAddress("file:///etc/passwd"), /http\(s\)/);
  assert.match(parseLoginAddress("mailto:a@b.example"), /http\(s\)/);
  assert.match(parseLoginAddress("https://user:pw@shop.example/"), /user name or password/);
  assert.match(parseLoginAddress("https://"), /not a site address/);
});

test("site picks: addresses by origin, Chrome account first, duplicates dropped, no named sites, bad input refused", () => {
  assert.deepEqual(resolveLoginSites([{ site: "shop.example" }, "https://shop.example/other", "bank.example"]), [
    { key: "https://shop.example", url: "https://shop.example/" },
    { key: "https://bank.example", url: "https://bank.example/" },
  ]);
  // a word is an address (an intranet host), never a name from a list
  assert.deepEqual(resolveLoginSites(["intranet"]), [{ key: "https://intranet", url: "https://intranet/" }]);
  assert.deepEqual(resolveLoginSites(["https://a.example", "Chrome"]).map((p) => p.key), ["chrome", "https://a.example"]); // account page first
  assert.equal(resolveLoginSites(["chrome"])[0].url, "chrome://settings/people");
  assert.match(resolveLoginSites([]), /at least one/);
  assert.match(resolveLoginSites(["javascript:alert(1)"]), /http\(s\)/);
  assert.match(resolveLoginSites(Array.from({ length: 13 }, (_, i) => `https://s${i}.example`)), /at most 12/);
});

test("nothing is offered by name: the list starts with only the Google account step", async () => {
  const x = helper();
  try {
    const s = await x.h.sites();
    assert.deepEqual(Object.keys(s).sort(), ["account", "entries", "marks", "recheckDays"]);
    assert.deepEqual(s.account, CHROME_ACCOUNT);
    assert.deepEqual(s.entries, {});
  } finally {
    x.done();
  }
});

test("open: default profile, pages in one call, window shown, site and opened date kept; unknown profile refused", async () => {
  const x = helper();
  try {
    const r = await x.h.open({ sites: [{ site: "https://shop.example/" }, "http://intranet.corp.example/portal"] });
    assert.deepEqual(r, {
      profileId: "default",
      spaceId: 7,
      opened: [{ key: "https://shop.example", url: "https://shop.example/" }, { key: "http://intranet.corp.example", url: "http://intranet.corp.example/portal" }],
    });
    assert.deepEqual(x.opened, [["default", ["https://shop.example/", "http://intranet.corp.example/portal"]]]);
    assert.deepEqual(x.shown, [7]);
    const listed = (await x.h.sites()).entries.default;
    assert.deepEqual(listed.map((e) => [e.key, typeof e.openedAt, e.doneAt, e.recheck]), [
      ["http://intranet.corp.example", "string", undefined, false],
      ["https://shop.example", "string", undefined, false],
    ]);
    await assert.rejects(x.h.open({ profileId: "zzz", sites: ["shop.example"] }), (e) => e.code === HOSTAPI_ERROR.PROFILE_NOT_FOUND);
    await assert.rejects(x.h.open({ sites: [] }), (e) => e.code === HOSTAPI_ERROR.INVALID_PARAMS);
  } finally {
    x.done();
  }
});

test("mark: dates only the sites given, take back, forget; owner-only file with no other data", async () => {
  const x = helper();
  try {
    await x.h.open({ profileId: "n-1", sites: ["https://shop.example/", "https://bank.example/"] });
    const a = await x.h.mark({ profileId: "n-1", keys: ["https://shop.example/anything"], done: true });
    const shop = a.entries.find((e) => e.key === "https://shop.example");
    assert.ok(shop.doneAt);
    assert.equal(a.entries.find((e) => e.key === "https://bank.example").doneAt, undefined);
    // a later mark of another site leaves the first one's date alone
    await x.h.mark({ profileId: "n-1", keys: ["https://bank.example"], done: true });
    const b = (await x.h.sites()).entries["n-1"];
    assert.equal(b.find((e) => e.key === "https://shop.example").doneAt, shop.doneAt);
    assert.deepEqual(Object.keys((await x.h.sites()).marks["n-1"]).sort(), ["https://bank.example", "https://shop.example"]);
    // take back, forget
    await x.h.mark({ profileId: "n-1", keys: ["https://bank.example"], done: false });
    assert.equal((await x.h.sites()).entries["n-1"].find((e) => e.key === "https://bank.example").doneAt, undefined);
    const f = await x.h.forget({ profileId: "n-1", keys: ["https://bank.example"] });
    assert.deepEqual(f.entries.map((e) => e.key), ["https://shop.example"]);
    // the file: schema 3, owner only, only pages and dates
    const file = JSON.parse(readFileSync(x.file, "utf8"));
    assert.equal(file.schema, 3);
    assert.deepEqual(Object.keys(file.profiles["n-1"]["https://shop.example"]).sort(), ["doneAt", "openedAt", "url"]);
    assert.doesNotMatch(JSON.stringify(file), /cookie|password|token/i);
    if (process.platform !== "win32") assert.equal(statSync(x.file).mode & 0o777, 0o600);
    await x.h.forget({ profileId: "n-1", keys: ["https://shop.example"] });
    assert.deepEqual((await x.h.sites()).entries, {});
  } finally {
    x.done();
  }
});

test("check again: a site not opened or marked for the recheck period is flagged; opening it clears that", async () => {
  const x = helper();
  try {
    await x.h.open({ sites: ["https://old.example/"] });
    await x.h.mark({ keys: ["https://old.example"], done: true });
    assert.equal((await x.h.sites()).entries.default[0].recheck, false);
    x.clock.t += (LOGIN_RECHECK_DAYS + 1) * DAY;
    const s = await x.h.sites();
    assert.equal(s.recheckDays, LOGIN_RECHECK_DAYS);
    assert.equal(s.entries.default[0].recheck, true);
    await x.h.open({ sites: ["https://old.example/"] });
    assert.equal((await x.h.sites()).entries.default[0].recheck, false);
  } finally {
    x.done();
  }
});

test("older files: sites from the old list of named sites are dropped once, never carried over; the person's own addresses and the Google step stay", async () => {
  const x = helper();
  try {
    // schema 1: only the ticks were kept; every name from the old list was ticked by this person
    writeFileSync(x.file, JSON.stringify({ schema: 1, marks: { "n-1": { google: "2026-01-01T00:00:00.000Z", naver: "2026-01-01T00:00:00.000Z", kakao: "2026-01-01T00:00:00.000Z", coupang: "2026-01-01T00:00:00.000Z", github: "2026-01-01T00:00:00.000Z", microsoft: "2026-01-01T00:00:00.000Z", chrome: "2026-01-02T00:00:00.000Z", "https://shop.example": "2026-02-01T00:00:00.000Z", junk: "2026-01-01T00:00:00.000Z" } } }));
    const s = await x.h.sites();
    assert.deepEqual(s.marks, { "n-1": { chrome: "2026-01-02T00:00:00.000Z", "https://shop.example": "2026-02-01T00:00:00.000Z" } });
    assert.deepEqual(s.entries["n-1"].map((e) => e.key).sort(), ["chrome", "https://shop.example"]);
    // the cleaned list was written back as schema 3
    assert.equal(JSON.parse(readFileSync(x.file, "utf8")).schema, 3);
    assert.doesNotMatch(readFileSync(x.file, "utf8"), /naver|kakao|coupang|github|microsoft|google/);
    // installs of the earlier build carried those names over as addresses (schema 2): the exact old
    // pages go, the Google sign-in step, other addresses and other pages of the same hosts stay
    writeFileSync(x.file, JSON.stringify({ schema: 2, profiles: { default: {
      chrome: { url: "chrome://settings/people", openedAt: "2026-03-01T00:00:00.000Z", doneAt: "2026-03-01T00:00:00.000Z" },
      "https://www.google.com": { url: "https://www.google.com/", doneAt: "2026-02-01T00:00:00.000Z" },
      "https://www.naver.com": { url: "https://www.naver.com/", doneAt: "2026-02-01T00:00:00.000Z" },
      "https://www.kakao.com": { url: "https://www.kakao.com/", openedAt: "2026-02-01T00:00:00.000Z" },
      "https://www.coupang.com": { url: "https://www.coupang.com/", doneAt: "2026-02-01T00:00:00.000Z" },
      "https://github.com": { url: "https://github.com/", category: "work", doneAt: "2026-02-01T00:00:00.000Z" },
      "https://www.microsoft.com": { url: "https://www.microsoft.com/", doneAt: "2026-02-01T00:00:00.000Z" },
      "https://intranet.corp.example": { url: "https://intranet.corp.example/portal", category: "work", openedAt: "2026-03-01T00:00:00.000Z" },
    }, "n-1": {
      "https://github.com": { url: "https://github.com/login", openedAt: "2026-03-01T00:00:00.000Z" },
    }, "n-2": {
      "https://www.naver.com": { url: "https://www.naver.com/", doneAt: "2026-02-01T00:00:00.000Z" },
    } } }));
    const e = (await x.h.sites()).entries;
    assert.deepEqual(e.default.map((r) => r.key).sort(), ["chrome", "https://intranet.corp.example"]);
    assert.equal(e.default.find((r) => r.key === "chrome").doneAt, "2026-03-01T00:00:00.000Z"); // the Google step keeps its mark
    assert.equal(e.default.find((r) => r.key === "https://intranet.corp.example").category, undefined); // kind dropped
    assert.deepEqual(e["n-1"].map((r) => r.url), ["https://github.com/login"]); // typed with another page: kept
    assert.equal(e["n-2"], undefined); // nothing left for that name
    const file = JSON.parse(readFileSync(x.file, "utf8"));
    assert.equal(file.schema, 3);
    assert.deepEqual(Object.keys(file.profiles).sort(), ["default", "n-1"]);
    assert.doesNotMatch(JSON.stringify(file), /category|naver|kakao|coupang|microsoft|google/);
    // schema 3 is never cleaned: the person can add one of those addresses again, and it stays
    await x.h.open({ sites: ["https://www.naver.com/"] });
    await x.h.mark({ keys: ["https://www.naver.com"], done: true });
    assert.ok((await x.h.sites()).entries.default.some((r) => r.key === "https://www.naver.com" && r.doneAt));
    assert.ok((await x.h.sites()).entries.default.some((r) => r.key === "https://www.naver.com"));
  } finally {
    x.done();
  }
});

test("older files: a file that cannot be rewritten is still cleaned when read", async () => {
  const x = helper();
  try {
    writeFileSync(x.file, JSON.stringify({ schema: 2, profiles: { default: { "https://www.coupang.com": { url: "https://www.coupang.com/", doneAt: "2026-02-01T00:00:00.000Z" }, "https://shop.example": { url: "https://shop.example/" } } } }));
    chmodSync(x.file, 0o400);
    chmodSync(dirname(x.file), 0o500);
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      assert.deepEqual((await x.h.sites()).entries.default.map((r) => r.key), ["https://shop.example"]);
      assert.deepEqual((await x.h.sites()).entries.default.map((r) => r.key), ["https://shop.example"]); // again, same
    }
  } finally {
    chmodSync(dirname(x.file), 0o700);
    x.done();
  }
});

test("older done(): replaces ticks and keeps first dates", async () => {
  const x = helper();
  try {
    await x.h.mark({ profileId: "n-1", keys: ["https://shop.example"], done: true });
    const first = (await x.h.sites()).marks["n-1"]["https://shop.example"];
    const again = await x.h.done({ profileId: "n-1", marked: ["https://shop.example", "chrome"] });
    assert.equal(again.marks["https://shop.example"], first); // first date kept
    assert.deepEqual(Object.keys(again.marks).sort(), ["chrome", "https://shop.example"]);
    await x.h.done({ profileId: "n-1", marked: [] });
    assert.deepEqual((await x.h.sites()).marks, {});
  } finally {
    x.done();
  }
});

test("CLI commands answer with one JSON line; bad input exits 2", async () => {
  const x = helper();
  try {
    const cmds = loginCommands(x.h, async () => [{ id: "default", isDefault: true }]);
    let out = "";
    let err = "";
    const io = { stdout: (t) => (out += t), stderr: (t) => (err += t) };
    assert.equal(await cmds["login.sites"]({}, io), 0);
    const listed = JSON.parse(out);
    assert.deepEqual(listed.account, CHROME_ACCOUNT);
    assert.equal(listed.categories, undefined); // no kinds of sites
    assert.equal(listed.sites, undefined); // no list of named sites
    assert.deepEqual(listed.profiles, [{ id: "default", isDefault: true }]);
    out = "";
    assert.equal(await cmds["login.open"]({ sites: [{ site: "shop.example" }] }, io), 0);
    assert.equal(JSON.parse(out).opened[0].key, "https://shop.example");
    out = "";
    assert.equal(await cmds["login.mark"]({ keys: ["https://shop.example"] }, io), 0);
    assert.ok(JSON.parse(out).entries[0].doneAt);
    assert.equal(await cmds["login.open"]({ sites: ["ftp://x"] }, io), 2);
    assert.match(err, /http\(s\)/);
  } finally {
    x.done();
  }
});
