/**
 * Blocked page actions: on a local page built like a public procurement site (six notice popups
 * over the page, a top menu whose links have no box of their own and open on hover, check boxes the page draws
 * itself, a search "button" that is a `<div>`, an alert modal), every blocked action
 * - fails within about a second (default) instead of at its 3 s time-out, or at the time-out with `WWT_BLOCKED_FAST=0`;
 * - says what blocks it and what to do (close button selector, label, parent element to hover, modal's button);
 * and following those hints finishes the task (search: 3 rows). A loading overlay without buttons is still waited for.
 *
 *   node test/integration/blocked-actions.mjs [--out file.json]
 *
 * Composed daemon in this process, real Chrome (`test/lib/realbrowser-lock.mjs`), agent work as `wwt-browser nodejs`
 * scripts. Local fixture only (127.0.0.1).
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
const { withRealBrowserLock } = await import(pathToFileURL(join(root, "test/lib/realbrowser-lock.mjs")).href);
const { runWwt } = await import(pathToFileURL(join(here, "lib/wwt.mjs")).href);
const dataRoot = mkdtempSync(join(tmpdir(), "wwt-blocked-"));
process.env.WWT_DATA_ROOT = dataRoot;
const { composeDaemon } = await import(pathToFileURL(join(root, "packages/daemon/dist/compose/daemon.js")).href);
const { readDaemonConfig } = await import(pathToFileURL(join(root, "packages/daemon/dist/compose/config.js")).href);
const opt = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : dflt;
};

const PAGE = readFileSync(join(here, "fixtures", "blocked-actions.html"));
const srv = http.createServer((q, s) => (s.writeHead(200, { "content-type": "text/html; charset=utf-8" }), s.end(PAGE)));
await new Promise((r) => srv.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${srv.address().port}/`;

/** Agent script: blocked actions, then the task by following the hints. Prints `::r::<json>`. */
const SCRIPT = `
const out = [];
async function step(name, fn) {
  const t = Date.now();
  try { const v = await fn(); out.push({ name, ms: Date.now() - t, ok: true, v }); }
  catch (e) { out.push({ name, ms: Date.now() - t, ok: false, msg: String(e.message) }); }
}
const task = await taskSpace("blocked");
const page = task.page("p1");
await page.goto(${JSON.stringify(base)} + "#list");
await step("covered", () => page.click("#btnSearch"));
await step("covered-text", () => page.click("text=검색"));
await step("zero-box", () => page.click("text=입찰"));
await page.snapshot(); // refs: @1 is the "입찰" anchor (no box)
await step("ref-zero-box", () => page.click("@1"));
await step("ref-hover", () => page.hover("@1"));
await step("hidden-checkbox", async () => { await page.click('loc=role:checkbox[name="용역"]'); return await page.evaluate(() => document.getElementById("c2").checked); });
await step("hidden-checkbox-css", async () => { await page.click("#c3"); return await page.evaluate(() => document.getElementById("c3").checked); });
await step("label-with-link", () => page.click("#c4"));
await step("label-no-effect", () => page.click("#c5"));
await step("no-role", () => page.click('loc=role:button[name="검색"]'));
await page.evaluate(() => document.querySelectorAll(".w2window").forEach((w) => w.remove()));
await step("search-free", () => page.click("#btnSearch"));
await page.waitForTimeout(600);
await step("modal", () => page.click("#kw"));
await step("hidden-menu", () => page.click("#mnuBidList"));
// WebSquare alert (#_modal + w2window, appended after 5000 nodes) on a wrong date format
await page.click("#alertOk");
const sn0 = await page.snapshot(); const snap0 = String(sn0?.text ?? sn0);
const kwLine = snap0.split("\\n").find((l) => l.includes("textbox") && l.includes("ref="));
const ref = kwLine ? kwLine.slice(kwLine.indexOf("ref=") + 4).split(/[,\\]]/)[0] : "";
await page.fill("#fromDt", "2026-11-16");
await page.click("#btnSearch");
await page.waitForTimeout(500);
await step("ws-alert", () => page.click("#kw"));
// the same alert, the target by ref (the SDK's point call: "<div id=\"_modal\"> intercepts pointer events")
await step("ws-alert-ref", () => page.click("@" + ref));
await step("ws-alert-follow", async () => {
  const m = out.find((o) => o.name === "ws-alert").msg ?? "";
  const k = m.indexOf("close it first: page.click(");
  const a = k + "close it first: page.click(".length;
  await page.click(JSON.parse(m.slice(a, m.indexOf('")', a) + 1)));
  return await page.evaluate(() => !document.getElementById("_modal"));
});
await page.fill("#fromDt", "20261023");
// 25 "조회" buttons, one shown
await step("same-name", () => page.click("text=조회"));
await step("same-name-follow", async () => {
  const m = out.find((o) => o.name === "same-name").msg ?? "";
  const k = m.indexOf("[page.click(");
  const a = k + "[page.click(".length;
  const sel = JSON.parse(m.slice(a, m.indexOf('")', a) + 1));
  await page.click(sel);
  return sel;
});
// the task, by the hints
await page.goto(${JSON.stringify(base)});
const hintOf = async (fn) => { try { await fn(); return ""; } catch (e) { return String(e.message); } };
const arg = (text, call) => { const k = text.indexOf(call + "("); if (k < 0) return null; const a = k + call.length + 1; return JSON.parse(text.slice(a, text.indexOf('")', a) + 1)); };
await step("task", async () => {
  await page.goto(${JSON.stringify(base)} + "#list");
  // popups: the shared close selector, one per popup
  const covered = await hintOf(() => page.click("#btnSearch"));
  const shared = /"([^"]+)" matches (\\d+) such buttons/.exec(covered);
  if (!shared) throw new Error("no shared close selector: " + covered);
  for (let i = 0; i < Number(shared[2]); i++) await page.click(shared[1] + " >> nth=0");
  await page.evaluate(() => { location.hash = ""; });
  const menu = await hintOf(() => page.click("#mnuBidList"));
  await page.hover(arg(menu, "page.hover"));
  await page.click("#mnuBidList");
  const box = await hintOf(() => page.click('loc=role:checkbox[name="용역"]'));
  if (box) await page.click(arg(box, "page.click")); // with the label fallback (default) the first click did it
  await page.fill("#kw", "LMS");
  await page.fill("#fromDt", "20261116");
  await page.fill("#toDt", "20261122");
  const btn = await hintOf(() => page.click('loc=role:button[name="검색"]'));
  await page.click(arg(btn, "page.click"));
  await page.waitForTimeout(600);
  const modal = await hintOf(() => page.click("#kw"));
  await page.click(arg(modal, "page.click"));
  return await page.evaluate(() => Array.from(document.querySelectorAll("#res tbody tr")).map((r) => r.cells[0].textContent));
});
await page.evaluate(() => { const o = document.createElement("div"); o.textContent = "처리중"; o.style.cssText = "position:fixed;inset:0;background:#fff8;z-index:99"; document.body.appendChild(o); setTimeout(() => o.remove(), 1200); });
await step("loading-overlay", () => page.click("#btnSearch"));
console.log("::r::" + JSON.stringify(out));
`;

