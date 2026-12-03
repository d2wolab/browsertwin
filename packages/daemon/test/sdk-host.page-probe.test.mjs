/**
 * pageProbe: one of the daemon's fixed read-only probes, run in its own isolated
 * world of a tab of the client's selected space while the agent has control. Never code from the script: the daemon's
 * internal session does not pass the CDP guard (site rules), so an arbitrary expression would get around it.
 * Run: npm test -w @wwt/daemon -- --test-name-pattern="pageProbe"
 */
import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";

import { createFakeSdkRuntime } from "@wwt/protocol/testing";
import { DOM_WATCH_EXPR, PAGE_PROBE_KINDS } from "@wwt/protocol";

import { BLOCK_PROBE, PAGE_PROBES, STATE_PROBE, pageProbeSource } from "../dist/sdk-host/page-probes.js";
import { makeHost, tick } from "./sdk-host-helpers.mjs";

async function setup(hostOptions = {}) {
  const env = await makeHost({ host: hostOptions });
  const sdk = createFakeSdkRuntime(env.host, "probe-client", { pid: process.pid });
  const ref = await sdk.createTaskSpace("probe");
  sdk.useTaskSpace(ref.id);
  const targetId = (await sdk.listTabs()).tabs[0].targetId;
  const seen = [];
  env.chrome.handle("Runtime.evaluate", (params) => {
    if (params.contextId === undefined) return undefined;
    seen.push(params);
    return { result: { type: "object", value: { url: "http://127.0.0.1/a", n: 1 } } };
  });
  await tick(10);
  return { ...env, sdk, ref, targetId, seen };
}

test("pageProbe: runs a fixed probe, by name, in the daemon's isolated world of a tab of the selected space", async () => {
  const env = await setup();
  assert.deepEqual(await env.host.pageProbe("probe-client", env.targetId, "state"), { url: "http://127.0.0.1/a", n: 1 });
  await env.host.pageProbe("probe-client", env.targetId, "block");
  // The state probe also starts the smart-settle DOM watch, the daemon's own fixed source too.
  assert.deepEqual(env.seen.map((p) => p.expression), [STATE_PROBE, `void ${DOM_WATCH_EXPR}`, BLOCK_PROBE], "exactly the daemon's own sources");
  for (const p of env.seen) {
    assert.equal(typeof p.contextId, "number", "isolated world, never the main world");
    assert.equal(p.returnByValue, true);
    assert.equal(p.userGesture, false);
  }
  assert.deepEqual(Object.keys(PAGE_PROBES).sort(), [...PAGE_PROBE_KINDS].sort());
});

test("pageProbe: an arbitrary expression or unknown name is refused and nothing runs", async () => {
  const env = await setup();
  for (const bad of ["document.querySelector('form').submit()", "document.getElementById('buy').click()", "1", "", "toString", "__proto__", "constructor", "hasOwnProperty", "state ", "STATE", STATE_PROBE]) {
    await assert.rejects(env.host.pageProbe("probe-client", env.targetId, bad), /unknown probe/, JSON.stringify(bad).slice(0, 40));
  }
  assert.equal(pageProbeSource({ toString: () => "state" }), undefined, "only a string name");
  assert.equal(env.seen.length, 0, "nothing was evaluated");
});

test("pageProbe: refused under user control, for a tab outside the selected space, and for an unknown client", async () => {
  const env = await setup();
  await assert.rejects(env.host.pageProbe("probe-client", "no-such-target", "state"), /not in the selected task space/);
  await env.host.ownership.takeOver(env.ref.id, "app");
  await assert.rejects(env.host.pageProbe("probe-client", env.targetId, "state"), (e) => e.error_code === "BTWIN_TASK_SPACE_USER_IN_CONTROL");
  assert.equal(env.seen.length, 0, "nothing was read");
  await assert.rejects(env.host.pageProbe("nobody", env.targetId, "state"));
});

