/**
 * Smart settle: the daemon's Settler on a fake tab (DOM watch status, network events), and the probe's checks.
 * Run: npm test -w @wwt/daemon -- --test-name-pattern="settle"
 */
import test from "node:test";
import assert from "node:assert/strict";

import { DOM_FRAMES_EXPR, DOM_STATUS_EXPR, isTrackingUrl, settleArgs } from "@wwt/protocol";
import { Settler } from "../dist/sdk-host/settle.js";
import { settleOption } from "../dist/compose/daemon.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A fake tab: `change()` is a DOM change, `request(url, type)` / `respond(id)` network events. */
function fakeTab() {
  const listeners = new Set();
  let version = 0;
  let lastAt = Date.now() - 10_000;
  let contentAt = Date.now() - 10_000;
  const installedAt = Date.now() - 10_000;
  let n = 0;
  const sent = [];
  const tab = {
    sent,
    change(attributeOnly = false) {
      version++;
      lastAt = Date.now();
      if (!attributeOnly) contentAt = lastAt;
    },
    request(url, type = "Fetch") {
      const id = `r${++n}`;
      for (const l of listeners) l({ method: "Network.requestWillBeSent", params: { requestId: id, type, request: { url } } });
      return id;
    },
    respond(id) {
      for (const l of listeners) l({ method: "Network.responseReceived", params: { requestId: id } });
    },
    finish(id) {
      for (const l of listeners) l({ method: "Network.loadingFinished", params: { requestId: id } });
    },
    settler: undefined,
  };
  const session = { sessionId: "S", targetId: "T", send: async (m, p) => (sent.push([m, p]), {}), onEvent: (l) => (listeners.add(l), () => listeners.delete(l)), detach: async () => {} };
  tab.settler = new Settler({
    session: async () => session,
    evaluate: async (_t, expr) => {
      if (expr === DOM_STATUS_EXPR) return { version, idleMs: Date.now() - lastAt, contentIdleMs: Date.now() - contentAt, ageMs: Date.now() - installedAt, hidden: false };
      if (expr === DOM_FRAMES_EXPR) return { version };
      return undefined;
    },
  });
  return tab;
}

const ARGS = { quietMs: 60, capMs: 300, sinceMs: 0 };

test("settle: a quiet page settles after quietMs since the action, not after the cap", async () => {
  const tab = fakeTab();
  await tab.settler.watch("T");
  assert.deepEqual(tab.sent[0], ["Network.enable", { maxTotalBufferSize: 0, maxResourceBufferSize: 0 }]);
  const r = await tab.settler.wait("T", ARGS);
  assert.equal(r.settled, true);
  assert.ok(r.waitedMs >= 55 && r.waitedMs < 150, `waited ${r.waitedMs}`);
});

test("settle: an action long ago settles at once", async () => {
  const tab = fakeTab();
  await tab.settler.watch("T");
  const r = await tab.settler.wait("T", { ...ARGS, sinceMs: 500 });
  assert.equal(r.settled, true);
  assert.ok(r.waitedMs < 30, `waited ${r.waitedMs}`);
});

test("settle: an open request is waited for (up to netCapMs), then the DOM change after it", async () => {
  const tab = fakeTab();
  await tab.settler.watch("T");
  const id = tab.request("http://127.0.0.1/api/search");
  setTimeout(() => {
    tab.respond(id);
    tab.change();
  }, 450);
  const r = await tab.settler.wait("T", { ...ARGS, sinceMs: 5, netCapMs: 1000 });
  assert.equal(r.settled, true, JSON.stringify(r));
  assert.ok(r.waitedMs >= 500, `waited past the response and its change: ${r.waitedMs}`);
});

test("settle: a request that never answers ends at netCapMs, reported as network", async () => {
  const tab = fakeTab();
  await tab.settler.watch("T");
  tab.request("http://127.0.0.1/hang");
  const r = await tab.settler.wait("T", { ...ARGS, sinceMs: 5, netCapMs: 500 });
  assert.equal(r.settled, false);
  assert.equal(r.reason, "network");
  assert.equal(r.pending, 1);
  assert.ok(r.waitedMs >= 490 && r.waitedMs < 650, `waited ${r.waitedMs}`);
});

test("settle: tracking requests, images and per-call hosts are not waited for; requests before the action neither", async () => {
  const tab = fakeTab();
  await tab.settler.watch("T");
  tab.request("http://127.0.0.1/before"); // before the action (sinceMs below)
  await sleep(40);
  tab.request("https://www.google-analytics.com/g/collect?v=2");
  tab.request("http://127.0.0.1/pic.png", "Image");
  tab.request("http://beacon.example.net/b");
  const r = await tab.settler.wait("T", { ...ARGS, sinceMs: 10, ignoreHosts: ["example.net"] });
  assert.equal(r.settled, true, JSON.stringify(r));
  assert.ok(r.waitedMs < 200, `waited ${r.waitedMs}`);
  assert.ok(r.ignored >= 0);
});

