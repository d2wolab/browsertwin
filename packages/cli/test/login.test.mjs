import test from "node:test";
import assert from "node:assert/strict";

import { entryLine, isYes, parseLoginSetupArgs, parsePicks, runLoginSetup, setupLang, shortDate, siteName, wantsChromeAccountFlow } from "../dist/login.js";

const KEPT = [
  { key: "https://shop.example", url: "https://shop.example/", openedAt: "2026-11-20T03:00:00.000Z", doneAt: "2026-11-20T03:00:00.000Z", recheck: false },
  { key: "http://intranet.corp.example", url: "http://intranet.corp.example/portal", doneAt: "2026-09-01T00:00:00.000Z", recheck: true },
];
const SITES = { entries: { default: KEPT }, marks: {}, recheckDays: 30, profiles: [{ id: "default", isDefault: true }] };

/** Fake terminal + daemon: answers in order, records the daemon calls. */
function fakeIo({ answers = [], tty = true, sites = SITES, openFails = false } = {}) {
  const calls = [];
  const asked = [];
  let out = "";
  let err = "";
  const io = {
    stdout: (t) => (out += t),
    stderr: (t) => (err += t),
    stdinIsTTY: tty,
    platform: { platform: "darwin", homedir: "/nonexistent", username: "x", env: { LANG: "en_US.UTF-8", WWT_DATA_ROOT: "/nonexistent" } },
    ask: async (q) => (asked.push(q), answers.shift() ?? ""),
    call: async (name, args) => {
      calls.push([name, args]);
      if (name === "login.sites") return { code: 0, out: JSON.stringify(sites) + "\n", err: "" };
      if (name === "login.open") {
        if (openFails) return { code: 2, out: "", err: "error: not an http(s) address: x\n" };
        const key = (s) => (/^https?:/.test(s) ? new URL(s).origin : s.includes(".") ? new URL(`https://${s}`).origin : s);
        return { code: 0, out: JSON.stringify({ profileId: args.profileId ?? "default", spaceId: 3, opened: args.sites.map((s) => ({ key: key(s), url: s })) }) + "\n", err: "" };
      }
      if (name === "login.mark") return { code: 0, out: JSON.stringify({ profileId: args.profileId, entries: [] }) + "\n", err: "" };
      if (name === "login.forget") return { code: 0, out: JSON.stringify({ profileId: args.profileId ?? "default", entries: KEPT.filter((e) => !args.keys.some((k) => e.key === new URL(/^https?:/.test(k) ? k : `https://${k}`).origin)) }) + "\n", err: "" };
      return { code: 1, out: "", err: "unknown" };
    },
  };
  return { io, calls, asked, out: () => out, err: () => err };
}

test("setup options: chrome account flow, sites, bad input", () => {
  assert.equal(wantsChromeAccountFlow(["--chrome-account"]), true);
  assert.equal(wantsChromeAccountFlow(["--retention", "keep"]), true);
  assert.equal(wantsChromeAccountFlow(["--sites", "shop.example"]), false);
  assert.equal(parseLoginSetupArgs(["--list"]).list, true);
  assert.deepEqual(parseLoginSetupArgs(["--forget", "shop.example, b.example"]).forget, ["shop.example", "b.example"]);
  assert.match(parseLoginSetupArgs(["--forget"]), /--forget needs/);
  assert.deepEqual(parseLoginSetupArgs(["--sites", "shop.example, https://a.example/login", "--profile", "운영자", "--no-wait", "--lang", "ko-KR"]), {
    wait: false,
    account: false,
    sites: ["shop.example", "https://a.example/login"],
    profile: "운영자",
    lang: "ko",
  });
  assert.equal(parseLoginSetupArgs(["--google-account"]).account, true);
  assert.match(parseLoginSetupArgs(["--sites"]), /--sites needs/);
  assert.match(parseLoginSetupArgs(["--what"]), /unknown option/);
  assert.match(parseLoginSetupArgs(["--lang", "xx"]), /--lang/);
});

test("picks: numbers point into the list, addresses pass through, out of range is refused", () => {
  assert.deepEqual(parsePicks("1, 2 https://x.example/login", ["chrome", "https://a.example/"]), ["chrome", "https://a.example/", "https://x.example/login"]);
  assert.equal(parsePicks("3", ["chrome", "https://a.example/"]), undefined);
  assert.deepEqual(parsePicks("", ["chrome"]), []);
});