test("pageProbe: the fixed probes only read (no write APIs; on a recording fake DOM no writes, no write calls, no globals)", () => {
  for (const [name, src] of Object.entries(PAGE_PROBES)) {
    assert.doesNotThrow(() => new Function(`return ${src}`), name);
    assert.doesNotMatch(
      src,
      /appendChild|insertBefore|removeChild|\.remove\(|setAttribute|removeAttribute|innerHTML\s*=|textContent\s*=|\.value\s*=|addEventListener|dispatchEvent|\.click\(|\.submit\(|\.focus\(|setTimeout|setInterval|MutationObserver|localStorage|sessionStorage|document\.cookie|fetch\(|XMLHttpRequest|window\.|globalThis|location\s*=|location\.(assign|replace|reload)/,
      name,
    );
  }
  const writes = [];
  const calls = [];
  const READ_METHODS = new Set(["querySelectorAll", "getBoundingClientRect", "getAttribute", "contains", "matches", "elementFromPoint", "getEntriesByType"]);
  const el = (o) =>
    new Proxy(
      { nodeName: "DIV", id: "", classList: [], children: [], innerText: "x", parentElement: null, getAttribute: () => null, getBoundingClientRect: () => ({ width: 10, height: 10 }), querySelectorAll: () => [], contains: () => false, matches: () => false, ...o },
      {
        set(t, k, v) {
          writes.push(String(k));
          t[k] = v;
          return true;
        },
        get(t, k) {
          const v = t[k];
          if (typeof v === "function") return (...a) => (calls.push(String(k)), v(...a));
          return v;
        },
      },
    );
  const table = el({ nodeName: "TABLE", id: "grid", tBodies: [{ rows: [1, 2] }], rows: [] });
  const body = el({ nodeName: "BODY", innerText: "Access Denied" });
  const doc = el({ nodeName: "#document", title: "T", activeElement: null, body, documentElement: null, querySelectorAll: (sel) => (sel.startsWith("table") ? [table] : []), elementFromPoint: () => null });
  const perf = el({ getEntriesByType: () => [{ responseStatus: 403 }] });
  const sandbox = { document: doc, location: { href: "http://127.0.0.1/a" }, performance: perf, innerWidth: 800, innerHeight: 600, getComputedStyle: () => ({ visibility: "visible", display: "block", opacity: "1", position: "static", zIndex: "auto" }) };
  const ctx = vm.createContext(sandbox);
  const keysBefore = Object.keys(sandbox).sort();
  const state = vm.runInContext(STATE_PROBE, ctx);
  assert.equal(JSON.stringify(state.lists), JSON.stringify({ "table#grid": 2 }));
  const block = vm.runInContext(BLOCK_PROBE, ctx);
  assert.equal(block.status, 403);
  assert.deepEqual(writes, [], "no property was written");
  assert.ok(calls.every((c) => READ_METHODS.has(c)), `only read methods: ${[...new Set(calls)]}`);
  assert.deepEqual(Object.keys(sandbox).sort(), keysBefore, "no global left behind");
});

test("pageProbe read probes (tables, pairs, text): fixed sources with checked JSON arguments, same gates", async () => {
  const { readProbeExpression, READ_PROBE_KINDS } = await import("@wwt/protocol");
  const env = await setup();
  const args = { kind: "tables", selector: "#daily", maxTables: 20, maxRows: 200, maxPairs: 300, maxChars: 20000 };
  await env.host.pageProbe("probe-client", env.targetId, "tables", args);
  await env.host.pageProbe("probe-client", env.targetId, "text", { format: "text", selector: null, maxChars: 4000, limit: 50, itemChars: 300 });
  assert.equal(env.seen[0].expression, readProbeExpression("tables", args));
  assert.ok(env.seen.every((p) => typeof p.contextId === "number" && p.userGesture === false), "isolated world, no user gesture");
  assert.deepEqual([...READ_PROBE_KINDS].sort(), ["pairs", "quiet", "ref", "tables", "text"]);
  // Bad or extra arguments never reach the page; fixed probes take none.
  await assert.rejects(env.host.pageProbe("probe-client", env.targetId, "tables", { ...args, maxRows: "1;x" }), /bad tables probe arguments/);
  await assert.rejects(env.host.pageProbe("probe-client", env.targetId, "state", { a: 1 }), /unknown probe/);
  assert.equal(env.seen.length, 2);
  // The `ref` lookups (explaining a failed ref) are fixed sources too: only known operations, strings as JSON data.
  await env.host.pageProbe("probe-client", env.targetId, "ref", { op: "ready" });
  await env.host.pageProbe("probe-client", env.targetId, "ref", { op: "find", role: "button", name: 'Go "now"' });
  assert.equal(env.seen.length, 4);
  assert.ok(env.seen[3].expression.includes(JSON.stringify('Go "now"')), "the name is inserted as JSON data");
  for (const bad of [{ op: "evil" }, { op: "find", role: "button; x", name: "a" }, { op: "find", role: "button", name: "" }, { op: "checked", selector: 1 }, { op: "noRole", role: "button", name: "a" }]) {
    await assert.rejects(env.host.pageProbe("probe-client", env.targetId, "ref", bad), /ref|unknown/);
  }
  assert.equal(env.seen.length, 4, "bad ref probe arguments never reach the page");
  await env.host.ownership.takeOver(env.ref.id, "app");
  await assert.rejects(env.host.pageProbe("probe-client", env.targetId, "tables", args), (e) => e.error_code === "BTWIN_TASK_SPACE_USER_IN_CONTROL");
  assert.equal(env.seen.length, 4, "nothing read under user control");
});

test("pageProbe: refused where the host's refusal hook says so", async () => {
  const env = await setup({ pageProbeRefusal: () => "blocked by user rule: site evil.test is blocked (page probe)" });
  await assert.rejects(env.host.pageProbe("probe-client", env.targetId, "state"), /blocked by user rule: site evil.test is blocked/);
  // The read probes (tables, pairs, text) go through the same refusal.
  await assert.rejects(env.host.pageProbe("probe-client", env.targetId, "tables", { kind: "tables", selector: null, maxTables: 20, maxRows: 200, maxPairs: 300, maxChars: 20000 }), /blocked by user rule/);
  await assert.rejects(env.host.pageProbe("probe-client", env.targetId, "text", { format: "text", selector: null, maxChars: 4000, limit: 50, itemChars: 300 }), /blocked by user rule/);
  assert.equal(env.seen.length, 0, "nothing ran");
});

test("SDK createTab and snapshot are refused for a blocked site", async () => {
  const env = await setup({ openRefusal: (url) => (url.includes("evil.test") ? "blocked by user rule: site evil.test is blocked" : undefined), readRefusal: () => "blocked by user rule: site evil.test is blocked" });
  const r = await env.sdk.createTab("https://evil.test/");
  assert.equal(r.error_code, "BTWIN_OPERATION_FAILED");
  assert.match(r.error, /blocked by user rule: site evil\.test is blocked/);
  await assert.rejects(env.sdk.snapshot(), /blocked by user rule/);
});

test("pageProbe layers: also lists the tabs and windows this page opened, still open; read only", async () => {
  const env = await setup();
  env.chrome.handle("Runtime.evaluate", (params) => (params.contextId === undefined ? undefined : { result: { type: "object", value: { url: "http://127.0.0.1/a", viewport: "800x600", layers: [] } } }));
  const rec = env.host.store.record(env.ref.id);
  const own = env.host.store.tab(env.targetId);
  env.host.store.addTab(rec, { targetId: "pop-1", windowId: own.windowId + 1, url: "http://127.0.0.1/popup", title: "쿠폰 받기", openerId: env.targetId });
  env.host.store.addTab(rec, { targetId: "tab-2", windowId: own.windowId, url: "http://127.0.0.1/b", title: "", openerId: env.targetId });
  env.host.store.addTab(rec, { targetId: "other", windowId: own.windowId, url: "http://127.0.0.1/c", title: "c" });
  const v = await env.host.pageProbe("probe-client", env.targetId, "layers");
  assert.deepEqual(v.windows, [
    { url: "http://127.0.0.1/popup", title: "쿠폰 받기", newWindow: true },
    { url: "http://127.0.0.1/b", title: "", newWindow: false },
  ]);
});
