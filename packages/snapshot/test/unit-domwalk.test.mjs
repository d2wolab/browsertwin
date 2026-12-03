// C6: the DOM-walk source (S3) and the APC → DOM fallback, without Chrome (fake CDP).
import test from "node:test";
import assert from "node:assert/strict";
import { createSnapshotEngine, apcWithDomFallback, WALKER } from "../dist/index.js";

/**
 * A fake page: main document `<html><body><p>Hello</p><a href=…>Go</a><button>B</button></body></html>`.
 * `walk` is what the walker returns in the isolated world; `doc` is the DOM.getDocument tree.
 */
function fakePage({ apc = "fail", tags, mutateOnce = false, cut } = {}) {
  const calls = [];
  const doc = {
    nodeType: 9, nodeName: "#document", backendNodeId: 1,
    children: [
      { nodeType: 10, nodeName: "html", backendNodeId: 2 },
      {
        nodeType: 1, nodeName: "HTML", backendNodeId: 3, children: [
          { nodeType: 1, nodeName: "HEAD", backendNodeId: 4, children: [] },
          {
            nodeType: 1, nodeName: "BODY", backendNodeId: 5, children: [
              { nodeType: 1, nodeName: "P", backendNodeId: 6, children: [{ nodeType: 3, nodeName: "#text", backendNodeId: 7, nodeValue: "Hello" }] },
              { nodeType: 1, nodeName: "A", backendNodeId: 8, children: [] },
              { nodeType: 1, nodeName: "BUTTON", backendNodeId: 9, children: [], shadowRoots: [{ nodeType: 11, nodeName: "#document-fragment", shadowRootType: "user-agent", backendNodeId: 99, children: [] }] },
            ],
          },
        ],
      },
    ],
  };
  const walk = {
    tags: tags ?? ["HTML", "HEAD", "BODY", "P", "A", "BUTTON"],
    viewport: [800, 600],
    url: "http://t.test/",
    ...(cut ? { cut } : {}),
    root: {
      k: 1,
      ch: [
        { k: 4, i: 3, b: [0, 0, 100, 20], v: 1, ch: [{ k: 20, t: "Hello" }] },
        { k: 22, i: 4, u: "http://t.test/go", b: [0, 20, 30, 20], v: 1, fo: 1, ta: 1, ch: [{ k: 20, t: "Go" }] },
        { k: 24, i: 5, f: "button-submit", b: [0, 2000, 30, 20], v: 1, fo: 1, ta: 1, ch: [{ k: 20, t: "B" }] },
      ],
    },
  };
  let walks = 0;
  const cdp = async (method, params = {}, sessionId) => {
    calls.push({ method, params, sessionId });
    switch (method) {
      case "Page.getAnnotatedPageContent":
        if (apc === "fail") throw new Error("Failed to get annotated page content");
        if (apc === "gone") throw new Error("Session with given id not found.");
        throw new Error("unexpected APC");
      case "DOM.getDocument":
        return { root: doc };
      case "Page.createIsolatedWorld":
        return { executionContextId: 77 };
      case "Runtime.evaluate":
        assert.equal(params.contextId, 77, "the walker runs in the isolated world only");
        assert.ok(params.expression.startsWith(WALKER.slice(0, WALKER.lastIndexOf("("))), "the walker");
        walks++;
        if (mutateOnce && walks === 1) return { result: { value: { ...walk, tags: [...walk.tags, "DIV"] } } };
        return { result: { value: walk } };
      default:
        throw new Error(`unexpected ${method}`);
    }
  };
  return { cdp, calls, ctx: { cdp, pageSessionId: "P", frameSessions: new Map(), targetId: "T" } };
}

