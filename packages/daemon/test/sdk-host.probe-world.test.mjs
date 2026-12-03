/**
 * SDK probes: the SDK's element probes run in the daemon's isolated world; element results come back
 * as main-world objects. The SDK's own element resolver (vendor source, bundled on the fly, not modified) sends the
 * commands through the real SdkHost over FakeChrome, whose "page" counts main-world probe evaluations the way
 * a page that hooks `querySelectorAll` would count them.
 * Run: npm test -w @wwt/daemon -- --test-name-pattern="sdk probes"
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { isElementProbe, PROBE_WORLD_NAME } from "../dist/sdk-host/index.js";
import { cdp, connect, makeHost, sentSince } from "./sdk-host-helpers.mjs";

const repo = join(fileURLToPath(new URL(".", import.meta.url)), "..", "..", "..");
let resolverModule;
/** The SDK's element resolver, bundled from vendor source (undefined without esbuild). */
async function sdkResolver() {
  if (resolverModule !== undefined) return resolverModule;
  const esbuild = await import("esbuild").catch(() => undefined);
  if (!esbuild) return (resolverModule = null);
  const dir = mkdtempSync(join(tmpdir(), "wwt6-c2-"));
  try {
    const out = join(dir, "element-resolver.mjs");
    await esbuild.build({ entryPoints: [join(repo, "packages", "sdk", "src", "element-resolver.ts")], bundle: true, format: "esm", platform: "node", outfile: out, logLevel: "silent" });
    resolverModule = await import(pathToFileURL(out).href);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return resolverModule;
}

/**
 * A page model on FakeChrome: one element (backend node 42). Main-world probes are counted (`page.mainHits`);
 * the probe world answers with isolated objects; DOM.resolveNode gives main-world objects.
 */
function teachPage(chrome, options = {}) {
  const page = { mainHits: 0, worlds: new Map(), released: [], nextIso: 1, failWorld: false, staleOnce: false, invalidSelector: false };
  chrome.handle("Page.createIsolatedWorld", (params, ctx) => {
    if (page.failWorld) return { error: { code: -32000, message: "No frame for given id found" } };
    const id = 500 + page.worlds.size;
    page.worlds.set(id, { ...params, sessionId: ctx.sessionId, targetId: ctx.targetId });
    return { executionContextId: id };
  });
  chrome.handle("Runtime.evaluate", (params) => {
    const expr = String(params.expression ?? "");
    if (params.contextId === undefined) {
      if (isElementProbe(expr)) {
        page.mainHits++;
        return params.returnByValue ? { result: { type: "object", value: { x: 5, y: 6 } } } : { result: { type: "object", subtype: "node", objectId: "main-direct" } };
      }
      return { result: { type: "string", value: "main:" + expr } };
    }
    const world = page.worlds.get(params.contextId);
    if (world && world.worldName !== PROBE_WORLD_NAME) return { result: { type: "undefined" } }; // the host's own worlds
    if (!world) return { error: { code: -32000, message: "Cannot find context with specified id" } };
    if (page.staleOnce) {
      page.staleOnce = false;
      page.worlds.delete(params.contextId);
      return { error: { code: -32000, message: "Cannot find context with specified id" } };
    }
    if (page.invalidSelector) return { result: { type: "object", subtype: "error", objectId: "iso-err" }, exceptionDetails: { text: "Uncaught", exception: { description: "SyntaxError: '##' is not a valid selector" } } };
    if (params.returnByValue) return { result: { type: "object", value: { x: 5, y: 6 } } };
    if (options.array) return { result: { type: "object", subtype: "array", objectId: "iso-array" } };
    return { result: { type: "object", subtype: "node", objectId: `iso-${page.nextIso++}` } };
  });
  chrome.handle("Runtime.getProperties", (params) => {
    if (params.objectId !== "iso-array") return undefined;
    const items = options.array.map((v, i) => ({ name: String(i), value: v === null ? { type: "object", subtype: "null", value: null } : { type: "object", subtype: "node", objectId: `iso-item-${i}` } }));
    return { result: [...items, { name: "length", value: { type: "number", value: options.array.length } }] };
  });
  chrome.handle("DOM.describeNode", (params) => (String(params.objectId).startsWith("iso-") ? { node: { backendNodeId: 42, nodeName: "BUTTON" } } : { error: { code: -32000, message: "bad object" } }));
  chrome.handle("DOM.resolveNode", (params) => ({ object: { type: "object", subtype: "node", className: "HTMLButtonElement", objectId: `main-${params.backendNodeId}-${params.objectGroup ?? ""}` } }));
  chrome.handle("Runtime.callFunctionOn", (params) => ({ result: { type: "object", subtype: "array", objectId: "main-array" } }));
  chrome.handle("Runtime.releaseObject", (params) => {
    page.released.push(params.objectId);
    return {};
  });
  page.probeWorlds = () => [...page.worlds.values()].filter((w) => w.worldName === PROBE_WORLD_NAME);
  return page;
}

async function setup(hostOptions = { host: { isolateElementProbes: true } }, pageOptions) {
  const env = await makeHost(hostOptions);
  const page = teachPage(env.chrome, pageOptions);
  const rt = connect(env.host, "probe");
  const ref = await rt.createTaskSpace("probe");
  rt.useTaskSpace(ref.id);
  const c = cdp(rt);
  const targetId = (await rt.listTabs()).tabs[0].targetId;
  const sid = (await c.send("Target.attachToTarget", { targetId, flatten: true })).result.sessionId;
  // what the SDK's element resolver calls `cdp`
  const sdkCdp = {
    async sendRaw(method, params, sessionId) {
      const r = await c.send(method, params, sessionId);
      if (r.error) throw Object.assign(new Error(r.error.message), { code: r.error.code });
      return r.result;
    },
  };
  return { ...env, page, rt, c, sid, targetId, sdkCdp };
}

// The fake main world names objects `main-<node>-<object group>`; the group is the SDK's own name.
const SDK_GROUP_OBJECT = /^main-42-[a-z][\w-]*$/;

const refMap = () => Object.assign(new Map(), { allowFallback: true });

test("sdk probes: the SDK's selector resolution never evaluates in the main world; the element comes back as a main-world object", async (t) => {
  const sdk = await sdkResolver();
  if (!sdk) return t.skip("esbuild not installed");
  const env = await setup();
  const from = env.chrome.log.length;
  const found = await sdk.resolveElementObjectId(env.sdkCdp, env.sid, refMap(), "#b");
  assert.match(found.objectId, SDK_GROUP_OBJECT, "main-world object of the same node, in the SDK's object group");
  const xpath = await sdk.resolveElementObjectId(env.sdkCdp, env.sid, refMap(), "xpath=//button");
  assert.match(xpath.objectId, SDK_GROUP_OBJECT);
  const center = await sdk.resolveElementCenter(env.sdkCdp, env.sid, refMap(), "#b");
  assert.deepEqual([center.x, center.y], [5, 6]);
  assert.equal(env.page.mainHits, 0, "no main-world probe (hooked querySelectorAll stays at 0)");

  const sent = sentSince(env.chrome, from);
  const evals = sent.filter((m) => m.method === "Runtime.evaluate");
  assert.ok(evals.length >= 3 && evals.every((m) => env.page.worlds.has(m.params.contextId)), "every probe went to the probe world");
  const worlds = env.page.probeWorlds();
  assert.equal(worlds.length, 1, "one world per session, reused");
  assert.deepEqual([worlds[0].worldName, worlds[0].frameId, worlds[0].sessionId], [PROBE_WORLD_NAME, env.targetId, env.sid], "made on the SDK's own session for the tab's main frame");
  assert.ok(env.page.released.includes("iso-1") && env.page.released.includes("iso-2"), "isolated objects are released");
  await env.host.dispose();
});

test("sdk probes: a script's own evaluate and an evaluate with a context are not touched", async () => {
  const env = await setup();
  const from = env.chrome.log.length;
  const r = await env.c.send("Runtime.evaluate", { expression: "document.querySelectorAll('a').length", returnByValue: true }, env.sid);
  assert.equal(r.result.result.value, "main:document.querySelectorAll('a').length");
  await env.c.send("Runtime.evaluate", { expression: "(() => { function __btwinQueryAllOpenShadow(selector) { return [] } })()", contextId: 77 }, env.sid);
  const evals = sentSince(env.chrome, from).filter((m) => m.method === "Runtime.evaluate");
  assert.equal(evals[0].params.contextId, undefined);
  assert.equal(evals[1].params.contextId, 77);
  assert.equal(env.page.probeWorlds().length, 0, "no world made");
  assert.equal(isElementProbe("document.evaluate(\"//a\", document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue"), true);
  assert.equal(isElementProbe("document.evaluate('//a', document, null, XPathResult.ANY_TYPE, null)"), false);
  assert.equal(isElementProbe("document.title"), false);
  await env.host.dispose();
});

test("sdk probes: after a navigation the stale world is replaced once; if no world can be made the probe runs as before", async (t) => {
  const sdk = await sdkResolver();
  if (!sdk) return t.skip("esbuild not installed");
  const env = await setup();
  await sdk.resolveElementObjectId(env.sdkCdp, env.sid, refMap(), "#b");
  env.page.staleOnce = true;
  const again = await sdk.resolveElementObjectId(env.sdkCdp, env.sid, refMap(), "#b");
  assert.match(again.objectId, SDK_GROUP_OBJECT);
  assert.equal(env.page.probeWorlds().length, 1, "the stale world was dropped and a new one made");
  assert.equal(env.page.mainHits, 0);

  const other = await setup();
  other.page.failWorld = true;
  const fallback = await sdk.resolveElementObjectId(other.sdkCdp, other.sid, refMap(), "#b");
  assert.equal(fallback.objectId, "main-direct", "original main-world command");
  assert.equal(other.page.mainHits, 1);
  await env.host.dispose();
  await other.host.dispose();
});

test("sdk probes: invalid selectors report the exception as before", async (t) => {
  const sdk = await sdkResolver();
  if (!sdk) return t.skip("esbuild not installed");
  const env = await setup();
  env.page.invalidSelector = true;
  await assert.rejects(sdk.resolveElementObjectId(env.sdkCdp, env.sid, refMap(), "##"), /valid selector|Invalid selector|##/);
  assert.equal(env.page.mainHits, 0);
  await env.host.dispose();
});

test("sdk probes: an array of elements is rebuilt in the main world from the same nodes; an all-null array is handed over", async () => {
  const probe = "(() => [(() => { function __btwinQueryAllOpenShadow(selector) { return [] } return 1 })()])()";
  const env = await setup(undefined, { array: [1, null, 1] });
  const from = env.chrome.log.length;
  const r = await env.c.send("Runtime.evaluate", { expression: probe, returnByValue: false, objectGroup: "g" }, env.sid);
  assert.equal(r.result.result.objectId, "main-array");
  const call = sentSince(env.chrome, from).find((m) => m.method === "Runtime.callFunctionOn");
  assert.equal(call.params.functionDeclaration, "function(a0,a1,a2){return [a0,a1,a2];}", "a literal array: no DOM or prototype calls in the main world");
  assert.deepEqual(call.params.arguments, [{ objectId: "main-42-g" }, { value: null }, { objectId: "main-42-g" }]);
  assert.equal(call.params.objectId, "main-42-g");
  assert.ok(env.page.released.includes("iso-array"));
  await env.host.dispose();

  const nulls = await setup(undefined, { array: [null, null] });
  const r2 = await nulls.c.send("Runtime.evaluate", { expression: probe }, nulls.sid);
  assert.equal(r2.result.result.objectId, "iso-array", "nothing to convert");
  assert.ok(!nulls.page.released.includes("iso-array"), "kept alive for the SDK's getProperties");
  await nulls.host.dispose();
});

test("sdk probes: on by default — no host option sends the SDK's probe to the probe world", async (t) => {
  const sdk = await sdkResolver();
  if (!sdk) return t.skip("esbuild not installed");
  const env = await setup({});
  await sdk.resolveElementObjectId(env.sdkCdp, env.sid, refMap(), "#b");
  assert.equal(env.page.mainHits, 0, "no main-world probe");
  assert.equal(env.page.probeWorlds().length, 1, "probe world made");
  await env.host.dispose();
});

for (const [label, hostOptions] of [
  ["with isolateElementProbes:false", { host: { isolateElementProbes: false } }],
]) {
  test(`sdk probes: ${label} the SDK's probes stay in the main world, untouched`, async (t) => {
    const sdk = await sdkResolver();
    if (!sdk) return t.skip("esbuild not installed");
    const env = await setup(hostOptions);
    const from = env.chrome.log.length;
    const found = await sdk.resolveElementObjectId(env.sdkCdp, env.sid, refMap(), "#b");
    assert.equal(found.objectId, "main-direct");
    assert.equal(env.page.mainHits, 1);
    assert.equal(env.page.probeWorlds().length, 0, "no probe world");
    assert.ok(sentSince(env.chrome, from).filter((m) => m.method === "Runtime.evaluate").every((m) => m.params.contextId === undefined));
    await env.host.dispose();
  });
}