test("the person's sites: one line with name, dates, \"marked\" (never \"signed in\") and \"check again\"", () => {
  assert.equal(shortDate("bad"), "");
  assert.match(shortDate("2026-11-20T03:00:00.000Z"), /^2026-11-2[01]$/);
  assert.match(entryLine("en", KEPT[0]), /^shop\.example · opened 2026-11-2\d · marked 2026-11-2\d$/);
  assert.match(entryLine("en", KEPT[1]), /^intranet\.corp\.example · not opened yet · marked 2026-0[89]-\d\d  ⟳ Check again \(over 30 days\)$/);
  assert.match(entryLine("ko", KEPT[0]), /^shop\.example · 2026-11-2\d에 열어 봄 · 2026-11-2\d에 표시함$/);
  assert.doesNotMatch(entryLine("en", KEPT[0]) + entryLine("ko", KEPT[0]), /signed in|로그인함/i);
});

test("language: --lang, then WWT_UI_LANG, then the locale, else English; site names", () => {
  const p = (env) => ({ platform: "darwin", homedir: "/nonexistent", username: "x", env: { WWT_DATA_ROOT: "/nonexistent", ...env } });
  assert.equal(setupLang("ja", p({ WWT_UI_LANG: "ko" })), "ja");
  assert.equal(setupLang(undefined, p({ WWT_UI_LANG: "ko", LANG: "de_DE.UTF-8" })), "ko");
  assert.equal(setupLang(undefined, p({ LANG: "de_DE.UTF-8" })), "de");
  assert.equal(setupLang(undefined, p({})), "en");
  assert.equal(siteName("en", "naver"), "naver"); // no names of sites any more
  assert.equal(siteName("en", "chrome"), "Google account (Chrome)");
  assert.equal(siteName("en", "https://shop.example"), "shop.example");
});

test("terminal flow: one name → no name question; the person's sites by number, no named or example sites; Enter = none marked", async () => {
  const f = fakeIo({ answers: ["", "1,b.example/start", "", ""] });
  assert.equal(await runLoginSetup([], f.io), 0);
  assert.deepEqual(f.calls.map((c) => c[0]), ["login.sites", "login.open"]); // Enter at the mark question marks nothing
  assert.deepEqual(f.calls[1][1], { sites: ["https://shop.example/", "b.example/start"] }); // a kept site opens its page
  assert.match(f.out(), /never read or stored\.\nNothing is typed for you or sent anywhere\./, "the CLI prints the full privacy note (short + .more)");
  assert.match(f.out(), /Add the sites you use, then sign in\.\nThe agent uses its own Chrome profile, separate from yours\. Signing in is optional\./);
  assert.match(f.out(), /Signs in to Google and fills saved passwords\nOther sites need their own sign-in\./);
  assert.match(f.out(), /Sign in to Chrome with Google\n/); // the one step offered; Enter skips it
  assert.match(f.out(), /Your sites:\n  1\) shop\.example · opened/);
  assert.match(f.out(), /2\) intranet\.corp\.example · not opened yet · marked .*Check again/);
  assert.match(f.out(), /Add another address: .*Intranet addresses work too/);
  assert.doesNotMatch(f.out(), /e\.g\.|Shopping|Naver|Kakao|Coupang/);
  assert.match(f.out(), /Opened 2 pages/);
  assert.match(f.asked.join("\n"), /your word; nothing is checked.*Enter = none/);
  assert.doesNotMatch(f.out(), /windows the agent uses/);
  // numbers at the mark question mark only those
  const g = fakeIo({ answers: ["", "1", "", "1"] });
  assert.equal(await runLoginSetup([], g.io), 0);
  assert.deepEqual(g.calls[2], ["login.mark", { profileId: "default", keys: ["https://shop.example"], done: true }]);
});

test("terminal flow: no kept sites → asks for addresses; --list prints the kept sites without questions", async () => {
  const f = fakeIo({ sites: { ...SITES, entries: {} }, answers: ["", "", "shop.example.com", "", "-"] });
  assert.equal(await runLoginSetup([], f.io), 0);
  assert.equal(f.calls[1][1].sites[0], "shop.example.com");
  assert.match(f.asked.join("\n"), /Addresses of sites to open/);
  // with nothing kept the screen offers the Google step and "Add another address" only: no site is named
  assert.match(f.out(), /Sign in to Chrome with Google/);
  assert.match(f.out(), /Add another address/);
  assert.doesNotMatch(f.out(), /Google account \(Chrome\)|Naver|Kakao|Coupang|GitHub|Microsoft|e\.g\./i);
  const g = fakeIo({ tty: false });
  assert.equal(await runLoginSetup(["--list"], g.io), 0);
  assert.deepEqual(g.calls.map((c) => c[0]), ["login.sites"]);
  assert.match(g.out(), /^Your sites:\n  shop\.example · opened/);
  const h = fakeIo({ tty: false, sites: { ...SITES, entries: {} } });
  assert.equal(await runLoginSetup(["--list", "--lang", "ko"], h.io), 0);
  assert.match(h.out(), /아직 사이트가 없어요/);
});

