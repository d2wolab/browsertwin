// An empty page.evaluate answer on a page that is still drawing runs once more (empty-read.ts).
import assert from "node:assert/strict";
import test from "node:test";

const { setReadProbeSource } = await import("../dist/augment/read-probe.js");
const { emptyRead, withEmptyReadRetry, setEmptyReadSink } = await import("../dist/augment/empty-read.js");

/** A read probe source: `ready` and `quiet` answers, with the calls recorded. */
function source({ doc, ready = { text: 40, url: "https:", ready: "complete" }, quiet = { reacted: true } }) {
  const asked = [];
  setReadProbeSource(async (targetId, probe, args) => {
    asked.push(probe === "ref" ? args.op : `${probe}:${args.capMs}`);
    if (probe === "ref") return { value: ready };
    if (probe === "quiet") return { value: { settled: true, waitedMs: 10, version: 1, url: "https://x/", doc, ...(args.capMs > 0 ? quiet : {}) } };
    return { error: "no" };
  });
  return asked;
}

test("emptyRead: only an empty list or a blank string", () => {
  for (const v of [[], "", "  \n"]) assert.equal(emptyRead(v), true, JSON.stringify(v));
  for (const v of [undefined, null, 0, false, {}, [0], "x"]) assert.equal(emptyRead(v), false, JSON.stringify(v));
});

test("a young page that changed: one more run, and one line says so", async (t) => {
  const lines = [];
  setEmptyReadSink((l) => lines.push(l));
  const asked = source({ doc: Date.now() - 500 });
  t.after(() => (setReadProbeSource(undefined), setEmptyReadSink(undefined)));
  let n = 0;
  const ev = withEmptyReadRetry(async () => (n++ === 0 ? [] : ["무료배송", "오늘출발"]));
  const r = await ev.call({ targetId: "T1" }, () => 1);
  assert.deepEqual(r, ["무료배송", "오늘출발"]);
  assert.equal(n, 2);
  assert.ok(asked.some((a) => a.startsWith("quiet:2000")), asked.join());
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^\[btwin\] page\.evaluate answered \[\] while the page was still drawing; it ran once more/);
});

test("an old, complete page with text: really empty, no wait, no second run", async (t) => {
  const asked = source({ doc: Date.now() - 60_000 });
  t.after(() => setReadProbeSource(undefined));
  let n = 0;
  const ev = withEmptyReadRetry(async () => (n++, []));
  assert.deepEqual(await ev.call({ targetId: "T1" }), []);
  assert.equal(n, 1);
  assert.ok(!asked.some((a) => a.startsWith("quiet:2000")), "no settle wait");
});

test("a page that did not change while waiting: the first answer, once", async (t) => {
  source({ doc: Date.now() - 500, quiet: { reacted: false } });
  t.after(() => setReadProbeSource(undefined));
  let n = 0;
  const ev = withEmptyReadRetry(async () => (n++, ""));
  assert.equal(await ev.call({ targetId: "T1" }), "");
  assert.equal(n, 1);
});

test("a loading line only (old document) counts as drawing", async (t) => {
  source({ doc: Date.now() - 60_000, ready: { text: 14, url: "https:", ready: "complete", loading: true } });
  t.after(() => setReadProbeSource(undefined));
  let n = 0;
  const ev = withEmptyReadRetry(async () => (n++ === 0 ? [] : [1]));
  assert.deepEqual(await ev.call({ targetId: "T1" }), [1]);
});

test("non-empty, undefined and errors are untouched; WWT_EMPTY_READ_RETRY=0 is off", async (t) => {
  source({ doc: Date.now() - 100 });
  t.after(() => (setReadProbeSource(undefined), delete process.env.WWT_EMPTY_READ_RETRY));
  let n = 0;
  const side = withEmptyReadRetry(async () => void n++);
  assert.equal(await side.call({ targetId: "T1" }), undefined);
  assert.equal(n, 1, "a function that returned nothing is never run twice");
  await assert.rejects(withEmptyReadRetry(async () => { throw new Error("boom"); }).call({ targetId: "T1" }), /boom/);
  process.env.WWT_EMPTY_READ_RETRY = "0";
  let m = 0;
  await withEmptyReadRetry(async () => (m++, [])).call({ targetId: "T1" });
  assert.equal(m, 1);
});
