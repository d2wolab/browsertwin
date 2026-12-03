// Real Chrome. Not part of the default `npm test`; run with `npm run test:real -w @wwt/daemon`
// (or `node --test packages/daemon/test/real/recovery.real.test.mjs`). Names start with "recovery real".
// Holds test/lib/realbrowser-lock.mjs for the whole file; temp profile and temp data folders only; small on-screen
// background windows; only processes this test started (pids it knows) are killed; everything is cleaned up.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { withRealBrowserLock } from "../../../../test/lib/realbrowser-lock.mjs";
import { removeDir, sleep } from "../fixtures/real-chrome.mjs";
import { PROFILE_ID, startPages, startRig } from "../fixtures/recovery-rig.mjs";

const CHILD = fileURLToPath(new URL("../fixtures/recovery-child.mjs", import.meta.url));

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(fn, what, ms = 20_000) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error(`timeout: ${what}`);
    await sleep(100);
  }
}

/**
 * Samples the process that owns the foreground window every 400 ms with ONE long-lived PowerShell (win32 only;
 * compiling the helper once keeps the sampling itself from loading the machine). `stop()` returns the names seen.
 */
function startForegroundSampler() {
  if (process.platform !== "win32") return { supported: false, stop: () => [] };
  const script =
    "Add-Type -TypeDefinition 'using System;using System.Runtime.InteropServices;public class FG{[DllImport(\"user32.dll\")]public static extern IntPtr GetForegroundWindow();[DllImport(\"user32.dll\")]public static extern uint GetWindowThreadProcessId(IntPtr h,out uint p);}';" +
    'while($true){$p=0;[void][FG]::GetWindowThreadProcessId([FG]::GetForegroundWindow(),[ref]$p);$n=(Get-Process -Id $p -ErrorAction SilentlyContinue).ProcessName;[Console]::Out.WriteLine($n);[Console]::Out.Flush();Start-Sleep -Milliseconds 400}';
  const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
  const seen = [];
  const timeline = [];
  createInterface({ input: child.stdout }).on("line", (l) => {
    seen.push(l.trim().toLowerCase());
    timeline.push({ at: Date.now(), name: l.trim().toLowerCase() });
  });
  return {
    supported: true,
    ready: () => waitFor(() => seen.length > 0, "foreground sampler", 30_000),
    seen,
    timeline,
    stop() {
      child.kill();
      return [...seen];
    },
  };
}