test("Google account step: opt-in only; yes shows the warning and opens the Chrome account page first", async () => {
  assert.equal(isYes(""), false);
  assert.equal(isYes("n"), false);
  for (const y of ["y", "Y", "yes", "예", "はい", "是", "oui", "ja", "sí", "ใช่"]) assert.equal(isYes(y), true, y);
  const f = fakeIo({ answers: ["y", "2", "", ""] });
  assert.equal(await runLoginSetup([], f.io), 0);
  assert.deepEqual(f.calls[1][1], { sites: ["chrome", "http://intranet.corp.example/portal"] });
  assert.match(f.out(), /Saved passwords will also fill in agent windows/);
  // yes and no sites: only the account page
  const g = fakeIo({ answers: ["y", "", "", ""] });
  assert.equal(await runLoginSetup([], g.io), 0);
  assert.deepEqual(g.calls[1][1], { sites: ["chrome"] });
  // no terminal: --google-account alone is enough
  const h = fakeIo({ tty: false });
  assert.equal(await runLoginSetup(["--google-account", "--lang", "ko"], h.io), 0);
  assert.deepEqual(h.calls[1][1], { sites: ["chrome"] });
  assert.match(h.out(), /에이전트 창에서도 저장된 비밀번호가 채워져요/);
});

test("login prompts: no doubled or trailing double spaces in any of the 12 languages", async () => {
  const { UI_STRINGS } = await import("@wwt/protocol/i18n");
  const bad = [];
  for (const [lang, table] of Object.entries(UI_STRINGS)) for (const [k, v] of Object.entries(table)) if (typeof v === "string" && /  /.test(v)) bad.push(`${lang} ${k}`);
  assert.deepEqual(bad, []);
});

test("terminal flow: several names → asks which; the person marks only some; only those get a new date", async () => {
  const sites = { ...SITES, entries: { "n-1": [KEPT[1]] }, profiles: [{ id: "default", isDefault: true, role: "사용자" }, { id: "n-1", isDefault: false, role: "관리자" }] };
  const f = fakeIo({ sites, answers: ["2", "", "1, https://a.example", "", "2"] });
  assert.equal(await runLoginSetup([], f.io), 0);
  assert.equal(f.calls[1][1].profileId, "n-1");
  assert.deepEqual(f.calls[1][1].sites, ["http://intranet.corp.example/portal", "https://a.example"]);
  assert.deepEqual(f.calls[2][1], { profileId: "n-1", keys: ["https://a.example"], done: true });
  assert.match(f.out(), /관리자 \(n-1\)/);
});

test("no terminal: --sites needed; with --sites it opens and does not wait", async () => {
  const f = fakeIo({ tty: false });
  assert.equal(await runLoginSetup([], f.io), 2);
  assert.match(f.err(), /--sites/);
  const g = fakeIo({ tty: false });
  assert.equal(await runLoginSetup(["--sites", "shop.example"], g.io), 0);
  assert.deepEqual(g.calls.map((c) => c[0]), ["login.sites", "login.open"]);
});

test("--profile by name; unknown name is refused; daemon refusal is passed on", async () => {
  const sites = { ...SITES, profiles: [{ id: "default", isDefault: true }, { id: "n-2", isDefault: false, role: "운영자" }] };
  // (several names, no terminal: --profile picks one, no question)
  const f = fakeIo({ sites, tty: false });
  assert.equal(await runLoginSetup(["--profile", "운영자", "--sites", "shop.example"], f.io), 0);
  assert.equal(f.calls[1][1].profileId, "n-2");
  const g = fakeIo({ sites, tty: false });
  assert.equal(await runLoginSetup(["--profile", "없음", "--sites", "shop.example"], g.io), 2);
  const h = fakeIo({ tty: false, openFails: true });
  assert.equal(await runLoginSetup(["--sites", "x"], h.io), 2);
  assert.match(h.err(), /not an http/);
});

test("--forget removes sites from the person's list without questions and prints what is left", async () => {
  const f = fakeIo({ tty: false });
  assert.equal(await runLoginSetup(["--forget", "shop.example"], f.io), 0);
  assert.deepEqual(f.calls.map((c) => c[0]), ["login.sites", "login.forget"]);
  assert.deepEqual(f.calls[1][1], { keys: ["shop.example"] });
  assert.match(f.out(), /^Your sites:\n  intranet\.corp\.example/);
  assert.doesNotMatch(f.out(), /shop\.example/);
});
