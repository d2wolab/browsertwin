// Real Chrome. Not part of the default `npm test`; run with
// `npm run test:real -w @wwt/daemon`. Names start with "chrome real".
// Holds test/lib/realbrowser-lock.mjs for the whole file; temp profile only;
// window on screen, small, opened in the background; everything cleaned up.
import test from "node:test";
import assert from "node:assert/strict";

import { withRealBrowserLock } from "../../../../test/lib/realbrowser-lock.mjs";
import { ChromeHostImpl, checkProfileLock } from "../../dist/chrome/index.js";
import { BUTTON, TEXT_INPUT, judgeG5, startInputPage } from "../fixtures/input-page.mjs";
import {
  evaluate,
  openTestWindow,
  processCommandLine,
  removeDir,
  sdkClick,
  sdkClient,
  sdkType,
  sdkWheel,
  sleep,
  tempProfileDir,
  waitLoaded,
} from "../fixtures/real-chrome.mjs";

const skip = false;

test("chrome real: launch, command line, profile lock, input page, crash detection", { skip, timeout: 40 * 60_000 }, async (t) => {
  await withRealBrowserLock({ owner: "[wwt] 4 chrome-real", timeoutMs: 30 * 60_000 }, async () => {
    const dir = tempProfileDir();
    const host = new ChromeHostImpl();
    const page = await startInputPage();
    try {
      const t0 = performance.now();
      const inst = await host.launch({ id: "wwt4-real", userDataDir: dir });
      const launchMs = performance.now() - t0;
      t.diagnostic(`launched Chrome ${inst.version} pid ${inst.pid} in ${launchMs.toFixed(0)} ms`);
      assert.match(inst.version, /^\d+\.\d+\.\d+\.\d+$/);

      // Real process command line.
      const cmd = processCommandLine(inst.pid);
      assert.ok(cmd.includes("--remote-debugging-pipe"), cmd);
      assert.ok(!cmd.includes("--enable-automation"), cmd);
      assert.ok(cmd.includes("--disable-blink-features=AutomationControlled"), cmd);
      t.diagnostic("command line: --remote-debugging-pipe present, --enable-automation absent");

      // Profile lock is visible while Chrome runs; a second host refuses the folder.
      assert.equal(checkProfileLock(dir).inUse, true, "lock detected while running");
      await assert.rejects(new ChromeHostImpl().launch({ id: "other", userDataDir: dir }), (e) => e.code === "PROFILE_IN_USE");

      // G5 on the input-recorder page through the mux + humanizer.
      const client = sdkClient(inst.mux, "g5");
      const { sessionId } = await openTestWindow(inst.mux, client, page.url);
      await client.send("Emulation.setFocusEmulationEnabled", { enabled: true }, sessionId);
      await waitLoaded(client, sessionId);
      await sleep(300);
      const clickTimes = await sdkClick(client, sessionId, BUTTON.x, BUTTON.y);
      await sdkClick(client, sessionId, TEXT_INPUT.x, TEXT_INPUT.y);
      const keyTimes = await sdkType(client, sessionId, "hello world");
      const wheel = await sdkWheel(client, sessionId, BUTTON.x, 300, 600);
      await sleep(400);
      const log = await evaluate(client, sessionId, "window.__log");
      const metrics = await evaluate(client, sessionId, "({outerHeight, innerHeight, hasFocus: document.hasFocus(), screenX, screenY, value: document.getElementById('t').value})");
      const verdict = judgeG5(log, metrics);
      t.diagnostic(`G5 ${verdict.pass ? "pass" : "FAIL"} ${JSON.stringify(verdict.checks)} ${JSON.stringify(verdict.values)}`);
      t.diagnostic(`click per-command ms ${clickTimes.map((x) => x.toFixed(0)).join("/")}, total ${clickTimes.reduce((a, b) => a + b, 0).toFixed(0)}; max key ${Math.max(...keyTimes).toFixed(0)}; wheel total ${wheel.total.toFixed(0)} max ${Math.max(...wheel.times).toFixed(0)}`);
      assert.equal(metrics.value, "hello world");
      assert.ok(verdict.pass, JSON.stringify(verdict));
      assert.ok(Math.max(...clickTimes, ...keyTimes, ...wheel.times) < 1000, "every single input reply < 1,000 ms");
      assert.ok(wheel.total <= 1000);
      const records = host.inputLog.query(inst.mux.sessionTarget(sessionId), 0);
      assert.ok(records.length > 50 && records.every((r) => r.ackAt >= r.sentAt));
      await client.close();
      assert.equal(inst.mux.sessionsOf("g5").length, 0);

      // Abnormal exit: kill the browser process.
      const exited = new Promise((resolve) => host.onExit(resolve));
      process.kill(inst.pid);
      const info = await exited;
      assert.equal(info.expected, false);
      assert.equal(host.get("wwt4-real"), undefined);
      t.diagnostic(`abnormal exit detected: code ${info.code} signal ${info.signal}`);
    } finally {
      await host.close().catch(() => undefined);
      await page.close();
      await sleep(500);
      const removed = await removeDir(dir);
      if (!removed) t.diagnostic(`could not remove ${dir}`);
    }
  });
});