test("settle: requests in a chain (request, pause, request) are waited for", async () => {
  const tab = fakeTab();
  await tab.settler.watch("T");
  const a = tab.request("http://127.0.0.1/a");
  setTimeout(() => tab.respond(a), 100);
  setTimeout(() => {
    const b = tab.request("http://127.0.0.1/b");
    setTimeout(() => (tab.respond(b), tab.change()), 150);
  }, 140);
  const r = await tab.settler.wait("T", { ...ARGS, sinceMs: 5, netCapMs: 1000 });
  assert.equal(r.settled, true, JSON.stringify(r));
  assert.ok(r.waitedMs >= 290, `the second request and its change were awaited: ${r.waitedMs}`);
});

test("settle: a page that never stops changing ends at the cap, reported as dom (never early)", async () => {
  const tab = fakeTab();
  await tab.settler.watch("T");
  const timer = setInterval(() => tab.change(), 16);
  try {
    const r = await tab.settler.wait("T", { ...ARGS, sinceMs: 5 });
    assert.equal(r.settled, false);
    assert.equal(r.reason, "dom");
    assert.ok(r.waitedMs >= 295 && r.waitedMs < 400, `waited ${r.waitedMs}`);
  } finally {
    clearInterval(timer);
  }
});

test("settle: a probe that fails answers error at once (the worker then waits the fixed way)", async () => {
  const s = new Settler({ session: async () => Promise.reject(new Error("no session")), evaluate: async () => Promise.reject(new Error("gone")) });
  const r = await s.wait("T", ARGS);
  assert.deepEqual([r.settled, r.reason], [false, "error"]);
});

test("settle arguments: numbers only, checked key by key", () => {
  assert.deepEqual(settleArgs({ quietMs: 60, capMs: 300, sinceMs: 20 }), { quietMs: 60, capMs: 300, sinceMs: 20 });
  assert.deepEqual(settleArgs({ quietMs: 60, capMs: 300, sinceMs: 20, netCapMs: 1000, ignoreHosts: ["Ads.Example.com"] }), { quietMs: 60, capMs: 300, sinceMs: 20, netCapMs: 1000, ignoreHosts: ["ads.example.com"] });
  for (const bad of [null, [], "x", { quietMs: "60", capMs: 300, sinceMs: 0 }, { quietMs: 60, capMs: 5000, sinceMs: 0 }, { quietMs: 60, capMs: 300, sinceMs: 0, code: "1" }, { quietMs: 60, capMs: 300, sinceMs: 0, ignoreHosts: ["a b"] }, { quietMs: 60, capMs: 300, sinceMs: 0, netCapMs: -1 }]) {
    assert.ok("error" in settleArgs(bad), JSON.stringify(bad));
  }
});

test("tracking hosts: suffix match, paths on mixed hosts, extra hosts, off", () => {
  assert.equal(isTrackingUrl("https://www.google-analytics.com/collect"), true);
  assert.equal(isTrackingUrl("https://region1.analytics.google.com/g/collect"), true);
  assert.equal(isTrackingUrl("https://www.facebook.com/tr?id=1"), true);
  assert.equal(isTrackingUrl("https://www.facebook.com/groups/1"), false);
  assert.equal(isTrackingUrl("https://wcs.naver.net/wcslog.js"), true);
  assert.equal(isTrackingUrl("https://search.naver.com/search.naver?q=a"), false);
  assert.equal(isTrackingUrl("https://notgoogle-analytics.com/x"), false, "suffix on a label boundary only");
  assert.equal(isTrackingUrl("https://api.example.com/x", ["example.com"]), true);
  assert.equal(isTrackingUrl("https://www.google-analytics.com/collect", [], true), false);
  assert.equal(isTrackingUrl("not a url"), false);
});

test("settle option from the environment: on by default, off, extra hosts", () => {
  assert.deepEqual(settleOption({}), { extraHosts: [], trackingOff: false });
  assert.equal(settleOption({ WWT_SMART_SETTLE: "0" }), false);
  assert.deepEqual(settleOption({ WWT_TRACKING_HOSTS: "off", WWT_TRACKING_HOSTS_EXTRA: "a.com, B.net,bad host" }), { extraHosts: ["a.com", "b.net"], trackingOff: true });
});

test("settle: reacted says whether the page answered the action (content change or request), not attribute-only changes", async () => {
  const tab = fakeTab();
  await tab.settler.watch("T");
  let r = await tab.settler.wait("T", { ...ARGS, sinceMs: 5 });
  assert.equal(r.reacted, false, "nothing happened");
  tab.change(true); // a pressed-button class
  r = await tab.settler.wait("T", { ...ARGS, sinceMs: 5 });
  assert.equal(r.reacted, false, "attribute-only change");
  tab.change();
  r = await tab.settler.wait("T", { ...ARGS, sinceMs: 5 });
  assert.equal(r.reacted, true, "content changed");
  const t2 = fakeTab();
  await t2.settler.watch("T");
  const id = t2.request("http://127.0.0.1/api");
  setTimeout(() => t2.respond(id), 30);
  r = await t2.settler.wait("T", { ...ARGS, sinceMs: 5 });
  assert.equal(r.reacted, true, "a request started");
});
