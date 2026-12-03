/**
 * Bar asks, engine side: ghost approval, popups line, waiting window (BarAsks), the bar.poll fields and the host API calls.
 * Run: npm test -w @wwt/daemon -- --test-name-pattern="bar asks"
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CONFIRM_READY_MS, HOSTAPI_ERROR } from "@wwt/protocol";
import { BarAsks, CONFIRM_FACTS_EXPR, barFeaturesFromEnv } from "../dist/hostapi/bar-asks.js";
import { setupHostApi, tick } from "./hostapi-helpers.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const REQ = { id: "c1", site: "shop.test", action: "click", target: 'button "결제하기"', reason: "word 결제", targetId: "T1", targetRole: "button", targetName: "결제하기", point: { x: 100, y: 200 } };

function asks(features, extra = {}) {
  const rings = [];
  let present = true;
  const a = new BarAsks({
    features,
    present: () => present,
    tab: (t) => (t === "T1" ? { spaceId: 7, windowId: 3, url: "https://shop.test/pay" } : t === "T2" ? { spaceId: 7, windowId: 4, url: "https://shop.test/a" } : undefined),
    facts: async () => ({ site: "디투 스토어", rect: { x: 90, y: 190, width: 80, height: 30 }, values: [{ kind: "amount", text: "₩48,000" }, { kind: "card", text: "1234" }] }),
    ring: async (t, r) => void rings.push([t, r ?? null]),
    ...extra,
  });
  return { a, rings, setPresent: (v) => (present = v) };
}

test("bar asks: off by default: env, confirmer is the extension's window, no fields, calls refused", async () => {
  assert.deepEqual(barFeaturesFromEnv({}), { confirm: false, popups: false, waiting: false });
  assert.deepEqual(barFeaturesFromEnv({ WWT_BAR_CONFIRM: "1", WWT_BAR_POPUPS: "on", WWT_BAR_WAITING: "0" }), { confirm: true, popups: true, waiting: false });
  const fallback = { ask: async () => "approve" };
  const { a } = asks({});
  assert.equal(a.confirmer(fallback), fallback, "the extension's confirmer, unchanged");
  assert.equal(a.confirmer(undefined), undefined, "no window: the guard denies, as before");
  a.noteLayers("T1", { url: "https://shop.test/", layers: [{ kind: "popup", title: "이벤트", tag: "<div>" }] });
  a.noteLayers("T1", { url: "https://shop.test/", layers: [] });
  assert.equal(a.popupsOf(7), undefined);
  assert.equal(a.waitingOf({ id: 7, ownership: "agentDelegatedToUser", activeTargetId: "T2", handOff: { message: "로그인" } }, [{ windowId: 3, tabs: [{ targetId: "T1" }] }, { windowId: 4, tabs: [{ targetId: "T2" }] }]), undefined);
  assert.throws(() => a.answer(7, "x", "approve"), /off/);
});

test("bar asks: ghost approval: asked on the bar, never approved early, wrong id refused, approve works in the window", async () => {
  const { a, rings } = asks({ confirm: true });
  const ext = { calls: 0, ask: async () => (ext.calls++, "deny") };
  const c = a.confirmer(ext);
  const p = c.ask(REQ, 60_000);
  await tick(5);
  const q = a.confirmOf(7);
  assert.ok(q, "the question is in bar.poll");
  assert.equal(ext.calls, 0, "not the extension's window");
  assert.deepEqual(q.target, { name: "결제하기", role: "button" });
  assert.equal(q.site, "디투 스토어");
  assert.deepEqual(q.values, [{ kind: "amount", text: "₩48,000" }, { kind: "card", text: "1234" }]);
  assert.equal(q.irreversible, true);
  assert.equal(q.readyAt - q.askedAt, CONFIRM_READY_MS);
  assert.equal(q.expiresAt - q.askedAt, 60_000);
  assert.deepEqual(rings[0], ["T1", { x: 90, y: 190, width: 80, height: 30 }], "ring around the control");
  assert.throws(() => a.answer(7, q.id, "approve"), /too early/);
  assert.throws(() => a.answer(7, "other", "approve"), /no open question/);
  assert.throws(() => a.answer(8, q.id, "approve"), /no open question/);
  await sleep(CONFIRM_READY_MS + 20);
  assert.equal(a.answer(7, q.id, "approve"), "approve");
  assert.equal(await p, "approve");
  assert.equal(a.confirmOf(7), undefined);
  assert.deepEqual(rings.at(-1), ["T1", null], "ring removed");
  assert.throws(() => a.answer(7, q.id, "approve"), /no open question/, "answered once only");
});

test("bar asks: ghost approval: cancel at any time; no answer = cancelled by the engine at expiresAt (bar or not)", async () => {
  const { a, setPresent } = asks({ confirm: true });
  const c = a.confirmer(undefined);
  let p = c.ask(REQ, 60_000);
  await tick(5);
  assert.equal(a.answer(7, a.confirmOf(7).id, "cancel"), "cancel");
  assert.equal(await p, "deny");
  // the bar went away while asking: the engine still cancels by itself
  p = c.ask(REQ, 1000);
  await tick(5);
  setPresent(false);
  const t0 = Date.now();
  assert.equal(await p, "timeout");
  assert.ok(Date.now() - t0 >= 900 && Date.now() - t0 < 1500);
  assert.equal(a.confirmOf(7), undefined);
  // without a bar app: the extension's window (or deny without one)
  const ext = { ask: async () => "approve" };
  assert.equal(await a.confirmer(ext).ask(REQ, 60_000), "approve");
  assert.equal(await a.confirmer(undefined).ask(REQ, 60_000), "deny");
});

test("bar asks: ghost approval: one question per space; a second goes to the extension's window; person takes control cancels", async () => {
  const { a } = asks({ confirm: true });
  const ext = { calls: 0, ask: async () => (ext.calls++, "deny") };
  const c = a.confirmer(ext);
  const p = c.ask(REQ, 60_000);
  await tick(5);
  assert.equal(await c.ask({ ...REQ, targetId: "T2" }, 60_000), "deny");
  assert.equal(ext.calls, 1);
  a.cancel(7);
  assert.equal(await p, "deny");
});

test("bar asks: popups line: layers (same read as page.layers) gone between two reads were closed by the agent; backdrops not counted; merged per site; off per site, kept on disk", () => {
  const dir = mkdtempSync(join(tmpdir(), "wwt-g206-"));
  try {
    const file = join(dir, "bar-popups-off.json");
    const { a } = asks({ popups: true }, { offFile: file });
    const L = (t, tag) => ({ kind: "popup", title: t, tag });
    a.noteLayers("T1", { url: "https://shop.test/", layers: [L("오늘만 쿠폰", '<div id="evt">'), L("앱 설치", '<div id="app">'), { kind: "backdrop", title: "", tag: "<div>" }] });
    assert.equal(a.popupsOf(7), undefined, "first read: nothing closed yet");
    a.noteLayers("T1", { url: "https://shop.test/", layers: [L("앱 설치", '<div id="app">'), { kind: "backdrop", title: "", tag: "<div>" }] });
    a.noteLayers("T1", { url: "https://shop.test/", layers: [] });
    const p = a.popupsOf(7);
    assert.equal(p.closed, 2);
    assert.deepEqual(p.names, ["오늘만 쿠폰", "앱 설치"]);
    assert.equal(p.site, "shop.test");
    assert.equal(p.off, false);
    assert.deepEqual(a.popupsOff("shop.test", true), { site: "shop.test", off: true });
    assert.equal(a.popupsOf(7), undefined);
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { sites: ["shop.test"] });
    const again = asks({ popups: true }, { offFile: file }).a;
    assert.deepEqual(again.offSites(), ["shop.test"], "remembered");
    again.noteLayers("T1", { url: "https://shop.test/", layers: [{ kind: "popup", title: "x", tag: "<div>" }] });
    again.noteLayers("T1", { url: "https://shop.test/", layers: [] });
    assert.equal(again.popupsOf(7), undefined, "off for that site");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bar asks: waiting: another window of the space waits (hand-off, sign-in, the open question); one window = nothing", async () => {
  const { a } = asks({ waiting: true, confirm: true });
  const wins = [{ windowId: 3, tabs: [{ targetId: "T1" }] }, { windowId: 4, tabs: [{ targetId: "T2" }] }];
  assert.deepEqual(a.waitingOf({ id: 7, ownership: "agentDelegatedToUser", activeTargetId: "T2", handOff: { message: "포털 로그인", url: "https://nid.portal.example/nidlogin.login" } }, wins), { windowId: 4, what: "포털 로그인", reason: "signIn" });
  assert.deepEqual(a.waitingOf({ id: 7, ownership: "agentDelegatedToUser", activeTargetId: "T2", handOff: { message: "주소를 골라 주세요" } }, wins), { windowId: 4, what: "주소를 골라 주세요", reason: "handOff" });
  assert.equal(a.waitingOf({ id: 7, ownership: "agentDelegatedToUser", activeTargetId: "T2", handOff: { message: "x" } }, [wins[0]]), undefined);
  assert.equal(a.waitingOf({ id: 7, ownership: "agent" }, wins), undefined);
  const p = a.confirmer(undefined).ask(REQ, 60_000);
  await tick(5);
  assert.deepEqual(a.waitingOf({ id: 7, ownership: "agent" }, wins), { windowId: 3, what: "결제하기", reason: "confirm" });
  a.cancel(7);
  await p;
});

test("bar asks: the page read: a fixed read-only source, numbers inserted as JSON", () => {
  const src = CONFIRM_FACTS_EXPR(10, 20);
  new Function(`return ${src}`);
  assert.doesNotMatch(src, /\.value\b|\.click\(|setAttribute|innerHTML\s*=|fetch\(/, "never a field's value, never writes");
  assert.ok(src.includes("elementFromPoint(10, 20)"));
});

test("bar asks: host API: bar.poll unchanged when off; bar.confirm / bar.popupsOff / bar.focusWindow", async () => {
  // off (default): no new fields, the calls say "not available"
  let env = await setupHostApi();
  let poll = await env.conn.ok("bar.poll", {});
  const s0 = poll.spaces.find((s) => s.id === env.space.id);
  assert.ok(s0 && !("confirm" in s0) && !("popups" in s0) && !("waiting" in s0), "same as before");
  assert.equal((await env.conn.call("bar.confirm", { spaceId: env.space.id, id: "x", answer: "approve" })).error.code, HOSTAPI_ERROR.NOT_AVAILABLE);
  assert.equal((await env.conn.call("bar.popupsOff", { spaceId: env.space.id, site: "a.test", off: true })).error.code, HOSTAPI_ERROR.NOT_AVAILABLE);
  assert.equal((await env.conn.call("bar.focusWindow", { spaceId: env.space.id, windowId: 999 })).error.code, HOSTAPI_ERROR.INVALID_PARAMS, "a window of another space is refused");
  await env.service.dispose();

  // on: the question shows in bar.poll and is answered through the host API
  let targetId;
  const a = new BarAsks({ features: { confirm: true, popups: true }, present: () => true, tab: (t) => (t === targetId ? { spaceId: env.space.id, windowId: 1 } : undefined) });
  env = await setupHostApi({ service: { asks: a } });
  targetId = (await env.sdk.listTabs()).tabs[0].targetId;
  const p = a.confirmer(undefined).ask({ ...REQ, targetId, point: undefined }, 60_000);
  await tick(5);
  poll = await env.conn.ok("bar.poll", {});
  const q = poll.spaces.find((s) => s.id === env.space.id).confirm;
  assert.equal(q.target.name, "결제하기");
  assert.equal((await env.conn.call("bar.confirm", { spaceId: env.space.id, id: q.id, answer: "maybe" })).error.code, HOSTAPI_ERROR.INVALID_PARAMS);
  assert.equal((await env.conn.call("bar.confirm", { spaceId: env.space.id, id: q.id, answer: "approve" })).error.code, HOSTAPI_ERROR.INVALID_PARAMS, "too early");
  await sleep(CONFIRM_READY_MS + 20);
  assert.deepEqual(await env.conn.ok("bar.confirm", { spaceId: env.space.id, id: q.id, answer: "approve", bar: true }), { answer: "approve" });
  assert.equal(await p, "approve");
  assert.deepEqual(await env.conn.ok("bar.popupsOff", { spaceId: env.space.id, site: "Shop.Test", off: true }), { site: "shop.test", off: true });
  assert.equal((await env.conn.call("bar.popupsOff", { spaceId: env.space.id, site: "a b", off: true })).error.code, HOSTAPI_ERROR.INVALID_PARAMS);
  await env.service.dispose();
});

test("daemon option snapshotDelta: off by default, WWT_SNAPSHOT_DELTA=1 turns it on", async () => {
  const { readDaemonConfig } = await import("../dist/compose/config.js");
  assert.equal(readDaemonConfig([], {}).snapshotDelta, undefined);
  assert.equal(readDaemonConfig([], { WWT_SNAPSHOT_DELTA: "1" }).snapshotDelta, true);
});