const EXPECT = {
  covered: /receive input; <div> intercepts pointer events; element is covered by popup "공지사항 \d" <div id="notice\d"> page says: "시스템 점검 안내 \d" and \d more layers .*close it first: page\.click\("#notice\d \.w2window_close"\).*"\.w2window \.w2window_close" matches 6 such buttons/,
  "covered-text": /^page\.click (failed after|timed out after) \d+ms: Locator text=검색 .*receive input; .*intercepts pointer events; element is covered by popup/,
  "zero-box": /element has a zero-sized box, but its text is drawn at \(\d+,\d+\); page\.mouse\.click\(\d+, \d+\) reaches it; it has a hidden menu <ul class="dep2"> \(입찰공고목록, 사전규격\)/,
  "ref-zero-box": /^page\.click (failed after|timed out after) \d+ms: .*element has a zero-sized box, but its text is drawn at \(\d+,\d+\).*hidden menu <ul class="dep2">/,
  "ref-hover": /^page\.hover (failed after|timed out after) \d+ms: .*element has a zero-sized box, but its text is drawn at/,
  "hidden-checkbox": /element is a hidden check box \(the page draws its own\); click its label instead: page\.click\("label\[for=\\"c2\\"\]"\) \("용역"\)/,
  "no-role": /no element has role "button" with that name, but 1 visible element shows "검색": <div id="btnSearch"> \(no role\); use page\.click\("#btnSearch"\)/,
  modal: /a modal is open: "수의시담 안내" <div id="alertPop"> page says: "수의시담 공고는 별도 메뉴에서 확인하십시오\."; its backdrop <div id="modalBg"> covers the page; close it first: page\.click\("#alertOk"\) \("확인"\)/,
  "ws-alert": /<div id="_modal"> intercepts pointer events; a modal is open: "안내 메시지" <div id="mf_wfm_container_wq_uuid_4721_alert"> page says: "yyyyMMdd 날짜 형식이 맞지 않습니다\."; its backdrop <div id="_modal"> covers the page; close it first: page\.click\("#mf_wfm_container_wq_uuid_4721_alert [^"]+"\) \("확인"\)/,
  "ws-alert-ref": /^page\.click (failed after|timed out after) \d+ms: .*<div id="_modal"> intercepts pointer events; a modal is open: "안내 메시지" .* page says: "yyyyMMdd 날짜 형식이 맞지 않습니다\."; .*close it first: page\.click\("#mf_wfm_container_wq_uuid_4721_alert [^"]+"\) \("확인"\)/,
  "same-name": /Locator text=조회 matched 25 elements \(2 visible, 23 hidden\)\. Candidates: 1\. button \[page\.click\("[^"]+"\)\] "조회" \(visible\); 2\. button \[page\.click\("[^"]+"\)\] "조회" \(visible\); 3\. button "조회" \(hidden\)/,
  "hidden-menu": /element is inside <ul class="dep2"> that is not shown \(display: none\); it is probably a menu that opens on hover: open it first with page\.hover\("ul\.gnb > li:nth-of-type\(1\)"\) \(over "입찰"\)/,
};
const EARLY = ["covered", "covered-text", "zero-box", "ref-zero-box", "ref-hover", "hidden-checkbox", "modal", "hidden-menu", "ws-alert", "ws-alert-ref"];

