/**
 * "What changed" after an action (LITE 25), on a local page (127.0.0.1 only):
 * - an access-denied page after goto (HTTP 403),
 * - URL change (hash link), a WebSquare-style alert that appears 200 ms after the click (no role), a new tab,
 *   the row count of the result grid, new error text, a browser alert();
 * - the receipt keeps its shape (`changes` is not enumerable) and one `[btwin] after …` line goes to stderr;
 * - `BTWIN_ACTION_DIFF=0` turns it off;
 * - time per action with the report on and off (fill: no second look; click that changes nothing: the second look).
 *
 *   node test/integration/action-diff.mjs [--out file.json]
 *
 * Composed daemon in this process, real Chrome (`test/lib/realbrowser-lock.mjs`), temporary data root.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
const { withRealBrowserLock, defaultDataRoot } = await import(pathToFileURL(join(root, "test/lib/realbrowser-lock.mjs")).href);
// The shared lock lives in the default data root (as the other real-browser runs take it), not in this run's temporary one.
const lockRoot = defaultDataRoot();
const { runWwt } = await import(pathToFileURL(join(here, "lib/wwt.mjs")).href);
const dataRoot = mkdtempSync(join(tmpdir(), "wwt-action-diff-"));
process.env.WWT_DATA_ROOT = dataRoot;
const { composeDaemon } = await import(pathToFileURL(join(root, "packages/daemon/dist/compose/daemon.js")).href);
const { readDaemonConfig } = await import(pathToFileURL(join(root, "packages/daemon/dist/compose/config.js")).href);
const opt = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : dflt;
};

const PAGE = readFileSync(join(here, "fixtures", "action-diff.html"));
const DENIED = "<!doctype html><title>Access Denied</title><h1>Access Denied</h1><p>You don't have permission to access this page.</p>";
const srv = http.createServer((q, s) => {
  if (q.url.startsWith("/denied")) return void (s.writeHead(403, { "content-type": "text/html; charset=utf-8" }), s.end(DENIED));
  s.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  s.end(PAGE);
});
await new Promise((r) => srv.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${srv.address().port}/`;

const SCRIPT = `
const out = {};
const task = await taskSpace("action diff");
const page = task.page("p1");
const rec = async (name, fn) => {
  const t = Date.now();
  try {
    const r = await fn();
    out[name] = { ms: Date.now() - t, changes: (r && r.changes) || [], keys: r ? Object.keys(r) : null, json: JSON.stringify(r) };
  } catch (e) { out[name] = { ms: Date.now() - t, error: String(e.message) }; }
};
await rec("denied", () => page.goto(${JSON.stringify(base + "denied")}));
await page.goto(${JSON.stringify(base)});
await rec("url", () => page.click("#toNext"));
await rec("late-alert", () => page.click("#btnSearch"));
await rec("late-read", () => page.evaluate(() => document.querySelectorAll("#grid tbody tr").length));
await page.click(".btn_ok");
await rec("error-text", () => page.click("#btnValidate"));
await page.selectOption("#org", "a");
await rec("rows", () => page.click("#btnSearch"));
await rec("new-tab", () => page.click("#newTab"));
const times = (arr) => arr.sort((a, b) => a - b)[Math.floor(arr.length / 2)];
const fills = [];
for (let i = 0; i < 15; i++) { const t = Date.now(); await page.fill("#kw", "x" + i); fills.push(Date.now() - t); }
await page.evaluate(() => { document.getElementById("nothing").onclick = null; });
const idle = [];
for (let i = 0; i < 100; i++) { const t = Date.now(); await page.click("#nothing"); idle.push(Date.now() - t); }
const changing = [];
for (let i = 0; i < 5; i++) { const t = Date.now(); await page.click(i % 2 ? "#btnClear" : "#btnSearch"); changing.push(Date.now() - t); }
const mean = (a) => Math.round(a.reduce((x, y) => x + y, 0) / a.length);
out.timing = { fillMedian: times([...fills]), idleClickMedian: times([...idle]), idleClickMean: mean(idle), idleClickMax: Math.max(...idle), changingClickMedian: times([...changing]) };
// last: a browser alert() leaves the page waiting for an answer
await rec("browser-alert", async () => {
  await page.evaluate(() => { document.getElementById("nothing").onclick = () => alert("저장되었습니다"); });
  return page.click("#nothing");
});
console.log("::r::" + JSON.stringify(out));
try { await task.finish({ keep: [] }); } catch {}
`;

const results = { at: new Date().toISOString(), runs: {}, failures: [] };
const check = (mode, ok, what, detail) => {
  if (!ok) results.failures.push({ mode, what, detail });
  console.log(`${ok ? "PASS" : "FAIL"} [${mode}] ${what}${ok ? "" : " " + JSON.stringify(detail).slice(0, 500)}`);
};
const has = (s, re) => !!s && Array.isArray(s.changes) && s.changes.some((c) => re.test(c.text));

async function run(mode) {
  // The script process gets the daemon's environment (the CLI caller's is never forwarded): set it here.
  if (mode === "off") process.env.BTWIN_ACTION_DIFF = "0";
  else delete process.env.BTWIN_ACTION_DIFF;
  const env = { ...process.env };
  const serverName = `wwt-action-diff-${mode}-${process.pid}`;
  const config = { ...readDaemonConfig([`--server-name=${serverName}`], process.env), windowSize: { width: 1100, height: 800 }, chromeIdleMs: 0 };
  const d = await composeDaemon({ config, log: () => {} });
  try {
    const r = await runWwt([`--server-name=${serverName}`, "nodejs"], { stdin: SCRIPT, env, timeoutMs: 180_000 });
    const m = /::r::(.*)/.exec(r.stdout);
    if (!m) return check(mode, false, "script output", (r.stdout + r.stderr).slice(-800));
    const s = JSON.parse(m[1]);
    const lines = r.stderr.split("\n").filter((l) => l.startsWith("[btwin] "));
    results.runs[mode] = { steps: s, lines };
    if (mode === "on") {
      check(mode, has(s.denied, /^access denied page \(HTTP 403, title "Access Denied"/), "access-denied page after goto", s.denied);
      check(mode, has(s.url, /^URL http:\/\/127\.0\.0\.1:\d+\/ → http:\/\/127\.0\.0\.1:\d+\/#next$/), "URL change", s.url);
      // The alert comes 200 ms after the click: with the action (settle >= 200) or before the next read ("later").
      const lateLine = lines.find((l) => l.startsWith('[btwin] later, after page.click("#btnSearch")'));
      results.runs[mode].lateLine = lateLine;
      check(mode, has(s["late-alert"], /^dialog shown: ".*기관구분을\(를\) 선택해 주세요.*" \(controls: .*"확인"/) || /dialog shown: ".*기관구분을\(를\) 선택해 주세요.*" \(controls: .*"확인"/.test(lateLine ?? ""), "late WebSquare alert with its control", { step: s["late-alert"], lateLine });
      check(mode, has(s["late-alert"], /rows in table#grid: 10 → 0/), "grid rows 10 → 0 next to the alert", s["late-alert"]);
      check(mode, has(s["error-text"], /new message: "검색어를 입력하세요"/), "new error text", s["error-text"]);
      check(mode, has(s.rows, /rows in table#grid: 0 → 3/), "row count change", s.rows);
      check(mode, has(s["new-tab"], /new tab: page p\d/), "new tab", s["new-tab"]);
      check(mode, has(s["browser-alert"], /browser alert: "저장되었습니다"/), "browser alert()", s["browser-alert"]);
      check(mode, s.url?.json === "{}" || !s.url?.keys?.includes("changes"), "receipt shape unchanged (changes not enumerable)", s.url);
      check(mode, lines.some((l) => l.includes('page.click("#btnSearch")') && l.includes("기관구분")), "stderr line printed", lines);
    } else {
      check(mode, Object.values(s).every((x) => !x.changes || x.changes.length === 0), "off: no changes", s);
      check(mode, lines.length === 0, "off: no line", lines);
    }
  } finally {
    await d.close();
    delete process.env.BTWIN_ACTION_DIFF;
  }
}

// One lock per run, released in between, so a short run of another session can go between them.
for (const mode of ["on", "off"]) {
  await withRealBrowserLock({ owner: `action-diff ${mode}`, dataRoot: lockRoot, timeoutMs: 30 * 60_000 }, () => run(mode)).catch((e) =>
    results.failures.push({ mode, what: "exception", detail: String(e?.stack ?? e) }),
  );
}
srv.close();
const t = (m) => results.runs[m]?.steps?.timing ?? {};
results.timing = { on: t("on"), off: t("off") };
const out = opt("out", join(here, "results", `action-diff-${results.at.replace(/[:.]/g, "-")}.json`));
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify(results, null, 2));
rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
console.log(`\naction-diff: ${results.failures.length} failed checks; timing on ${JSON.stringify(t("on"))} off ${JSON.stringify(t("off"))} → ${out}`);
process.exit(results.failures.length ? 1 : 0);
