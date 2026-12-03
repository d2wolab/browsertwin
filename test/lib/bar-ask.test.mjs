// The ghost approval on the bar (apps/menubar/ui/bar-ask.js): the ghost approval's state and words, the closed pop-ups line,
// "go to that window".
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const read = (p) => readFileSync(new URL(`../../${p}`, import.meta.url), "utf8");
const box = {};
vm.runInNewContext(read("apps/menubar/ui/bar-ask.js"), { globalThis: box });
const A = box.WWT_BAR_ASK;
const en = JSON.parse(read("i18n/en.json"));
const t = (k, v = {}) => (en[k] ?? k).replace(/\{(\w+)\}/g, (m, x) => (v[x] !== undefined ? String(v[x]) : m));
const plain = (x) => JSON.parse(JSON.stringify(x));

const ask = { id: "q1", action: "click", target: { name: "Pay now", role: "button" }, site: "Example Store", values: [{ kind: "amount", text: "₩48,000" }, { kind: "card", text: "•••• 1234" }], irreversible: true, askedAt: 1000, readyAt: 1300, expiresAt: 61_000 };

test("the question shows from askedAt, approve only from readyAt, gone at expiresAt or once answered", () => {
  const none = new Map();
  assert.deepEqual(plain(A.askState(ask, 1100, none)), { id: "q1", ready: false, left: 59_900, total: 60_000, readyIn: 200 });
  assert.equal(A.askState(ask, 1300, none).ready, true);
  assert.equal(A.askState(ask, 61_000, none), null, "the minute is over");
  assert.equal(A.askState(ask, 2000, new Map([["q1", "cancel"]])), null, "answered here");
  assert.equal(A.askState(undefined, 2000, none), null);
  assert.equal(A.askState({ id: "x" }, 2000, none), null, "no target: nothing to ask");
  // missing times: 0.3 s and 1 minute from now
  const st = A.askState({ id: "y", target: { name: "Go" } }, 5000, none);
  assert.equal(st.ready, false);
  assert.equal(st.left, 60_000);
});

test("words: the action's question, where and the hidden values, what stays after", () => {
  assert.equal(A.askQuestion(ask, t), "Press the 'Pay now' button?");
  assert.equal(A.askQuestion({ ...ask, action: "submit" }, t), "Send the 'Pay now' form?");
  assert.equal(A.askQuestion({ ...ask, action: "weird" }, t), "Go ahead with 'Pay now'?");
  assert.equal(A.askValues(ask, t), "Example Store · ₩48,000 · card ending 1234", "a card shows only its last 4");
  assert.equal(A.askAfter(ask, "approve", t), "Approved 'Pay now'");
  assert.equal(A.askAfter(ask, "cancel", t), "Cancelled 'Pay now'");
  assert.equal(A.askAfter(ask, "expired", t), "'Pay now' cancelled: no answer in time");
});

test("closed pop-ups become one action line; at most three short names", () => {
  assert.equal(A.popupsEntry(undefined), null);
  assert.equal(A.popupsEntry({ closed: 0 }), null);
  const e = plain(A.popupsEntry({ at: 5, closed: 4, names: ["a", "b", "c", "d"], site: "shop.example" }));
  assert.deepEqual(e, { t: 5, key: "act.popups", vars: { n: 4, names: "a, b, c", site: "shop.example" } });
  assert.equal(t(e.key, e.vars), "Closed 4 pop-ups · a, b, c");
});

test("another window waiting: only with more than one window", () => {
  assert.equal(A.waitingOf({ windowCount: 1, waiting: { windowId: 7, what: "Sign-in" } }), null);
  assert.deepEqual(plain(A.waitingOf({ windowCount: 2, waiting: { windowId: 7, what: "Sign-in" } })), { windowId: 7, what: "Sign-in", reason: "handOff" });
  assert.equal(A.waitingOf({ windowCount: 2 }), null);
  assert.equal(A.waitingOf({ windowCount: 2, window: { windowId: 7 }, waiting: { windowId: 7, what: "Sign-in" } }), null, "not on the waiting window's own bar");
  assert.equal(A.waitingOf({ windowCount: 2, window: { windowId: 3 }, waiting: { windowId: 7, what: "Sign-in" } }).windowId, 7);
});

test("every ghost-approval word is in all 12 languages", () => {
  const keys = ["bar.approve", "bar.askClick", "bar.askSubmit", "bar.askSelect", "bar.askOther", "bar.askCard", "bar.askNote", "bar.askNoteSoft", "bar.askDone", "bar.askCancelled", "bar.askExpired", "act.popups", "bar.popupsOff", "bar.there", "bar.goThere", "set.barConfirm", "set.barPopups", "set.barWaiting"];
  for (const L of ["ko", "en", "de", "es", "fr", "id", "ja", "pt-BR", "th", "vi", "zh-Hans", "zh-Hant"]) {
    const d = JSON.parse(read(`i18n/${L}.json`));
    for (const k of keys) assert.ok(d[k], `${L} ${k}`);
    for (const k of ["bar.askClick", "bar.askDone"]) assert.ok(d[k].includes("{name}"), `${L} ${k} has {name}`);
  }
});