test("unit domwalk: APC failing → DOM walk renders the page with refs on the right backendNodeIds", async () => {
  const warns = [];
  const engine = createSnapshotEngine({ log: (lvl, m, d) => lvl === "warn" && warns.push(d.reason) });
  const page = fakePage();
  const r = await engine.capture(page.ctx);
  assert.equal(r.content, 'root\n  paragraph\n    text "Hello"\n  anchor [ref=1, url=http://t.test/go]\n    text "Go"\n  button [ref=2]\n    text "B"\n');
  assert.deepEqual(r.refs.map((x) => [x.refId, x.backendNodeId, x.role]), [[1, 8, "anchor"], [2, 9, "button"]]);
  assert.match(warns[0], /Failed to get annotated page content/);
  assert.ok(!page.calls.some((c) => c.method === "Runtime.enable"), "no Runtime.enable");
  assert.ok(page.calls.filter((c) => c.method === "Runtime.evaluate").every((c) => c.params.contextId === 77), "nothing in the main world");
  const vp = await engine.capture(fakePage().ctx, { scope: "only_within_viewport" });
  assert.ok(!vp.content.includes("button"), "the off-screen button (y=2000) is outside the viewport");
  await engine.close();
});

test("unit domwalk: a page that is going away is not retried with the DOM walk; source:'apc' never falls back", async () => {
  const engine = createSnapshotEngine();
  const gone = fakePage({ apc: "gone" });
  await assert.rejects(engine.capture(gone.ctx), (e) => e.error_code === "BTWIN_WEB_CONTENTS_UNAVAILABLE");
  assert.ok(!gone.calls.some((c) => c.method === "DOM.getDocument"));
  const apcOnly = createSnapshotEngine({ source: "apc" });
  const p = fakePage();
  await assert.rejects(apcOnly.capture(p.ctx), (e) => e.error_code === "BTWIN_SNAPSHOT_FAILED");
  assert.ok(!p.calls.some((c) => c.method === "DOM.getDocument"));
  await engine.close();
  await apcOnly.close();
});

test("unit domwalk: source:'dom' skips APC; a DOM change between the two reads is read again, a persistent mismatch fails", async () => {
  // hidden: "off" — this test counts the walker's Runtime.evaluate calls.
  const engine = createSnapshotEngine({ source: "dom", hidden: "off" });
  const once = fakePage({ mutateOnce: true });
  const r = await engine.capture(once.ctx);
  assert.ok(r.content.includes("anchor [ref=1"));
  assert.ok(!once.calls.some((c) => c.method === "Page.getAnnotatedPageContent"));
  assert.equal(once.calls.filter((c) => c.method === "Runtime.evaluate").length, 2, "walked again after the mismatch");
  const bad = fakePage({ tags: ["HTML", "HEAD", "BODY", "DIV", "A", "BUTTON"] });
  await assert.rejects(engine.capture(bad.ctx), (e) => e.error_code === "BTWIN_SNAPSHOT_FAILED" && /DOM changed/.test(e.message));
  await engine.close();
});

test("unit domwalk: apcWithDomFallback is usable as an explicit source", async () => {
  const reasons = [];
  const engine = createSnapshotEngine({ source: apcWithDomFallback((r) => reasons.push(r)) });
  const r = await engine.capture(fakePage().ctx, { interactiveOnly: true });
  assert.equal(r.content, "root\n  anchor [ref=1, url=http://t.test/go]\n  button [ref=2]\n");
  assert.equal(reasons.length, 1);
  await engine.close();
});

test("unit domwalk: a walk cut at its cap says so in the output; the APC → DOM switch is logged once per engine", async () => {
  const warns = [];
  const engine = createSnapshotEngine({ hidden: "off", log: (lvl, m) => lvl === "warn" && warns.push(m) });
  const r = await engine.capture(fakePage({ cut: { nodes: 10000, reason: "nodes" } }).ctx);
  assert.ok(r.content.endsWith('  text "[snapshot truncated after 10000 nodes; DOM walk fallback]"\n'), r.content);
  await engine.capture(fakePage().ctx);
  await engine.capture(fakePage().ctx);
  assert.equal(warns.length, 1, "one log line, not one per capture");
  assert.match(warns[0], /Page.getAnnotatedPageContent failed \(Failed to get annotated page content\)/);
  await engine.close();
});