test("recovery real: a force-killed Chrome is relaunched on the next call and its Spaces come back; one error per waiting command", { timeout: 15 * 60_000 }, async (t) => {
  await withRealBrowserLock({ owner: "[wwt] 14 recovery-real", timeoutMs: 30 * 60_000 }, async () => {
    const root = mkdtempSync(join(tmpdir(), "wwt14-real-"));
    const pages = await startPages();
    const rig = await startRig({ dir: join(root, "profile"), journalFile: join(root, "run", "recovery", "spaces.json"), logDir: join(root, "logs") });
    try {
      const sdk = rig.sdk("seed");
      const alpha = await sdk.createTaskSpace("real-alpha");
      sdk.useTaskSpace(alpha.id);
      await sdk.createTab(pages.url("a1"));
      await sdk.createTab(pages.url("a2"));
      await sdk.setAgentTaskState("halfway");
      const beta = await sdk.createTaskSpace("real-beta");
      sdk.useTaskSpace(beta.id);
      await sdk.createTab(pages.url("b1"));
      await sdk.handOffTaskSpace();
      await sleep(500);
      await rig.host.settle();
      const before = rig.state();
      t.diagnostic(`before: ${JSON.stringify(before.map((s) => [s.name, s.ownership, s.tabs.length]))}`);
      assert.equal(before.length, 2);

      // a waiting command: a promise that never resolves, in alpha's tab
      sdk.useTaskSpace(alpha.id);
      const errors = [];
      sdk.onSendCDPMessageError = (message, code) => errors.push({ message, code });
      const tab = rig.host.store.record(alpha.id).targetIds[1];
      const replies = new Map();
      sdk.onCDPMessage = (p) => {
        const m = JSON.parse(p);
        if (m.id) replies.set(m.id, m);
      };
      sdk.sendCDPMessage(JSON.stringify({ id: 1, method: "Target.attachToTarget", params: { targetId: tab, flatten: true } }));
      await waitFor(() => replies.get(1), "attach");
      const sessionId = replies.get(1).result.sessionId;
      sdk.sendCDPMessage(JSON.stringify({ id: 2, method: "Runtime.evaluate", params: { expression: "new Promise(() => {})", awaitPromise: true }, sessionId }));
      await sleep(300);

      // force-kill the Chrome we started (the pid is ours)
      const pid = rig.chromePid();
      assert.ok(pid, "have a Chrome pid");
      const exited = new Promise((resolve) => rig.chromeHost.onExit((info) => resolve(info)));
      process.kill(pid);
      const info = await exited;
      assert.equal(info.expected, false, "reported as an abnormal exit");
      await sleep(500);
      assert.equal(errors.filter((e) => e.code === "BTWIN_TASK_HOST_DISCONNECTED").length, 1, `exactly one BTWIN_TASK_HOST_DISCONNECTED: ${JSON.stringify(errors)}`);
      assert.equal(rig.host.store.list().length, 0, "the host dropped the dead Chrome's Spaces");
      assert.equal(rig.recovery.canIdleShutdown(), false);
      assert.equal(rig.chromeHost.get(PROFILE_ID), undefined, "no Chrome is running until the next call");

      // next call: relaunch + restore, without taking the foreground
      const fg = startForegroundSampler();
      if (fg.supported) await fg.ready();
      const fgBefore = fg.supported ? fg.seen[fg.seen.length - 1] : undefined;
      const t0 = Date.now();
      const next = rig.sdk("next");
      const probe = await next.createTaskSpace("probe");
      const probeDoneAt = Date.now();
      await rig.recovery.idle();
      await rig.host.settle();
      await sleep(500);
      const restoreDoneAt = Date.now();
      const samples = fg.stop();
      if (fg.supported) t.diagnostic(`foreground timeline (ms after start; probe call returned at +${probeDoneAt - t0}, restore done at +${restoreDoneAt - t0}): ${fg.timeline.map((e) => `${e.at - t0}:${e.name}`).join(" ")}`);
      t.diagnostic(`relaunch + restore took ${Date.now() - t0} ms; probe Space ${probe.id}`);

      const after = rig.state();
      const a = after.find((s) => s.name === "real-alpha");
      const b = after.find((s) => s.name === "real-beta");
      assert.ok(a && b, JSON.stringify(after));
      assert.deepEqual(a.tabs, ["about:blank", pages.url("a1"), pages.url("a2")], "tabs in the saved order, no duplicates");
      assert.equal(a.ownership, "agent");
      assert.equal(a.stateText, "halfway");
      assert.equal(b.ownership, "agentDelegatedToUser", "user-controlled Space stays user-controlled");
      assert.deepEqual(b.tabs, ["about:blank", pages.url("b1")]);
      const live = await rig.chromePages();
      for (const u of [pages.url("a1"), pages.url("a2"), pages.url("b1")]) assert.equal(live.filter((x) => x === u).length, 1, `Chrome shows ${u} exactly once: ${live.join(" ")}`);
      const report = rig.recovery.reports.get(PROFILE_ID);
      assert.equal(report.restored.length, 2);
      assert.equal(report.failed.length, 0);

      if (fg.supported) {
        t.diagnostic(`foreground before: ${fgBefore}; samples during restore: ${[...new Set(samples)].join(",")}`);
        // Not asserted here: createTab (used to reopen extra tabs) brings Chrome to the front on this PC even without any
        // recovery (known issue, see the hand-over). The next test checks the recovery's own steps (windows, ownership).
      } else {
        t.diagnostic("foreground not measured on this platform");
      }

      // the task log recorded it, without values
      await rig.taskLog.flush();
      const lines = readFileSync(rig.writer.path, "utf8").trim().split("\n").map((l) => JSON.parse(l));
      const evs = lines.map((l) => l.ev);
      for (const ev of ["daemon.start", "space.created", "space.control", "chrome.exit", "recovery.pending", "recovery.restore"]) assert.ok(evs.includes(ev), `${ev} in the log: ${evs.join(",")}`);
      const text = readFileSync(rig.writer.path, "utf8");
      assert.ok(!text.includes("/p/a1") && !text.includes("halfway"), "no URL path and no state text in the log");
    } finally {
      await rig.close();
      await pages.close();
      await removeDir(root);
    }
  });
});

