/**
 * Host API on the composed daemon real Chrome:
 * an app connects with @wwt/hostapi-client, lists and subscribes, sees an agent Space appear
 * (space.changed), takes over and gives back (control.changed / control.returned), acks,
 * gets a screencast frame, lists profiles. No window.show here (it would take the foreground).
 *
 *   node test/integration/hostapi.mjs
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { withRealBrowserLock } from "../lib/realbrowser-lock.mjs";
import { runWwt } from "./lib/wwt.mjs";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const dataRoot = mkdtempSync(join(tmpdir(), "wwt11-hostapi-"));
process.env.WWT_DATA_ROOT = dataRoot;
const imp = (p) => import(pathToFileURL(join(repo, p)).href);
const { composeDaemon } = await imp("packages/daemon/dist/compose/daemon.js");
const { readDaemonConfig } = await imp("packages/daemon/dist/compose/config.js");
const { HostApiClient } = await imp("packages/hostapi-client/dist/index.js");

const failures = [];
const ok = (c, what, d) => {
  process.stdout.write(`${c ? "ok  " : "FAIL"} ${what}${c || d === undefined ? "" : ` — ${JSON.stringify(d).slice(0, 300)}`}\n`);
  if (!c) failures.push(what);
};
const until = async (fn, ms = 10_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = fn();
    if (v) return v;
    await sleep(25);
  }
  return undefined;
};

await withRealBrowserLock({ owner: "hostapi", timeoutMs: 10 * 60_000 }, async () => {
  const serverName = `wwt11-hostapi-${process.pid}`;
  const config = { ...readDaemonConfig([`--server-name=${serverName}`], process.env), windowSize: { width: 800, height: 600 }, chromeIdleMs: 0 };
  const d = await composeDaemon({ config, log: () => {} });
  let app;
  try {
    app = await HostApiClient.connect({ serverName, launch: false, version: "test" });
    const notes = [];
    for (const m of ["space.changed", "space.closed", "control.changed", "control.returned"]) app.on(m, (p) => notes.push({ m, p }));
    const hello = await app.call("hostapi.hello", {}).catch((e) => ({ error: e.message }));
    ok(!hello.error, "hostapi.hello", hello);
    await app.call("spaces.subscribe", {});
    ok(d.hostapi.hasSubscriber(), "daemon sees a subscriber");
    const { createServer } = await import("node:http");
    const page = createServer((q, s) => s.end("<title>x</title><p id=c>0</p><script>let n=0;(function f(){c.textContent=++n;requestAnimationFrame(f)})()</script>"));
    await new Promise((res) => page.listen(0, "127.0.0.1", res));
    const url = `http://127.0.0.1:${page.address().port}/`;
    const r = await runWwt([`--server-name=${serverName}`, "nodejs"], { stdin: `const t = await taskSpace("hostapi"); await t.page("p1").goto(${JSON.stringify(url)}); console.log("SPACE", t.spaceId);`, timeoutMs: 90_000 });
    process.on("exit", () => page.close());
    const spaceId = Number(/SPACE (\d+)/.exec(r.stdout)?.[1]);
    ok(spaceId > 0, "agent creates a Space", r.stdout + r.stderr);
    ok(await until(() => notes.find((n) => n.m === "space.changed" && n.p.space?.id === spaceId)), "space.changed notification");
    const list = await app.call("spaces.list", {});
    ok(list.spaces?.some((s) => s.id === spaceId), "spaces.list has it", list);
    const t1 = await app.call("ownership.takeOver", { spaceId });
    ok(t1.ownership === "agentDelegatedToUser", "ownership.takeOver", t1);
    ok(await until(() => notes.find((n) => n.m === "control.changed")), "control.changed notification");
    const blocked = await runWwt([`--server-name=${serverName}`, "nodejs"], { stdin: `const t = await taskSpace(${spaceId}); try { await t.page("p1").evaluate(() => 1); console.log("NOT"); } catch (e) { console.log("BLOCKED", e.error_code); }`, timeoutMs: 60_000 });
    ok(/BLOCKED [A-Z]+_TASK_SPACE_USER_IN_CONTROL/.test(blocked.stdout), "agent blocked while the app holds control", blocked.stdout + blocked.stderr);
    const g = await app.call("ownership.giveBack", { spaceId });
    ok(g.ownership === "agent", "ownership.giveBack", g);
    const ret = await until(() => notes.find((n) => n.m === "control.returned"));
    ok(ret && ret.p.by === "user", "control.returned notification (by user)", ret?.p);
    ok(d.host.store.get(spaceId)?.resumePending === true, "resumePending set (no waiter)");
    await app.call("control.ack", { spaceId });
    ok(!d.host.store.get(spaceId)?.resumePending, "control.ack clears resumePending");
    const frames = [];
    const offFrame = app.onFrame?.((f) => frames.push(f), { autoAck: true });
    const st = await app.call("screencast.start", { spaceId, maxWidth: 640, maxHeight: 480, format: "jpeg", quality: 60, fps: 5 }).catch((e) => ({ error: e.message }));
    ok(!st.error && st.streamId, "screencast.start", st);
    ok(await until(() => frames.length > 0, 8000), "a screencast frame arrives", frames.length);
    if (st.streamId) await app.call("screencast.stop", { streamId: st.streamId });
    offFrame?.();
    const profiles = await app.call("profiles.list", {}).catch((e) => ({ error: e.message }));
    ok(Array.isArray(profiles.profiles) && profiles.profiles.some((p) => p.id === "default"), "profiles.list", profiles);
  } catch (e) {
    ok(false, "exception", String(e?.stack ?? e));
  } finally {
    app?.close();
    await d.close();
  }
});
for (let k = 0; k < 10; k++) {
  try {
    rmSync(dataRoot, { recursive: true, force: true });
    break;
  } catch {
    await sleep(500);
  }
}
process.stdout.write(`\nhostapi: ${failures.length ? `FAIL (${failures.length})` : "PASS"}\n`);
process.exit(failures.length ? 1 : 0);
