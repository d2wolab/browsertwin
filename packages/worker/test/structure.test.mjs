// page.readTables / page.readPairs over the local fixtures (packages/snapshot/test/fixtures),
// run in Node on a tiny DOM. Real-Chrome coverage is in the snapshot package's fixtures.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { STRUCTURE_METHODS, structureProbe } from "../dist/augment/structure.js";
import { parseHtml } from "./lib/mini-dom.mjs";

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../snapshot/test/fixtures");
function pageOf(html) {
  const doc = parseHtml(html);
  return {
    async evaluate(fn, arg) {
      // The probe must be self-contained: run it from its source text, as page.evaluate does.
      const f = new Function(`return (${fn.toString()})`)();
      globalThis.document = doc;
      try {
        return JSON.parse(JSON.stringify(f(arg)));
      } finally {
        delete globalThis.document;
      }
    },
    ...STRUCTURE_METHODS,
  };
}
const fixture = (name) => pageOf(fs.readFileSync(path.join(FIX, name), "utf8"));

test("readPairs: dl, th+td rows, label[for] and aria-labelledby on the quote-like page; nothing from layout", async () => {
  const r = await fixture("quote-like.html").readPairs();
  const get = (l) => r.pairs.filter((p) => p.label === l);
  assert.deepEqual(get("1일 범위"), [{ label: "1일 범위", value: "70,800 - 72,100", source: "dl" }]);
  assert.deepEqual(get("52주 범위")[0].value, "49,900 - 88,800");
  assert.deepEqual(get("전일 종가"), [{ label: "전일 종가", value: "71,200", source: "th-td" }]);
  assert.deepEqual(get("거래량")[0].value, "12,345,678");
  assert.deepEqual(get("배당수익률")[0].value, "2.01%");
  assert.deepEqual(get("수량"), [{ label: "수량", value: "10", source: "label-for" }]);
  assert.deepEqual(get("PER"), [{ label: "PER", value: "13.2배", source: "aria-labelledby" }]);
  // The layout-only grid ("고가" / "저가", high / low) has no structure: not paired.
  assert.equal(get("고가").length, 0);
  assert.equal(get("저가").length, 0);
  // Header rows of data tables are not pairs.
  assert.equal(get("날짜").length, 0);
  assert.equal(r.note, undefined);
});

test("readTables: header-keyed rows for <table> and role=grid; key-value table gets col keys", async () => {
  const r = await fixture("quote-like.html").readTables();
  assert.equal(r.total, 3);
  const daily = r.tables.find((t) => t.selector === "#daily");
  assert.equal(daily.caption, "일별 시세");
  assert.deepEqual(daily.headers, ["날짜", "종가", "등락"]);
  assert.deepEqual(daily.rows, [{ 날짜: "2026-11-20", 종가: "71,500", 등락: "+300" }, { 날짜: "2026-11-19", 종가: "71,200", 등락: "-500" }]);
  const book = r.tables.find((t) => t.selector === "#orderbook");
  assert.equal(book.kind, "grid");
  assert.equal(book.caption, "호가");
  assert.deepEqual(book.rows, [{ 매도: "1,200", 가격: "71,600", 매수: "" }, { 매도: "", 가격: "71,500", 매수: "900" }]);
  const info = r.tables.find((t) => t.selector === "#info");
  assert.equal(info.noHeader, true);
  assert.deepEqual(info.rows[0], { col1: "전일 종가", col2: "71,200", col3: "거래량", col4: "12,345,678" });
  // Scoped to one table by selector (string or option form).
  const one = await fixture("quote-like.html").readTables("#daily");
  assert.equal(one.tables.length, 1);
  assert.deepEqual((await fixture("quote-like.html").readTables({ selector: "#daily" })).tables, one.tables);
});

test("readers on a page without the structure return nothing and say so", async () => {
  const plain = fixture("plain-page.html");
  const t = await plain.readTables();
  assert.deepEqual(t.tables, []);
  assert.match(t.note, /No <table>.*Nothing is inferred from layout/);
  const p = await plain.readPairs();
  assert.deepEqual(p.pairs, []);
  assert.match(p.note, /No label–value structure/);
  // The WebSquare-like page has one label[for] and nothing else.
  const ws = await fixture("websquare-like.html").readPairs();
  assert.deepEqual(ws.pairs, [{ label: "공고명", value: "", source: "label-for" }]);
});

