/**
 * Activity lines: the bar's history tab says what was acted on — role and name — and never shows secrets.
 * Run: npm test -w @wwt/protocol -- --test-name-pattern="activity"
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { ACTIVITY_KEYS, ACTIVITY_NAME_MAX, ACTIVITY_TEXT_MAX, activityLine, keyLabel, roleKind, shownText, targetName, targetRole } from "../dist/index.js";

const line = (e) => activityLine({ t: 1, result: "ok", ...e });
const kv = (e) => {
  const l = line(e);
  return [l.key, l.vars];
};

// The words as the screens have them: i18n/<lang>.json, `{var}` filled in.
const LANGS = ["en", "ko", "ja", "zh-Hans", "zh-Hant", "es", "de", "fr", "pt-BR", "vi", "th", "id"];
const table = (lang) => JSON.parse(readFileSync(new URL(`../../../i18n/${lang}.json`, import.meta.url), "utf8"));
const ko = table("ko");
const say = (l, words = ko) => words[l.key].replace(/\{(\w+)\}/g, (m, k) => l.vars[k] ?? m);

test("activity: a click says the role and the name", () => {
  assert.deepEqual(kv({ action: "click", target: 'button "조회"' }), ["act.clickButton", { name: "조회" }]);
  assert.deepEqual(kv({ action: "click", target: 'link "공지사항"' }), ["act.clickLink", { name: "공지사항" }]);
  assert.deepEqual(kv({ action: "click", target: 'textbox "검색어"' }), ["act.clickField", { name: "검색어" }]);
  assert.deepEqual(kv({ action: "click", target: 'combobox "지역"' }), ["act.clickList", { name: "지역" }]);
  assert.deepEqual(kv({ action: "click", target: 'checkbox "자동 로그인"' }), ["act.clickCheckbox", { name: "자동 로그인" }]);
  assert.deepEqual(kv({ action: "click", target: 'radio "개인"' }), ["act.clickRadio", { name: "개인" }]);
  assert.deepEqual(kv({ action: "click", target: 'tab "입찰공고"' }), ["act.clickTab", { name: "입찰공고" }]);
  assert.deepEqual(kv({ action: "click", target: 'menuitem "로그아웃"' }), ["act.clickMenu", { name: "로그아웃" }]);
  assert.deepEqual(kv({ action: "click", target: 'option "서울"' }), ["act.clickOption", { name: "서울" }]);
  assert.deepEqual(kv({ action: "click", target: 'clickable "더보기"' }), ["act.clickButton", { name: "더보기" }], "a script-made button is a button");
  assert.deepEqual(kv({ action: "click", target: 'td "x"' }), ["act.click", { name: "x" }], "other elements: the name alone");
  assert.deepEqual(kv({ action: "click", target: "frame of pay.example.com" }), ["act.clickFrame", { site: "pay.example.com" }]);
  assert.deepEqual(kv({ action: "click", target: "frame" }), ["act.clickFrameBare", {}]);
});

test("activity: with no name the role stays ('버튼 누르기'); nothing known says so plainly", () => {
  assert.equal(line({ action: "click", target: "button" }).key, "act.clickButtonBare");
  assert.equal(line({ action: "click", target: 'link ""' }).key, "act.clickLinkBare");
  assert.equal(line({ action: "click", target: "textbox" }).key, "act.clickFieldBare");
  assert.equal(line({ action: "click", target: "div" }).key, "act.clickBare");
  assert.equal(line({ action: "click", target: "unknown element" }).key, "act.clickBare");
  assert.equal(line({ action: "click" }).key, "act.clickBare");
  assert.equal(say(line({ action: "click", target: "button" })), "버튼 누르기");
});

test("activity: Korean lines read as the user asked", () => {
  const lines = [
    { action: "click", target: 'button "조회"' },
    { action: "click", target: 'link "공지사항"' },
    { action: "type", target: 'textbox "검색어"', text: "LMS" },
    { action: "press", target: 'textbox "검색어"', text: "Enter" },
    { action: "select", target: 'combobox "지역"', text: "서울" },
    { action: "navigate", site: "www.shop.example" },
    { action: "open", site: "shop.example" },
    { action: "scroll", text: "down" },
    { action: "history", text: "back" },
    { action: "reload" },
    { action: "type", target: 'textbox "비밀번호"', text: "•••(9)" },
  ].map((e) => say(line(e)));
  assert.deepEqual(lines, [
    "'조회' 버튼 누르기",
    "'공지사항' 링크 누르기",
    "'검색어' 입력칸에 'LMS' 입력",
    "'검색어' 입력칸에서 Enter 키 누르기",
    "'지역' 목록에서 '서울' 고르기",
    "'shop.example' 열기",
    "새 탭에서 'shop.example' 열기",
    "아래로 스크롤",
    "이전 페이지로 가기",
    "페이지 새로 고침",
    "'비밀번호' 칸에 비밀번호 입력",
  ]);
});

test("activity: secrets, long text, numbers, tokens, e-mail and personal fields are never shown", () => {
  // secret field: masked by the action log; no length on the line
  const s = line({ action: "type", target: 'textbox "PIN"', text: "•••(6)" });
  assert.equal(s.key, "act.secretIn");
  assert.equal(JSON.stringify(s.vars).includes("6"), false);
  assert.equal(line({ action: "type", text: "•••(6)" }).key, "act.secret");
  // hidden text: the field is still named, the text is not
  for (const text of [
    "a".repeat(ACTIVITY_TEXT_MAX + 1), // long
    "주문 #(12 digits)", // masked number
    "key •••(30) ok", // masked token
    "010-1234", // 5+ digits
    "kim@example.com", // e-mail
    "abc123def456ghi", // token-like
    "  ",
  ]) {
    const l = line({ action: "type", target: 'textbox "메모"', text });
    assert.deepEqual([l.key, l.vars], ["act.type", { name: "메모" }], text);
  }
  for (const field of ["이름", "주소", "휴대전화", "이메일", "Full name", "User ID", "아이디", "생년월일"]) {
    assert.deepEqual(kv({ action: "type", target: `textbox "${field}"`, text: "홍길동" }), ["act.type", { name: field }], field);
  }
  assert.equal(shownText("LMS", "검색어"), "LMS");
  assert.equal(shownText("2024 공고", "검색어"), "2024 공고", "a year is fine");
  assert.equal(shownText("a".repeat(ACTIVITY_TEXT_MAX)), "a".repeat(ACTIVITY_TEXT_MAX));
  // an unnamed field still shows short plain text
  assert.deepEqual(kv({ action: "type", text: "LMS" }), ["act.typeTextBare", { text: "LMS" }]);
  assert.deepEqual(kv({ action: "type" }), ["act.typeBare", {}]);
  // a chosen option follows the same rule
  assert.deepEqual(kv({ action: "select", target: 'combobox "계좌"', text: "#(12 digits)" }), ["act.select", { name: "계좌" }]);
  assert.deepEqual(kv({ action: "select", text: "서울" }), ["act.selectOptionBare", { option: "서울" }]);
  assert.deepEqual(kv({ action: "select" }), ["act.selectBare", {}]);
});

test("activity: names are cut to 40 characters; quotes inside a name survive", () => {
  assert.equal(ACTIVITY_NAME_MAX, 40);
  const long = targetName(`button "${"가".repeat(80)}"`);
  assert.equal([...long].length, 40);
  assert.ok(long.endsWith("…"));
  assert.equal([...line({ action: "click", target: `link "${"x".repeat(60)}"` }).vars.name].length, 40);
  assert.equal(targetName('button "Say "hi" now"'), 'Say "hi" now');
  assert.equal(targetName('button "  a \n b "'), "a b");
  assert.equal(targetName(undefined), "");
  assert.equal(targetRole('button "x"'), "button");
  assert.equal(targetRole("frame of a.test"), "frame");
  assert.equal(targetRole("2 file(s)"), "");
  assert.equal(roleKind("searchbox"), "field");
  assert.equal(roleKind("SELECT"), "list");
  assert.equal(roleKind("span"), "item");
});

test("activity: keys, scroll, history, other actions", () => {
  assert.equal(keyLabel("ArrowDown"), "↓");
  assert.equal(keyLabel("Control+a"), "Ctrl+A");
  assert.equal(keyLabel(" "), "Space");
  assert.equal(keyLabel("Enter"), "Enter");
  assert.deepEqual(kv({ action: "press", text: "Escape" }), ["act.press", { key: "Esc" }]);
  assert.equal(line({ action: "scroll", text: "up" }).key, "act.scrollUp");
  assert.equal(line({ action: "scroll", text: "side" }).key, "act.scrollSide");
  assert.equal(line({ action: "history", text: "forward" }).key, "act.forward");
  assert.equal(line({ action: "history" }).key, "act.history");
  assert.equal(line({ action: "upload", target: 'textbox "첨부파일"' }).key, "act.uploadIn");
  assert.equal(line({ action: "upload", target: "2 file(s)" }).key, "act.upload");
  assert.equal(line({ action: "submit", target: "POST to a.test/x" }).key, "act.submit");
  assert.equal(line({ action: "request", target: "POST to a.test/x" }).key, "act.request");
  assert.deepEqual(kv({ action: "rules" }), ["act.other", { action: "rules" }]);
  assert.equal(line({ action: "navigate" }).key, "act.openBare");
  assert.equal(line({ action: "open" }).key, "act.openTabBare");
});

test("activity: every key exists in all 12 languages with the same {placeholders} as English", () => {
  const en = table("en");
  const src = readFileSync(new URL("../src/activity.ts", import.meta.url), "utf8");
  const used = new Set([...ACTIVITY_KEYS, ...[...src.matchAll(/"(act\.[A-Za-z]+)"/g)].map((m) => m[1])]);
  for (const k of used) assert.ok(k.startsWith("act."), k);
  const ph = (s) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join();
  for (const lang of LANGS) {
    const words = table(lang);
    for (const k of used) {
      assert.equal(typeof words[k], "string", `${lang} ${k}`);
      assert.equal(ph(words[k]), ph(en[k]), `${lang} ${k} placeholders`);
    }
  }
  // the bar screen's copy (apps/menubar/ui/i18n.js) has them too
  const w = {};
  new Function("window", readFileSync(new URL("../../../apps/menubar/ui/i18n.js", import.meta.url), "utf8"))(w);
  for (const lang of LANGS) for (const k of used) assert.equal(typeof w.WWT_I18N.strings[lang][k], "string", `menubar ${lang} ${k}`);
});
