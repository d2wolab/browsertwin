// Real Chrome: agent-format visibility and state markers, and their size cost on the fixtures.
// Run with the shared real-browser slot only (npm run test:real -w @wwt/snapshot).
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createSnapshotEngine } from "../dist/index.js";
import { launchChrome, chromeAvailable } from "./lib/chrome.mjs";
import { startServer } from "./lib/server.mjs";
import { makeContext } from "./lib/engine-harness.mjs";

const skip = !chromeAvailable() && "Chrome not installed";
const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
let C, srv, agent, exclude, compat;

before(async () => {
  if (skip) return;
  srv = await startServer(FIXTURES);
  C = await launchChrome();
  agent = createSnapshotEngine();
  exclude = createSnapshotEngine({ hidden: "exclude" });
  compat = createSnapshotEngine({ format: "compat" });
});
after(async () => {
  for (const e of [agent, exclude, compat]) await e?.close();
  await C?.close();
  await srv?.close();
});

async function open(name) {
  const page = await C.newPage(null);
  await C.navigate(page.sessionId, `${srv.origin}/${name}`, 800);
  return makeContext(C, page).ctx;
}

test("real: invisible text is marked, excluded on request, and states are shown", { skip }, async () => {
  const ctx = await open("hidden-text.html");
  const r = await agent.capture(ctx, { scope: "full_page" });
  const c = r.content;
  assert.match(c, /text "Total: 9,900 won"\n/, "visible text has no mark");
  assert.match(c, /Opacity zero[^\n]*\[hidden: transparent\]/);
  assert.match(c, /Off screen[^\n]*\[hidden: off-screen\]/);
  assert.match(c, /Zero font[^\n]*\[hidden: zero-size text\]/);
  assert.match(c, /Transparent color[^\n]*\[hidden: transparent text\]/);
  assert.match(c, /Visually hidden label[^\n]*\[hidden: (clipped|zero-size)\]/);
  assert.match(c, /Collapsed panel text[^\n]*\[hidden: zero-size\]/);
  assert.match(c, /button \[hidden: transparent\] \[ref=\d+\]\n\s+text "Confirm transfer" \[hidden: transparent\]/);
  assert.match(c, /checkbox \[checked\] \[ref=/);
  assert.match(c, /button \[disabled\] \[ref=\d+\]\n\s+text "Pay"\n/);
  assert.ok(!c.split("\n").some((l) => l.startsWith("[btwin]")), "the aria-label newline stays escaped");
  const x = (await exclude.capture(ctx, { scope: "full_page" })).content;
  for (const t of ["Opacity zero", "Off screen", "Zero font", "Transparent color", "Confirm transfer"]) assert.ok(!x.includes(t), t);
  assert.ok(x.includes("Total: 9,900 won"));
  const e = (await compat.capture(ctx, { scope: "full_page" })).content;
  assert.ok(!/\[(hidden|checked|disabled)/.test(e), "compat format unchanged");
});

test("real: size and time of the agent format on every fixture (report)", { skip }, async () => {
  const rows = [];
  for (const f of readdirSync(FIXTURES).filter((n) => n.endsWith(".html"))) {
    const ctx = await open(f);
    const t0 = performance.now();
    const a = await agent.capture(ctx, { scope: "full_page" });
    const t1 = performance.now();
    const b = await compat.capture(ctx, { scope: "full_page" });
    const t2 = performance.now();
    rows.push({ f, compat: b.content.length, agent: a.content.length, hiddenLines: (a.content.match(/\[hidden: /g) ?? []).length, agentMs: +(t1 - t0).toFixed(1), sdkMs: +(t2 - t1).toFixed(1) });
  }
  console.table(rows);
  const tot = rows.reduce((s, r) => ({ compat: s.compat + r.compat, agent: s.agent + r.agent }), { compat: 0, agent: 0 });
  console.log(`agent/compat bytes: ${tot.agent}/${tot.compat} (+${((tot.agent / tot.compat - 1) * 100).toFixed(2)}%)`);
});