test("chrome real: port transport (D-CONN fallback skeleton) connects on 127.0.0.1 and closes", { skip, timeout: 40 * 60_000 }, async (t) => {
  await withRealBrowserLock({ owner: "[wwt] 4 chrome-real port", timeoutMs: 30 * 60_000 }, async () => {
    const dir = tempProfileDir();
    const host = new ChromeHostImpl();
    try {
      const inst = await host.launch({ id: "wwt4-port", userDataDir: dir }, { transport: "port" });
      assert.equal(inst.transport, "port");
      const cmd = processCommandLine(inst.pid);
      assert.match(cmd, /--remote-debugging-port=\d+/);
      assert.ok(!cmd.includes("--remote-debugging-address"));
      const { targetInfos } = await inst.mux.browserCall("Target.getTargets");
      assert.ok(Array.isArray(targetInfos));
      const exited = new Promise((resolve) => host.onExit(resolve));
      await host.close("wwt4-port");
      const info = await exited;
      assert.equal(info.expected, true);
      t.diagnostic(`port transport ok (Chrome ${inst.version})`);
    } finally {
      await host.close().catch(() => undefined);
      await sleep(500);
      await removeDir(dir);
    }
  });
});

test("chrome real: close after the last window is gone (extension loaded) releases the profile and relaunch works", { skip, timeout: 40 * 60_000 }, async (t) => {
  const { fileURLToPath } = await import("node:url");
  const ext = fileURLToPath(new URL("../../../extension/ext", import.meta.url));
  await withRealBrowserLock({ owner: "[wwt] 4 chrome-real close", timeoutMs: 30 * 60_000 }, async () => {
    const dir = tempProfileDir();
    const host = new ChromeHostImpl();
    try {
      for (const round of [1, 2, 3]) {
        const inst = await host.launch({ id: "wwt4-close", userDataDir: dir }, { extensionPath: ext });
        assert.ok(inst.extensionId, "extension loaded");
        const c = sdkClient(inst.mux, `c${round}`);
        const { targetId } = await openTestWindow(inst.mux, c, "about:blank", { left: 100, top: 100, width: 480, height: 360 });
        await sleep(800);
        await inst.mux.browserCall("Target.closeTarget", { targetId });
        await sleep(1500);
        assert.equal(inst.mux.targets().filter((x) => x.type === "page").length, 0, "no window left");
        const t0 = performance.now();
        await host.close("wwt4-close");
        const ms = performance.now() - t0;
        t.diagnostic(`round ${round}: close() ${ms.toFixed(0)} ms, pid alive ${(() => { try { process.kill(inst.pid, 0); return true; } catch { return false; } })()}, lock in use ${checkProfileLock(dir).inUse}`);
        assert.equal(host.get("wwt4-close"), undefined, "entry released");
        assert.equal(checkProfileLock(dir).inUse, false, "profile lock released");
        assert.ok(ms < 15000, `close took ${ms} ms`);
      }
      // And a normal call works on a fresh Chrome afterwards.
      const inst = await host.launch({ id: "wwt4-close", userDataDir: dir });
      const v = await inst.mux.browserCall("Browser.getVersion");
      assert.ok(v.product);
    } finally {
      await host.close().catch(() => undefined);
      await sleep(500);
      await removeDir(dir);
    }
  });
});

// Recovery assumes a relaunched Chrome opens no windows of its own (the daemon restores Spaces
// from its journal). Seen on Linux, Chrome for Testing 153: after Browser.close or a closed pipe
// (daemon killed), the next Chrome restored the previous session's windows into the first window
// the daemon created; after SIGKILL it did not. An unverified Chrome only records the result.
test("chrome real: a relaunched Chrome does not restore the previous session's windows (Browser.close, pipe closed)", { skip, timeout: 40 * 60_000 }, async (t) => {
  await withRealBrowserLock({ owner: "[wwt] 4 chrome-real-restore", timeoutMs: 30 * 60_000 }, async () => {
    const { checkChromeVersion } = await import("../../dist/chrome/index.js");
    const pages = (i) => i.mux.browserCall("Target.getTargets").then((r) => r.targetInfos.filter((x) => x.type === "page").map((x) => x.url));
    const results = {};
    let version = "";
    for (const how of ["close", "pipe"]) {
      const dir = tempProfileDir();
      try {
        const first = new ChromeHostImpl({ onVersionWarning() {} });
        const a = await first.launch({ id: "r1", userDataDir: dir });
        version = a.version;
        for (const n of [1, 2]) await a.mux.browserCall("Target.createTarget", { url: `data:text/html,<title>old${n}</title>`, newWindow: true, background: true });
        await sleep(1500); // let Chrome write its session file
        if (how === "close") await first.close("r1");
        else {
          first.entry("r1").transport.close();
          for (let k = 0; k < 100; k++) {
            try {
              process.kill(a.pid, 0);
              await sleep(100);
            } catch {
              break;
            }
          }
          await first.close();
        }
        const second = new ChromeHostImpl({ onVersionWarning() {} });
        const b = await second.launch({ id: "r1", userDataDir: dir });
        await b.mux.browserCall("Target.createTarget", { url: "about:blank", newWindow: true, background: true });
        await sleep(1500);
        results[how] = await pages(b);
        await second.close();
      } finally {
        await removeDir(dir);
      }
    }
    t.diagnostic(`Chrome ${version}: pages after relaunch ${JSON.stringify(results)}`);
    const restored = Object.entries(results).filter(([, urls]) => urls.some((u) => u.includes("old")));
    if (restored.length && !checkChromeVersion(version).verified) {
      t.todo(`Chrome ${version} (unverified) restored the previous session after: ${restored.map(([h]) => h).join(", ")}`);
      return;
    }
    assert.deepEqual(restored, [], "no window of the previous session comes back");
  });
});
