import test from "node:test";
import assert from "node:assert/strict";

import { barView, leftSignIn } from "../dist/index.js";

const base = { name: "예약", ownership: "agent", stateText: "" };

test("barView: phases, buttons and the fold-out", () => {
  assert.deepEqual(barView(base), { phase: "working", title: "예약", statusKey: "bar.agent", buttons: ["takeOver", "stop"] });
  assert.equal(barView({ ...base, stateText: "목록 읽는 중" }).detail, "목록 읽는 중");
  assert.equal(barView({ ...base, label: "내 예약" }).title, "내 예약");
  const mine = barView({ ...base, ownership: "agentDelegatedToUser", handOff: { message: "로그인해 주세요" } });
  assert.equal(mine.phase, "yourTurn");
  assert.deepEqual(mine.buttons, ["giveBack", "stop"]);
  assert.deepEqual(mine.panel, { kind: "handoff", message: "로그인해 주세요", leftSignIn: false });
  assert.equal(barView({ ...base, ownership: "agentDelegatedToUser" }).panel, undefined, "taken over by the person: nothing to fold out");
  assert.deepEqual(barView({ ...base, confirm: { text: "결제할까요?" } }).panel, { kind: "confirm", text: "결제할까요?" });
  assert.equal(barView({ ...base, ownership: "user" }).phase, "done");
  assert.equal(barView({ ...base, extension: "missing" }).phase, "disconnected");
  assert.equal(barView({ ...base, daemon: false }).buttons.length, 0);
});

test("leftSignIn: handed over on a sign-in page, now somewhere else", () => {
  assert.equal(leftSignIn({ url: "https://nid.portal.example/nidlogin.login", nowUrl: "https://www.portal.example/" }), true);
  assert.equal(leftSignIn({ url: "https://example.com/login", nowUrl: "https://example.com/login?err=1" }), false);
  assert.equal(leftSignIn({ url: "https://example.com/shop", nowUrl: "https://example.com/home" }), false);
  assert.equal(leftSignIn(undefined), false);
});

test("activityLine: readable lines, secrets never shown, names cut", async () => {
  const { activityLine, targetName } = await import("../dist/index.js");
  assert.deepEqual(activityLine({ t: 1, action: "click", target: 'button "등록"', result: "ok" }), { t: 1, key: "act.clickButton", vars: { name: "등록" }, result: "ok" });
  assert.equal(activityLine({ t: 1, action: "type", target: 'textbox "비밀번호"', text: "•••(8)", result: "ok" }).key, "act.secretIn");
  assert.deepEqual(activityLine({ t: 1, action: "type", target: 'textbox "검색"', text: "hello", result: "ok" }).vars, { name: "검색", text: "hello" }, "short plain text is on the line");
  assert.deepEqual(activityLine({ t: 1, action: "navigate", site: "booking.example", result: "ok" }).vars, { site: "booking.example" });
  assert.equal(activityLine({ t: 1, action: "click", target: "button", result: "blocked" }).key, "act.clickButtonBare");
  assert.equal(activityLine({ t: 1, action: "click", target: 'link "x"', result: "weird" }).result, "ok");
  assert.equal([...targetName(`link "${"가".repeat(80)}"`)].length, 40);
});

test("every act.* key activityLine makes exists in i18n/en.json", async () => {
  const { readFileSync } = await import("node:fs");
  const en = JSON.parse(readFileSync(new URL("../../../i18n/en.json", import.meta.url), "utf8"));
  const src = readFileSync(new URL("../src/activity.ts", import.meta.url), "utf8");
  for (const [, k] of src.matchAll(/"(act\.[A-Za-z]+)"/g)) assert.ok(en[k], k);
  for (const k of ["act.blocked", "act.waiting", "bar.messages", "bar.log", "bar.me", "bar.noMessages", "bar.noLog"]) assert.ok(en[k], k);
});

test("barView: a space over two windows — each bar shows its tabs; the window without the agent's tab says so", () => {
  const two = { ...base, windowCount: 2 };
  const here = barView({ ...two, windowTabs: [{ targetId: "a", agent: true }, { targetId: "b", agent: false }] });
  assert.equal(here.statusKey, "bar.agent");
  assert.equal(here.tabsHere, 2);
  const there = barView({ ...two, stateText: "목록 읽는 중", windowTabs: [{ targetId: "c", agent: false }] });
  assert.equal(there.statusKey, "bar.elsewhere");
  assert.equal(there.detail, undefined);
  assert.deepEqual(there.buttons, ["takeOver", "stop"], "control is the space's, from any of its bars");
  assert.equal(barView({ ...base, windowCount: 1, windowTabs: [] }).tabsHere, undefined);
});

test("barView: the bar's second line is the progress line's first phrase, about 20 characters; the whole line stays", () => {
  const long = "미용실 예약 페이지에서 금요일 3시 빈 자리를 찾고 있어요";
  const v = barView({ ...base, stateText: long });
  assert.equal(v.detail, "미용실 예약 페이지에서 금요일 3시…");
  assert.equal(v.detailFull, long);
  assert.equal(barView({ ...base, stateText: "로그인 확인 - 다음 단계" }).detail, "로그인 확인");
  assert.equal(barView({ ...base, stateText: "Opened the page. Now reading the list" }).detail, "Opened the page.");
  assert.ok(Array.from(barView({ ...base, stateText: "x".repeat(80) }).detail).length <= 20);
});
