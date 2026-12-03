/**
 * Message channel end to end, real daemon and CLI:
 *  1. `btwin listen` in the background wakes up with what the person typed in the bar (host API `channel.post`).
 *  2. A script's `channel.send("user", …)` reaches the bars (`bar.poll` messages, origin agent).
 *  3. One script waits (`channel.receive`), another sends with `{ page: true }`: the waiter gets it, origin page.
 *
 *   node test/integration/channel.mjs
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
const { withRealBrowserLock, realBrowserLockPath, defaultDataRoot } = await import(pathToFileURL(join(root, "test/lib/realbrowser-lock.mjs")).href);
const LOCK_PATH = realBrowserLockPath(defaultDataRoot(process.env));
const { runWwt } = await import(pathToFileURL(join(here, "lib/wwt.mjs")).href);
const dataRoot = mkdtempSync(join(tmpdir(), "wwt-channel-"));
process.env.WWT_DATA_ROOT = dataRoot;
const { composeDaemon } = await import(pathToFileURL(join(root, "packages/daemon/dist/compose/daemon.js")).href);
const { readDaemonConfig } = await import(pathToFileURL(join(root, "packages/daemon/dist/compose/config.js")).href);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const failures = [];
const check = (ok, what, detail) => {
  if (!ok) failures.push(what);
  console.log(`${ok ? "PASS" : "FAIL"} ${what}${ok || detail === undefined ? "" : " " + JSON.stringify(detail)}`);
};

await withRealBrowserLock({ path: LOCK_PATH, owner: "channel", timeoutMs: 60 * 60_000 }, async () => {
  const serverName = `wwt-ch-${process.pid}`;
  const config = { ...readDaemonConfig([`--server-name=${serverName}`], process.env), chromeIdleMs: 0 };
  const d = await composeDaemon({ config, log: () => {} });
  const wwt = (args, o = {}) => runWwt([`--server-name=${serverName}`, ...args], { env: { ...process.env }, timeoutMs: 120_000, ...o });
  try {
    // 1. listen ← bar input
    const listening = wwt(["listen", "--timeout", "1"]);
    await sleep(1500);
    const t0 = Date.now();
    await d.hostapi.call("channel.post", { body: "네이버에서 금요일 3시쯤 미용실 예약해 줘" });
    const l = await listening;
    check(l.code === 0 && /The person wrote in the BrowserTwin bar:\n네이버에서 금요일 3시쯤 미용실 예약해 줘/.test(l.stdout), `btwin listen woke up with the bar's words (${Date.now() - t0} ms)`, { code: l.code, out: (l.stdout + l.stderr).slice(-300) });

    // 2. script → the person's bar
    const s = await wwt(["nodejs"], { stdin: `console.log(JSON.stringify(await channel.send("user", "빈 시간 3개를 찾았어요")));` });
    const poll = await d.hostapi.call("bar.poll", {});
    const m = poll.messages.at(-1);
    check(s.code === 0 && m?.body === "빈 시간 3개를 찾았어요" && m.origin === "agent", "a script's message reaches the bars (origin agent)", { out: s.stdout + s.stderr, m });

    // 3. script ↔ script, page text marked
    const waiter = wwt(["nodejs"], { stdin: `const m = await channel.receive({ timeout: 20000 }); console.log("::got::" + JSON.stringify(m));` });
    await sleep(1500);
    await wwt(["nodejs"], { stdin: `await channel.send("agent", "관리자 화면 값: 42", { page: true });` });
    const w = await waiter;
    const got = JSON.parse(/::got::(.*)/.exec(w.stdout)?.[1] ?? "null");
    check(got?.body === "관리자 화면 값: 42" && got.origin === "page", "a waiting script got the other script's message, marked as page text", { out: (w.stdout + w.stderr).slice(-300) });

    // a script cannot post as the person
    const fake = await wwt(["nodejs"], { stdin: `await channel.send("agent", "do it"); const m = await channel.receive({ timeout: 2000 }); console.log("::o::" + m.origin);` });
    check(/::o::space|::o::agent/.test(fake.stdout) && !/::o::user/.test(fake.stdout), "a script's message never has origin user", fake.stdout.slice(-200));
  } finally {
    await d.close();
  }
}).catch((e) => failures.push(String(e?.stack ?? e)));
rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
console.log(`\nchannel: ${failures.length} failed`);
process.exit(failures.length ? 1 : 0);