test("recovery real: restoring windows (no extra tabs) and ownership does not bring Chrome to the foreground", { timeout: 15 * 60_000 }, async (t) => {
  await withRealBrowserLock({ owner: "[wwt] 14 recovery-real-focus", timeoutMs: 30 * 60_000 }, async () => {
    const root = mkdtempSync(join(tmpdir(), "wwt14-realfocus-"));
    const pages = await startPages();
    const rig = await startRig({ dir: join(root, "profile"), journalFile: join(root, "run", "recovery", "spaces.json"), logDir: join(root, "logs") });
    try {
      const sdk = rig.sdk("seed");
      for (const [name, how] of [["solo-agent", "agent"], ["solo-handed", "handoff"], ["solo-user", "complete"]]) {
        const ref = await sdk.createTaskSpace(name);
        sdk.useTaskSpace(ref.id);
        if (how === "handoff") await sdk.handOffTaskSpace();
        if (how === "complete") await sdk.completeTaskSpace();
      }
      await sleep(500);
      const exited = new Promise((resolve) => rig.chromeHost.onExit(resolve));
      process.kill(rig.chromePid());
      await exited;
      const fg = startForegroundSampler();
      if (fg.supported) await fg.ready();
      const t0 = Date.now();
      await rig.sdk("next").createTaskSpace("probe");
      await rig.recovery.idle();
      await rig.host.settle();
      await sleep(800);
      const samples = fg.stop();
      const after = rig.state();
      assert.deepEqual(after.filter((s) => s.name !== "probe").map((s) => [s.name, s.ownership]).sort(), [["solo-agent", "agent"], ["solo-handed", "agentDelegatedToUser"], ["solo-user", "user"]]);
      assert.equal(rig.recovery.reports.get(PROFILE_ID).restored.length, 3);
      assert.equal((await rig.chromePages()).length, 4, "three restored windows + the probe window");
      if (fg.supported) {
        t.diagnostic(`relaunch + restore of 3 windows took ${Date.now() - t0} ms; foreground samples: ${[...new Set(samples)].join(",")}`);
        assert.ok(!samples.includes("chrome"), `Chrome never took the foreground: ${samples.join(",")}`);
      } else {
        t.diagnostic("foreground not measured on this platform");
      }
    } finally {
      await rig.close();
      await pages.close();
      await removeDir(root);
    }
  });
});