test("readers: hidden elements skipped, secret fields never read, caps applied, bad input rejected", async () => {
  const rows = Array.from({ length: 50 }, (_, i) => `<tr><td>r${i}</td><td>${"x".repeat(40)}</td></tr>`).join("");
  const page = pageOf(`<html><body>
    <label for="pw">비밀번호</label><input id="pw" type="password" value="s3cret">
    <label>카드 <input autocomplete="cc-number" value="4111"></label>
    <dl hidden><dt>숨김</dt><dd>1</dd></dl>
    <dl><dt>A</dt><dt>B</dt><dd>공유</dd></dl>
    <input aria-label="검색어" value="반도체">
    <table id="big"><thead><tr><th>k</th><th>k</th></tr></thead><tbody>${rows}</tbody></table>
  </body></html>`);
  const p = await page.readPairs();
  assert.deepEqual(p.pairs.find((x) => x.label === "비밀번호"), { label: "비밀번호", value: "", source: "label-for", secret: true });
  assert.deepEqual(p.pairs.find((x) => x.label === "카드"), { label: "카드", value: "", source: "label-wrap", secret: true });
  assert.ok(!JSON.stringify(p).includes("s3cret") && !JSON.stringify(p).includes("4111"));
  assert.ok(p.secretsOmitted >= 2);
  assert.match(p.note, /secret field value\(s\) .* were left out/);
  assert.equal(p.pairs.find((x) => x.label === "숨김"), undefined);
  assert.equal(p.pairs.find((x) => x.label === "A B").value, "공유");
  assert.equal(p.pairs.find((x) => x.label === "검색어").source, "aria-label");
  const t = await page.readTables({ maxRows: 5 });
  assert.deepEqual(t.tables[0].headers, ["k", "k (2)"]);
  assert.equal(t.tables[0].rows.length, 5);
  assert.equal(t.tables[0].totalRows, 50);
  assert.equal(t.tables[0].truncated, true);
  const small = await page.readTables({ maxChars: 600 });
  assert.ok(JSON.stringify(small).length <= 700 && small.truncated);
  await assert.rejects(page.readTables({ maxRows: 0 }), /positive integer/);
  await assert.rejects(page.readPairs("#nope"), /no element matches/);
});

test("structureProbe is self-contained (no free identifiers besides document and builtins)", () => {
  const src = structureProbe.toString();
  assert.ok(!/\b(exports|require|import\(|__\w+)\b/.test(src), "compiled helper leaked into the probe");
});

test("readTables / readPairs go to the daemon's read probe: refs stay valid, no page.cdp, no main world (PoC)", async () => {
  const { setReadProbeSource } = await import("../dist/augment/read-probe.js");
  const { readProbeExpression } = await import("@wwt/protocol");
  const doc = parseHtml(fs.readFileSync(path.join(FIX, "quote-like.html"), "utf8"));
  const sent = [];
  // Modelled SDK page: page.cdp drops every snapshot ref (as the SDK's Page.cdp does) and evaluate is the main world.
  const page = {
    targetId: "T1",
    refsValid: true,
    async evaluate() {
      throw new Error("main world must not be used");
    },
    async cdp(method) {
      this.refsValid = false;
      throw new Error(`page.cdp must not be used (${method})`);
    },
    ...STRUCTURE_METHODS,
  };
  setReadProbeSource(async (targetId, probe, args) => {
    sent.push([targetId, probe, args]);
    const expr = readProbeExpression(probe, args);
    if (typeof expr !== "string") return { error: expr.error };
    globalThis.document = doc;
    try {
      return { value: JSON.parse(JSON.stringify(new Function(`return ${expr}`)())) };
    } finally {
      delete globalThis.document;
    }
  });
  try {
    const t = await page.readTables("#daily");
    assert.equal(t.tables[0].rows[0]["종가"], "71,500");
    const p = await page.readPairs();
    assert.ok(p.pairs.length > 0);
    assert.equal(page.refsValid, true, "a click by an earlier snapshot ref still works after the readers");
    assert.deepEqual(sent.map(([t, k]) => [t, k]), [["T1", "tables"], ["T1", "pairs"]]);
    assert.equal(sent[0][2].selector, "#daily");
    // The daemon's error comes back as the reader's error.
    setReadProbeSource(async () => ({ error: "BTWIN_TASK_SPACE_USER_IN_CONTROL: the user has control" }));
    await assert.rejects(page.readTables(), /user has control/);
  } finally {
    setReadProbeSource(undefined);
  }
});

test("readProbeExpression: only known keys and types pass; arguments are JSON, never code (PoC)", async () => {
  const { readProbeExpression } = await import("@wwt/protocol");
  const ok = { kind: "tables", maxTables: 20, maxRows: 200, maxPairs: 300, maxChars: 20000 };
  assert.equal(typeof readProbeExpression("tables", ok), "string");
  const inj = readProbeExpression("tables", { ...ok, selector: '"});fetch("http://127.0.0.1/x");({"' });
  assert.equal(typeof inj, "string");
  assert.ok(inj.endsWith(`(${JSON.stringify({ kind: "tables", selector: '"});fetch("http://127.0.0.1/x");({"', maxTables: 20, maxRows: 200, maxPairs: 300, maxChars: 20000 })})`), "the selector stays a JSON string");
  for (const bad of [{ ...ok, kind: "pairs" }, { ...ok, maxRows: "1;alert(1)" }, { ...ok, maxChars: 0 }, { ...ok, selector: "x".repeat(501) }, null, []]) {
    assert.equal(typeof readProbeExpression("tables", bad), "object", JSON.stringify(bad));
  }
  assert.ok(!readProbeExpression("tables", { ...ok, extra: "(() => 1)()" }).includes("extra"), "unknown keys are dropped");
  assert.equal(typeof readProbeExpression("text", { format: "eval", selector: null, maxChars: 100, limit: 1, itemChars: 300 }), "object");
  assert.equal(typeof readProbeExpression("state", {}), "object", "fixed probes take no arguments here");
});
