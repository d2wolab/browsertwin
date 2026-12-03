// Real Chrome: `clickable` refs on the WebSquare-like fixture (both sources), no change on a
// plain page, and the structured readers' probe on the quote-like fixture. 127.0.0.1 only.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createSnapshotEngine } from "../dist/index.js";
import { structureProbe } from "../../worker/dist/augment/structure.js";
import { launchChrome, chromeAvailable } from "./lib/chrome.mjs";
import { startServer } from "./lib/server.mjs";
import { makeContext } from "./lib/engine-harness.mjs";

const skip = !chromeAvailable() && "Chrome not installed";
const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
let C, srv;

before(async () => {
  if (skip) return;
  srv = await startServer(FIXTURES);
  C = await launchChrome();
});
after(async () => {
  await C?.close();
  await srv?.close();
});

async function open(name) {
  const page = await C.newPage(null);
  await C.navigate(page.sessionId, `${srv.origin}/${name}`, 800);
  return page;
}

for (const source of ["apc", "dom"]) {
  test(`real clickable (${source}): div checkboxes and span buttons get refs; plain page unchanged`, { skip }, async () => {
    const on = createSnapshotEngine({ source });
    const off = createSnapshotEngine({ source, clickables: false });
    try {
      const page = await open("websquare-like.html");
      const { ctx } = makeContext(C, page);
      const r = await on.capture(ctx, { scope: "full_page" });
      const names = r.refs.filter((x) => x.role === "clickable").map((x) => x.name);
      console.log(source, r.content);
      // The DOM walk sees the pointer cursor and onclick; APC also sees addEventListener handlers.
      for (const n of ["일반용역", "물품", "공사", "초기화"]) assert.ok(names.includes(n), `${source}: ${n} in ${JSON.stringify(names)}`);
      if (source === "apc") {
        assert.ok(names.includes("검색"), `${source}: 검색 in ${JSON.stringify(names)}`);
        // The card and its own button are two refs; the card's inner text spans (pointer cursor inherited) are not.
        assert.ok(names.includes("관심") && names.some((n) => n.startsWith("공고 2026-001")), JSON.stringify(names));
        assert.ok(!names.includes("청사 청소 용역"), JSON.stringify(names));
      }
      const o = await off.capture(ctx, { scope: "full_page" });
      console.log(`${source} websquare-like: lines ${o.content.split("\n").length} → ${r.content.split("\n").length}, chars ${o.content.length} → ${r.content.length}, refs ${o.refs.length} → ${r.refs.length}`);
      const plain = await open("plain-page.html");
      const p = makeContext(C, plain).ctx;
      assert.deepEqual((await on.capture(p, { scope: "full_page" })).content, (await off.capture(p, { scope: "full_page" })).content);
    } finally {
      await on.close();
      await off.close();
    }
  });
}

test("real readers: probe on the quote-like page in Chrome", { skip }, async () => {
  const page = await open("quote-like.html");
  const run = async (arg) => {
    const res = await C.cdp("Runtime.evaluate", { expression: `(${structureProbe.toString()})(${JSON.stringify(arg)})`, returnByValue: true }, page.sessionId);
    return res.result.value;
  };
  const caps = { maxTables: 20, maxRows: 200, maxPairs: 300, maxChars: 20000 };
  const pairs = await run({ kind: "pairs", ...caps });
  assert.equal(pairs.pairs.find((p) => p.label === "1일 범위")?.value, "70,800 - 72,100");
  assert.equal(pairs.pairs.find((p) => p.label === "고가"), undefined);
  const tables = await run({ kind: "tables", ...caps });
  assert.deepEqual(tables.tables.find((t) => t.selector === "#daily").rows[0], { 날짜: "2026-11-20", 종가: "71,500", 등락: "+300" });
});