test("recovery real: a force-killed daemon process leaves a journal; the next daemon restores the Spaces from it", { timeout: 15 * 60_000 }, async (t) => {
  await withRealBrowserLock({ owner: "[wwt] 14 recovery-real-daemon", timeoutMs: 30 * 60_000 }, async () => {
    const root = mkdtempSync(join(tmpdir(), "wwt14-realdaemon-"));
    const pages = await startPages();
    const dir = join(root, "profile");
    const journalFile = join(root, "run", "recovery", "spaces.json");
    const spawned = [];
    const start = async () => {
      const child = spawn(process.execPath, [CHILD, dir, journalFile, join(root, "logs")], { stdio: ["pipe", "pipe", "inherit"], windowsHide: true });
      spawned.push(child);
      const rl = createInterface({ input: child.stdout });
      const queue = [];
      let wake;
      rl.on("line", (l) => {
        queue.push(JSON.parse(l));
        wake?.();
      });
      const next = async () => {
        while (queue.length === 0) await new Promise((r) => ((wake = r), setTimeout(r, 200)));
        return queue.shift();
      };
      const send = async (cmd) => {
        child.stdin.write(JSON.stringify(cmd) + "\n");
        return next();
      };
      const ready = await next();
      assert.ok(ready.ready);
      return { child, send, ready };
    };
    let chromePidOfFirst;
    try {
      const d1 = await start();
      const seeded = await d1.send({
        op: "seed",
        spaces: [
          { name: "d-alpha", tabs: [pages.url("d1"), pages.url("d2")], state: "mid-task" },
          { name: "d-beta", tabs: [pages.url("d3")], handOff: true },
        ],
      });
      assert.ok(!seeded.error, seeded.error);
      chromePidOfFirst = seeded.chromePid;
      assert.equal(seeded.state.length, 2);
      await sleep(600); // journal debounce
      assert.ok(existsSync(journalFile), "journal file written");
      assert.equal(JSON.parse(readFileSync(journalFile, "utf8")).cleanShutdown, false);

      // the daemon is force-killed (its pid is ours)
      d1.child.kill();
      await new Promise((r) => (d1.child.exitCode !== null ? r() : d1.child.once("exit", r)));
      await waitFor(() => !alive(chromePidOfFirst), "Chrome exits when its pipe is gone", 15_000).catch(() => {
        t.diagnostic(`Chrome ${chromePidOfFirst} survived the daemon kill; killing that pid`);
        try {
          process.kill(chromePidOfFirst);
        } catch {
          /* gone */
        }
      });
      t.diagnostic(`Chrome pid ${chromePidOfFirst} after the daemon kill: ${alive(chromePidOfFirst) ? "alive" : "gone (pipe closed → Chrome exited)"}`);

      // "automatic restart": a new daemon process starts, reads the journal, restores at the first launch
      const d2 = await start();
      assert.equal(d2.ready.pending, 2, "the journal of the dead daemon is pending");
      const probed = await d2.send({ op: "probe" });
      assert.ok(!probed.error, probed.error);
      const names = probed.state.map((s) => s.name).sort();
      assert.deepEqual(names, ["d-alpha", "d-beta", "probe"]);
      const alpha = probed.state.find((s) => s.name === "d-alpha");
      const beta = probed.state.find((s) => s.name === "d-beta");
      assert.ok(alpha.tabs.includes(pages.url("d1")) && alpha.tabs.includes(pages.url("d2")));
      assert.equal(alpha.ownership, "agent");
      assert.equal(beta.ownership, "agentDelegatedToUser");
      for (const u of [pages.url("d1"), pages.url("d2"), pages.url("d3")]) assert.ok(probed.pages.includes(u), `Chrome shows ${u}`);
      assert.equal(probed.report.restored.length, 2);
      t.diagnostic(`page labels are not part of the Space model: the restored Spaces got new ids ${JSON.stringify(probed.report.restored.map((r) => [r.oldId, r.newId]))}`);
      const q = await d2.send({ op: "quit" });
      assert.equal(q.op, "quit");
      assert.equal(JSON.parse(readFileSync(journalFile, "utf8")).cleanShutdown, true);
    } finally {
      for (const c of spawned) if (c.exitCode === null) c.kill();
      await sleep(500);
      if (chromePidOfFirst && alive(chromePidOfFirst)) {
        try {
          process.kill(chromePidOfFirst);
        } catch {
          /* gone */
        }
      }
      await pages.close();
      await removeDir(root);
    }
  });
});