const results = { at: new Date().toISOString(), runs: {}, failures: [] };
const check = (mode, ok, what, detail) => {
  if (!ok) results.failures.push({ mode, what, detail });
  console.log(`${ok ? "PASS" : "FAIL"} [${mode}] ${what}${ok ? "" : " " + JSON.stringify(detail).slice(0, 400)}`);
};

async function run(mode) {
  if (mode === "off") process.env.WWT_BLOCKED_FAST = "0";
  else delete process.env.WWT_BLOCKED_FAST;
  const serverName = `wwt-blocked-${mode}-${process.pid}`;
  const config = { ...readDaemonConfig([`--server-name=${serverName}`], process.env), windowSize: { width: 1100, height: 800 }, chromeIdleMs: 0 };
  const d = await composeDaemon({ config, log: () => {} });
  try {
    const t0 = Date.now();
    const r = await runWwt([`--server-name=${serverName}`, "nodejs"], { stdin: SCRIPT, env: { ...process.env }, timeoutMs: 240_000 });
    const m = /::r::(.*)/.exec(r.stdout);
    if (!m) return check(mode, false, "script output", (r.stdout + r.stderr).slice(-800));
    const steps = Object.fromEntries(JSON.parse(m[1]).map((s) => [s.name, s]));
    results.runs[mode] = { steps, totalMs: Date.now() - t0 };
    // label fallback (default on with the early failure): the hidden check box is clicked through its label
    if (mode === "on") {
      for (const n of ["hidden-checkbox", "hidden-checkbox-css"]) check(mode, steps[n]?.ok === true && steps[n].v === true, `${n}: the label is clicked instead and the box is checked`, steps[n]);
      check(mode, /page\.click: clicked label "용역" \(label\[for="c2"\]\) instead of the hidden check box #c2/.test(r.stderr), "the fallback is reported on stderr", r.stderr.slice(-600));
      check(mode, steps["label-with-link"]?.ok === false && /click its label instead/.test(steps["label-with-link"].msg), "a label with a link inside is not clicked for you", steps["label-with-link"]);
      check(mode, steps["label-no-effect"]?.ok === false && /cannot receive input; element has a zero-sized bounding box; element is a hidden check box/.test(steps["label-no-effect"].msg), "a label click that does not check the box keeps the original error", steps["label-no-effect"]);
    } else check(mode, steps["hidden-checkbox-css"]?.ok === false, "hidden-checkbox-css: no fallback without the early failure", steps["hidden-checkbox-css"]);
    for (const [name, re] of Object.entries(EXPECT)) {
      if (mode === "on" && name === "hidden-checkbox") continue;
      const s = steps[name];
      check(mode, !!s && !s.ok && re.test(s.msg), `${name}: says what blocks it and what to do`, s);
      if (EARLY.includes(name) && !(mode === "on" && name === "hidden-checkbox")) {
        if (mode === "on") check(mode, !!s && s.ms < 1500, `${name}: fails early (${s?.ms} ms)`, s?.ms);
        else check(mode, !!s && s.ms >= 2900, `${name}: waits for the time-out (${s?.ms} ms)`, s?.ms);
      }
    }
    check(mode, steps["ws-alert-follow"]?.ok === true && steps["ws-alert-follow"].v === true, "the alert's button from the hint closes it", steps["ws-alert-follow"]);
    check(mode, steps["same-name-follow"]?.ok === true, "the visible one's selector from the hint works", steps["same-name-follow"]);
    check(mode, steps.task?.ok && JSON.stringify(steps.task.v) === JSON.stringify(["R26BK0100", "R26BK0102", "R26BK0105"]), "following the hints finishes the task", steps.task);
    check(mode, steps["loading-overlay"]?.ok === true && steps["loading-overlay"].ms >= 1000, "a loading overlay without buttons is waited for", steps["loading-overlay"]);
  } finally {
    await d.close();
  }
}

await withRealBrowserLock({ owner: "blocked-actions", timeoutMs: 30 * 60_000 }, async () => {
  await run("on");
  await run("off");
}).catch((e) => results.failures.push({ mode: "setup", what: "exception", detail: String(e?.stack ?? e) }));
delete process.env.WWT_BLOCKED_FAST;
srv.close();
const out = opt("out", join(here, "results", `blocked-actions-${results.at.replace(/[:.]/g, "-")}.json`));
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify(results, null, 2));
rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
const ms = (m) => Object.values(results.runs[m]?.steps ?? {}).filter((s) => EARLY.includes(s.name)).reduce((a, s) => a + s.ms, 0);
console.log(`\nblocked-actions: ${results.failures.length} failed checks; blocked steps on ${ms("on")} ms, off ${ms("off")} ms → ${out}`);
process.exit(results.failures.length ? 1 : 0);
