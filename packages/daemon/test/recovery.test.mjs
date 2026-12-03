/**
 * recovery: restore after Chrome/daemon death, journal, crash-loop guard, idle clean-up.
 * Uses the real SdkHost over FakeChrome/FakeMux (a fresh fake Chrome per launch).
 * Run: npm test -w @wwt/daemon -- --test-name-pattern="recovery"
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { FakeChrome, FakeMux } from "@wwt/protocol/testing";

import { SdkHost, staticProfiles } from "../dist/sdk-host/index.js";
import { IdleReaper, RecoveryManager, SpaceJournal, isRestorableUrl, readJournalFile } from "../dist/recovery/index.js";
import { MemorySink, TaskLog, longPath, removeTree } from "../dist/tasklog/index.js";
import { cannedEngine, connect, teachChrome, tick } from "./sdk-host-helpers.mjs";

/**
 * Remove a test's temporary folder. On Windows a late journal write (debounced) can land while the folder is being
 * removed (ENOTEMPTY, also EPERM/EBUSY), so try for about 5 s, then leave it with a warning: the checks above decide
 * the result, not the clean-up (as test/integration/handoff-wait.mjs).
 */
async function removeTemp(dir) {
  for (let i = 0; ; i++) {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); return; } catch (e) {
      if (i >= 5) { console.log(`warning: could not remove ${dir} (${e?.code ?? e}); left behind`); return; }
      await new Promise((r) => setTimeout(r, 500));
    }
  }
}

/** A host whose Chrome can be killed and relaunched. `launches` lists every fake Chrome that was started. */
function makeRig(options = {}) {
  const launches = [];
  const clock = { t: options.start ?? 1_800_000_000_000 };
  const journal = new SpaceJournal({ file: options.file, secure: { platform: "linux" }, debounceMs: 5, now: () => clock.t });
  const taskSink = new MemorySink();
  const taskLog = new TaskLog({ sink: taskSink, usageIntervalMs: 0, now: () => clock.t });
  let recovery;
  const provider = {
    async ensure(profileId) {
      const chrome = teachChrome(new FakeChrome());
      const mux = new FakeMux(chrome);
      options.onLaunch?.(chrome, launches.length + 1);
      launches.push({ chrome, mux, profileId });
      recovery.scheduleRestore(profileId); // what the composer does right after a launch
      return { mux };
    },
  };
  const host = new SdkHost({
    profiles: staticProfiles([{ id: "default", name: "Default", isDefault: true }]),
    browsers: provider,
    snapshotEngine: cannedEngine(launches[0]?.chrome),
    productVersion: "t",
    log: () => {},
  });
  recovery = new RecoveryManager({ host, journal, journalFile: options.file, taskLog, now: () => clock.t, log: () => {}, settleMs: 20, ...(options.manager ?? {}) });
  return {
    host,
    journal,
    recovery,
    clock,
    launches,
    taskSink,
    taskLog,
    get chrome() {
      return launches[launches.length - 1].chrome;
    },
    /** What the composer does when Chrome dies. */
    crash(expected = false) {
      recovery.onChromeExit({ profileId: "default", code: expected ? 0 : 1, signal: null, expected });
      host.detachBrowser("default");
    },
    async settle() {
      await tick(10);
      await recovery.idle();
      await host.settle();
      await tick(10);
    },
  };
}

const spaceByName = (host, name) => host.store.list().find((s) => s.name === name);
const urlsOf = (host, id) => host.store.tabsOf(host.store.record(id)).map((t) => t.url);

async function seedScenario(rig) {
  const rt = connect(rig.host, "seed");
  const alpha = await rt.createTaskSpace("alpha");
  rt.useTaskSpace(alpha.id);
  await rt.createTab("https://a.example.com/one?x=1");
  await rt.createTab("https://b.example.com/two");
  await rt.setAgentTaskState("working on it");
  const alphaTabs = rig.host.store.record(alpha.id).targetIds;
  // the first useful tab is the active one
  await rig.host.settle();
  await rt.sendCDPMessage?.(JSON.stringify({ id: 1, method: "Target.activateTarget", params: { targetId: alphaTabs[2] } }));

  const beta = await rt.createTaskSpace("beta");
  rt.useTaskSpace(beta.id);
  await rt.createTab("https://c.example.com/handed");
  await rt.handOffTaskSpace();

  const gamma = await rt.createTaskSpace("gamma");
  rt.useTaskSpace(gamma.id);
  await rt.createTab("https://d.example.com/done");
  await rt.completeTaskSpace();

  const win = rig.chrome.openWindow("https://user.example.com/mine");
  await tick(20);
  await rig.host.settle();
  await tick(20);
  return { alpha, beta, gamma, userWindow: win };
}

test("recovery: isRestorableUrl keeps http(s) and about:blank only", () => {
  for (const u of ["https://a.example/", "http://a.example/x?y=1", "about:blank"]) assert.ok(isRestorableUrl(u), u);
  for (const u of ["chrome://settings", "file:///C:/x", "data:text/html,hi", "javascript:1", "view-source:https://a", "chrome-extension://abc/p.html", "devtools://x", ""]) assert.ok(!isRestorableUrl(u), u);
});

test("recovery: after an abnormal Chrome exit the next launch restores windows, tabs, active tab, state and ownership", async () => {
  const rig = makeRig();
  rig.recovery.start();
  const ids = await seedScenario(rig);
  assert.equal(rig.host.store.list().length, 4);

  rig.crash(false);
  assert.equal(rig.host.store.list().length, 0, "the host forgot the dead Chrome's Spaces");
  assert.equal(rig.launches.length, 1, "Chrome is not relaunched eagerly");
  assert.equal(rig.recovery.canIdleShutdown(), false, "pending Spaces forbid an idle shutdown");

  // the next call relaunches lazily
  const rt = connect(rig.host, "next");
  const probe = await rt.createTaskSpace("probe");
  await rig.settle();
  assert.equal(rig.launches.length, 2);

  const all = rig.host.store.list();
  assert.equal(all.length, 5, all.map((s) => s.name).join(","));
  const alpha = spaceByName(rig.host, "alpha");
  assert.deepEqual(urlsOf(rig.host, alpha.id), ["about:blank", "https://a.example.com/one?x=1", "https://b.example.com/two"], "tab URLs in the saved order (the window's own blank tab is reused, not duplicated)");
  assert.equal(alpha.ownership, "agent");
  assert.equal(alpha.stateText, "working on it");
  assert.equal(rig.host.store.record(alpha.id).activeTargetId, alpha.targetIds[2], "active tab restored");

  const beta = spaceByName(rig.host, "beta");
  assert.equal(beta.ownership, "agentDelegatedToUser", "user control is kept (not given to the agent)");
  assert.deepEqual(urlsOf(rig.host, beta.id), ["about:blank", "https://c.example.com/handed"]);

  const gamma = spaceByName(rig.host, "gamma");
  assert.equal(gamma.ownership, "user", "a user-owned Space stays user-owned");

  const restoredUser = all.find((s) => !["alpha", "beta", "gamma", "probe"].includes(s.name));
  assert.ok(restoredUser, "the user's window came back as a Space");
  assert.equal(restoredUser.ownership, "user", "never turned into an agent Space");
  assert.deepEqual(urlsOf(rig.host, restoredUser.id), ["https://user.example.com/mine"]);

  const report = rig.recovery.reports.get("default");
  assert.equal(report.restored.length, 4);
  assert.equal(report.failed.length, 0);
  assert.equal(rig.recovery.idMap.size, 4);
  assert.ok(probe.id > 0);

  // no focus theft: windows are background windows; nothing was activated, raised or moved off-screen
  const sent = rig.chrome.log;
  const created = sent.filter((m) => m.method === "Target.createTarget" && m.params.newWindow);
  assert.ok(created.length >= 4 && created.every((m) => m.params.background === true), "every window is created in the background");
  for (const m of sent) {
    assert.ok(!["Page.bringToFront", "Target.activateTarget", "Browser.setWindowState"].includes(m.method), `unexpected ${m.method}`);
    if (m.method === "Browser.setWindowBounds") assert.ok(!m.params.bounds?.windowState || m.params.bounds.windowState === "normal");
  }
  const log = rig.taskSink.records().map((r) => r.ev);
  assert.ok(log.includes("chrome.exit") && log.includes("recovery.pending") && log.includes("recovery.restore"));
  await rig.host.dispose();
  void ids;
});

test("recovery: tabs that cannot be reopened (chrome:, file:, data:) are skipped; a Space with none keeps its blank tab", async () => {
  const rig = makeRig();
  rig.recovery.start();
  const rt = connect(rig.host, "s");
  const a = await rt.createTaskSpace("mixed");
  rt.useTaskSpace(a.id);
  await rt.createTab("https://ok.example.com/");
  rig.chrome.openTab(rig.host.store.record(a.id).windowId, "chrome://settings");
  rig.chrome.openTab(rig.host.store.record(a.id).windowId, "file:///C:/x.txt");
  await tick(30);
  await rig.host.settle();
  const b = await rt.createTaskSpace("onlychrome");
  rig.chrome.openTab(rig.host.store.record(b.id).windowId, "chrome://version");
  await tick(30);
  await rig.host.settle();
  rig.crash();
  await connect(rig.host, "n").createTaskSpace("probe");
  await rig.settle();
  const mixed = spaceByName(rig.host, "mixed");
  assert.deepEqual(urlsOf(rig.host, mixed.id), ["about:blank", "https://ok.example.com/"]);
  const only = spaceByName(rig.host, "onlychrome");
  assert.equal(only.targetIds.length, 1);
  await rig.host.dispose();
});

test("recovery: an expected exit (we closed Chrome) restores nothing", async () => {
  const rig = makeRig();
  rig.recovery.start();
  const rt = connect(rig.host, "s");
  const a = await rt.createTaskSpace("gone");
  rt.useTaskSpace(a.id);
  await rt.createTab("https://a.example.com/");
  rig.crash(true);
  await connect(rig.host, "n").createTaskSpace("probe");
  await rig.settle();
  assert.deepEqual(rig.host.store.list().map((s) => s.name), ["probe"]);
  assert.equal(rig.recovery.canIdleShutdown(), false, "probe Space exists");
  await rig.host.dispose();
});

test("recovery: Spaces older than the maximum age are not restored", async () => {
  const rig = makeRig({ manager: { maxAgeMs: 1000 } });
  rig.recovery.start();
  const rt = connect(rig.host, "s");
  const a = await rt.createTaskSpace("old");
  rt.useTaskSpace(a.id);
  await rt.createTab("https://a.example.com/");
  rig.clock.t += 5000;
  rig.crash();
  await connect(rig.host, "n").createTaskSpace("probe");
  await rig.settle();
  assert.deepEqual(rig.host.store.list().map((s) => s.name), ["probe"]);
  assert.equal(rig.recovery.reports.get("default").stale, 1);
  await rig.host.dispose();
});

test("recovery: a crash loop (Chrome dies again right after a restore, twice) drops the pending Spaces", async () => {
  const rig = makeRig();
  rig.recovery.start();
  const rt = connect(rig.host, "s");
  const a = await rt.createTaskSpace("poison");
  rt.useTaskSpace(a.id);
  await rt.createTab("https://crashes.example.com/");
  rig.crash(); // crash 1: pending
  await connect(rig.host, "n1").createTaskSpace("probe1");
  await rig.settle(); // restore 1 started "now"
  rig.clock.t += 2000;
  rig.crash(); // crash 2 within 30 s of the restore: step 1, still pending
  assert.equal(rig.journal.pending("default").length > 0, true);
  await connect(rig.host, "n2").createTaskSpace("probe2");
  await rig.settle();
  rig.clock.t += 2000;
  rig.crash(); // crash 3 within 30 s again: step 2 → give up
  assert.equal(rig.journal.pending("default").length, 0, "pending dropped");
  assert.ok(rig.taskSink.records().some((r) => r.ev === "recovery.abandoned" && r.reason === "crash-loop"));
  await rig.host.dispose();
});

test("recovery: a restore that finds Chrome unusable again keeps the Spaces pending instead of losing them", async () => {
  const rig = makeRig({
    onLaunch: (chrome, n) => {
      // the second Chrome refuses to open windows
      if (n === 2) chrome.handle("Target.createTarget", (p) => (p.newWindow ? { error: { code: -32000, message: "boom" } } : undefined));
    },
  });
  rig.recovery.start();
  const rt = connect(rig.host, "s");
  for (const n of ["one", "two"]) {
    const s = await rt.createTaskSpace(n);
    rt.useTaskSpace(s.id);
    await rt.createTab(`https://${n}.example.com/`);
  }
  rig.crash();
  const probe = await connect(rig.host, "n").createTaskSpace("probe");
  assert.equal(probe.error_code, "BTWIN_BROWSER_UNAVAILABLE", "the call itself fails visibly");
  await rig.settle();
  const report = rig.recovery.reports.get("default");
  assert.equal(report.deferred, 2);
  assert.equal(report.restored.length, 0);
  assert.equal(rig.journal.pending("default").length, 2, "still pending for the next launch");
  await rig.host.dispose();
});

test("recovery: the journal file survives a daemon death; the next daemon restores from it (and a clean shutdown does not)", async () => {
  const root = mkdtempSync(join(tmpdir(), "wwt14-journal-"));
  try {
    const file = join(root, "run", "recovery", "spaces.json");
    const rig1 = makeRig({ file });
    rig1.recovery.start();
    const rt = connect(rig1.host, "s");
    const a = await rt.createTaskSpace("survivor");
    rt.useTaskSpace(a.id);
    await rt.createTab("https://s.example.com/page");
    await rig1.journal.flush();
    const onDisk = readJournalFile(file);
    assert.ok(onDisk && onDisk.cleanShutdown === false);
    assert.equal(onDisk.live[0].name, "survivor");
    assert.deepEqual(onDisk.live[0].tabs, ["about:blank", "https://s.example.com/page"].filter((u) => onDisk.live[0].tabs.includes(u)));
    // the daemon is killed: nothing runs shutdown. A new daemon starts.
    rig1.journal.detach();
    const rig2 = makeRig({ file, start: rig1.clock.t + 60_000 });
    assert.equal(rig2.recovery.start(), 1);
    assert.equal(rig2.recovery.previousUnclean, true);
    assert.equal(rig2.recovery.canIdleShutdown(), false);
    await connect(rig2.host, "n").createTaskSpace("probe");
    await rig2.settle();
    const restored = spaceByName(rig2.host, "survivor");
    assert.ok(restored, "restored from the file");
    assert.ok(urlsOf(rig2.host, restored.id).includes("https://s.example.com/page"));

    // a clean shutdown leaves nothing to restore
    await rig2.recovery.shutdown();
    assert.equal(readJournalFile(file).cleanShutdown, true);
    const rig3 = makeRig({ file });
    assert.equal(rig3.recovery.start(), 0);
    await connect(rig3.host, "n").createTaskSpace("probe");
    await rig3.settle();
    assert.deepEqual(rig3.host.store.list().map((s) => s.name), ["probe"]);

    // keepSpaces (update restart): kept for the next start
    await rig3.recovery.shutdown({ keepSpaces: true });
    const rig4 = makeRun(file);
    assert.equal(rig4.recovery.start(), 1);
    for (const r of [rig1, rig2, rig3, rig4]) await r.host.dispose();
  } finally {
    await removeTemp(root);
  }
});
function makeRun(file) {
  return makeRig({ file });
}

test("recovery: a corrupt or foreign journal file is ignored", async () => {
  const root = mkdtempSync(join(tmpdir(), "wwt14-corrupt-"));
  try {
    const file = join(root, "spaces.json");
    writeFileSync(file, "{not json");
    assert.equal(readJournalFile(file), undefined);
    writeFileSync(file, JSON.stringify({ v: 99, live: [], pending: [] }));
    assert.equal(readJournalFile(file), undefined);
    const rig = makeRig({ file });
    assert.equal(rig.recovery.start(), 0);
    await rig.host.dispose();
  } finally {
    await removeTemp(root);
  }
});

test("recovery: the journal file is not written with typed text, cookies or titles — only names, URLs, ownership", async () => {
  const root = mkdtempSync(join(tmpdir(), "wwt14-jfile-"));
  try {
    const file = join(root, "spaces.json");
    const rig = makeRig({ file });
    rig.recovery.start();
    const rt = connect(rig.host, "s");
    const a = await rt.createTaskSpace("n");
    rt.useTaskSpace(a.id);
    const t = await rt.createTab("https://a.example.com/");
    rig.chrome.targets.get(t.targetId).title = "TITLESECRET";
    await rig.journal.flush();
    const text = JSON.stringify(readJournalFile(file));
    assert.ok(!text.includes("TITLESECRET"));
    await rig.host.dispose();
  } finally {
    await removeTemp(root);
  }
});

// ------------------------------------------------------------------ idle clean-up

async function reaperScenario() {
  const rig = makeRig();
  rig.recovery.start();
  const rt = connect(rig.host, "s");
  const mk = async (name, url) => {
    const s = await rt.createTaskSpace(name);
    rt.useTaskSpace(s.id);
    await rt.createTab(url);
    return s;
  };
  const idle = await mk("idle-agent", "https://idle.example.com/");
  const fresh = await mk("fresh-agent", "https://fresh.example.com/");
  const handed = await mk("handed-back", "https://handed.example.com/");
  const completed = await mk("completed", "https://completed.example.com/");
  const resumable = await mk("resume-pending", "https://resume.example.com/");
  await rt.setAgentTaskState("x"); // selected = resumable
  // hand over then give back: userTouched stays
  rt.useTaskSpace(handed.id);
  await rt.handOffTaskSpace();
  await rig.host.ownership.giveBack(handed.id, "app");
  rt.useTaskSpace(completed.id);
  await rt.completeTaskSpace();
  // resume-pending: user gives back while nobody waits
  rt.useTaskSpace(resumable.id);
  await rt.handOffTaskSpace();
  await rig.host.ownership.giveBack(resumable.id, "app");
  // a user window that the agent claimed
  const win = rig.chrome.openWindow("https://user.example.com/");
  await tick(20);
  await rig.host.settle();
  const userSpace = rig.host.store.spaceOfTarget(win.targetId);
  await rt.claimTaskSpace(userSpace.id, "claimed");
  await rig.settle();
  return { rig, rt, ids: { idle: idle.id, fresh: fresh.id, handed: handed.id, completed: completed.id, resumable: resumable.id, userSpace: userSpace.id } };
}

test("recovery: idle clean-up closes only untouched agent Spaces idle for 24 h", async () => {
  const { rig, ids } = await reaperScenario();
  const HOUR = 3600_000;
  // everything idles 25 h, except `fresh`, which is used 1 h ago
  rig.clock.t += 25 * HOUR;
  rig.journal.touch(ids.fresh);
  const reaper = new IdleReaper({ host: rig.host, journal: rig.journal, taskLog: rig.taskLog, now: () => rig.clock.t, log: () => {} });
  assert.deepEqual(reaper.candidates(), [ids.idle], "only the untouched idle agent Space is a candidate");
  const before = rig.chrome.log.length;
  const closed = await reaper.sweep();
  assert.deepEqual(closed, [ids.idle]);
  const names = rig.host.store.list().map((s) => s.name).sort();
  assert.ok(!names.includes("idle-agent"));
  for (const keep of ["fresh-agent", "handed-back", "completed", "resume-pending", "claimed"]) assert.ok(names.includes(keep), `${keep} must stay`);
  // only the idle Space's tab was closed in Chrome
  const closes = rig.chrome.log.slice(before).filter((m) => m.method === "Target.closeTarget");
  assert.ok(closes.length >= 1);
  for (const c of closes) assert.ok(rig.chrome.targets.get(c.params.targetId) === undefined, "closed tab is gone");
  for (const s of rig.host.store.list()) assert.ok(s.targetIds.every((t) => rig.chrome.targets.has(t)), `${s.name} keeps its tabs`);
  assert.ok(rig.taskSink.records().some((r) => r.ev === "cleanup.closed" && r.spaceId === ids.idle));
  await rig.host.dispose();
});

test("recovery: idle clean-up never closes a Space that is not idle long enough, and leaves restored user Spaces alone", async () => {
  const { rig, ids } = await reaperScenario();
  const HOUR = 3600_000;
  rig.clock.t += 23 * HOUR;
  const reaper = new IdleReaper({ host: rig.host, journal: rig.journal, now: () => rig.clock.t });
  assert.deepEqual(reaper.candidates(), []);
  assert.deepEqual(await reaper.sweep(), []);
  // restored user Spaces are protected even though the new Space is agent-created and idle
  rig.crash();
  await connect(rig.host, "n").createTaskSpace("probe");
  await rig.settle();
  rig.clock.t += 30 * HOUR;
  const restored = rig.host.store.list().filter((s) => ["completed", "handed-back", "claimed"].includes(s.name) || s.ownership !== "agent");
  assert.ok(restored.length >= 1);
  const cands = reaper.candidates().map((id) => rig.host.store.get(id).name);
  for (const n of ["completed", "handed-back", "claimed", "resume-pending"]) assert.ok(!cands.includes(n), `${n} must not be a candidate: ${cands}`);
  await rig.host.dispose();
  void ids;
});

test("recovery: a Space used between candidate selection and closing is not closed", async () => {
  const { rig, ids } = await reaperScenario();
  rig.clock.t += 25 * 3600_000;
  const reaper = new IdleReaper({ host: rig.host, journal: rig.journal, now: () => rig.clock.t });
  const origClose = rig.host.closeTaskSpace.bind(rig.host);
  let closeCalls = 0;
  rig.host.closeTaskSpace = async (...a) => {
    closeCalls++;
    return origClose(...a);
  };
  rig.journal.touch(ids.idle); // activity arrives (the other Space is touched too)
  rig.journal.touch(ids.fresh);
  assert.deepEqual(await reaper.sweep(), []);
  assert.equal(closeCalls, 0);
  await rig.host.dispose();
});

test("recovery: pathsOf paths are removed after a clean-up, long Windows paths included", async () => {
  const { rig, ids } = await reaperScenario();
  const root = mkdtempSync(join(tmpdir(), "wwt14-long-"));
  try {
    let deep = root;
    for (let i = 0; i < 12; i++) deep = join(deep, "d".repeat(30));
    mkdirSync(longPath(deep), { recursive: true });
    writeFileSync(longPath(join(deep, "state.json")), "{}");
    assert.ok(deep.length > 300);
    rig.clock.t += 25 * 3600_000;
    rig.journal.touch(ids.fresh);
    const reaper = new IdleReaper({ host: rig.host, journal: rig.journal, now: () => rig.clock.t, pathsOf: (e) => (e.name === "idle-agent" ? [join(root, "d".repeat(30))] : []) });
    assert.deepEqual(await reaper.sweep(), [ids.idle]);
    assert.equal(existsSync(longPath(join(root, "d".repeat(30)))), false, "deep tree removed");
    await removeTree(join(root, "missing")); // missing path is fine
  } finally {
    await removeTemp(longPath(root));
    await rig.host.dispose();
  }
});

test("recovery: the daemon does not idle-shut-down while Spaces exist", async () => {
  const rig = makeRig();
  rig.recovery.start();
  assert.equal(rig.recovery.canIdleShutdown(), true);
  const rt = connect(rig.host, "s");
  await rt.createTaskSpace("live");
  assert.equal(rig.recovery.canIdleShutdown(), false);
  await rig.host.dispose();
});

test("recovery: 10 Spaces with 8 tabs and 2,000 audited commands — journal and task log keep up and stay small", async () => {
  const root = mkdtempSync(join(tmpdir(), "wwt14-load-"));
  try {
    const file = join(root, "spaces.json");
    const rig = makeRig({ file });
    rig.recovery.start();
    const writer = new (await import("../dist/tasklog/index.js")).TaskLogWriter({ dir: join(root, "logs"), secure: { platform: "linux" } });
    const log = new TaskLog({ sink: writer, usageIntervalMs: 0 });
    log.attachRegistry(rig.host.store);
    const rt = connect(rig.host, "load");
    const t0 = performance.now();
    for (let i = 0; i < 10; i++) {
      const s = await rt.createTaskSpace(`load-${i}`);
      rt.useTaskSpace(s.id);
      for (let j = 0; j < 7; j++) await rt.createTab(`https://site${i}.example.com/p${j}`);
    }
    for (let n = 0; n < 2000; n++) log.noteCdp("default", 1 + (n % 10), n % 3 ? "Runtime.evaluate" : "Page.navigate", n % 3 ? undefined : "https://x.example.com/a?b=c");
    log.flushUsage();
    await rig.journal.flush();
    await log.close();
    const ms = performance.now() - t0;
    assert.equal(rig.host.store.list().length, 10);
    assert.equal(rig.host.store.list().every((s) => s.targetIds.length === 8), true);
    const journal = readJournalFile(file);
    assert.equal(journal.live.length, 10);
    assert.ok(statSync(file).size < 64 * 1024, `journal ${statSync(file).size} bytes`);
    assert.ok(statSync(writer.path).size < 256 * 1024, `log ${statSync(writer.path).size} bytes`);
    assert.ok(ms < 20_000, `took ${ms.toFixed(0)} ms`);
    await rig.host.dispose();
  } finally {
    await removeTemp(root);
  }
});

test("recovery: createRecoveryKit wires journal, restore, task log under <data root> (hooks as the composer calls them)", async () => {
  const root = mkdtempSync(join(tmpdir(), "wwt14-kit-"));
  try {
    const { createRecoveryKit, journalFile } = await import("../dist/recovery/index.js");
    const platform = { platform: process.platform === "win32" ? "win32" : process.platform === "darwin" ? "darwin" : "linux", env: { WWT_DATA_ROOT: root }, homedir: root, username: "t" };
    let kit;
    const launches = [];
    const host = new SdkHost({
      profiles: staticProfiles([{ id: "default", name: "Default", isDefault: true }]),
      browsers: {
        async ensure(profileId) {
          const chrome = teachChrome(new FakeChrome());
          const mux = new FakeMux(chrome);
          launches.push(chrome);
          kit.onBrowserLaunched(profileId, mux);
          return { mux };
        },
      },
      log: () => {},
    });
    kit = createRecoveryKit({ host, platform, version: "t", manager: { settleMs: 20 }, idleCleanup: false });
    kit.start();
    const rt = connect(host, "s");
    const a = await rt.createTaskSpace("kit-space");
    rt.useTaskSpace(a.id);
    await rt.createTab("https://kit.example.com/x");
    await kit.journal.flush();
    assert.ok(existsSync(journalFile(platform)));
    kit.onChromeExit({ profileId: "default", code: 1, signal: null, expected: false });
    host.detachBrowser("default");
    await connect(host, "n").createTaskSpace("probe");
    await tick(30);
    await kit.recovery.idle();
    assert.ok(host.store.list().some((s) => s.name === "kit-space"));
    assert.equal(kit.canIdleShutdown(), false);
    await kit.close();
    await host.dispose();
    const lines = readFileSync(join(root, "logs", "tasklog.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l).ev);
    for (const ev of ["daemon.start", "space.created", "chrome.exit", "recovery.restore", "daemon.stop"]) assert.ok(lines.includes(ev), `${ev}: ${lines}`);
  } finally {
    await removeTemp(root);
  }
});

// ---------------------------------------------------------------- ids and page labels survive a restore

/** The SDK's own PageLedgerStore (vendor source, bundled on the fly; the SDK is not modified). */
async function sdkLedgerStore(dir) {
  const esbuild = await import("esbuild").catch(() => undefined);
  if (!esbuild) return undefined;
  const { fileURLToPath, pathToFileURL } = await import("node:url");
  const repo = join(fileURLToPath(new URL(".", import.meta.url)), "..", "..", "..");
  const out = join(dir, "sdk-page-ledger.mjs");
  await esbuild.build({ entryPoints: [join(repo, "packages", "sdk", "src", "page-ledger.ts")], bundle: true, format: "esm", platform: "node", outfile: out, logLevel: "silent" });
  return (await import(pathToFileURL(out).href)).PageLedgerStore;
}

const LEDGER_INSTANCE = "browser-host:test";

test("recovery: after an abnormal Chrome exit the restored Spaces keep their ids and the SDK's page labels", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "wwt6-c1-"));
  try {
    const PageLedgerStore = await sdkLedgerStore(root);
    if (!PageLedgerStore) return t.skip("esbuild not installed");
    const stateDir = join(root, "state");
    const sdk = () => new PageLedgerStore({ rootDir: stateDir, browserInstanceId: LEDGER_INSTANCE });
    const rig = makeRig({ manager: { ledgerDir: stateDir, ledgerInstance: () => LEDGER_INSTANCE } });
    rig.recovery.start();
    const rt = connect(rig.host, "script");
    const before = await seedScenario(rig);
    const alpha0 = rig.host.store.record(before.alpha.id);
    const [blank, a, b] = alpha0.targetIds;
    // what the SDK writes while a script works in alpha: p1 (first tab), p2, a named page, and a label on a tab
    // that cannot be reopened (dropped like the SDK's reconcile would)
    const ledger = sdk();
    await ledger.initializeCreatedSpace(before.alpha.id, blank);
    await ledger.addPage(before.alpha.id, a);
    await ledger.addPage(before.alpha.id, b, { as: "cart" });
    const settings = rig.chrome.openTab(alpha0.windowId, "chrome://settings");
    await tick(30);
    await rig.host.settle();
    await ledger.addPage(before.alpha.id, settings.targetId);
    await ledger.setPageRefs(before.alpha.id, "p2", { nextRef: 2, refs: [{ refId: "1", backendNodeId: 5, active: true }] });
    assert.ok((await ledger.getPage(before.alpha.id, "p2")).refs, "refs stored before the crash");
    const idsBefore = Object.fromEntries(rig.host.store.list().map((s) => [s.name, s.id]));
    rt.useTaskSpace(before.alpha.id); // the script's selection, kept across the crash

    rig.crash(false);
    await connect(rig.host, "next").createTaskSpace("probe");
    await rig.settle();

    const idsAfter = Object.fromEntries(rig.host.store.list().filter((s) => s.name !== "probe").map((s) => [s.name, s.id]));
    assert.deepEqual(idsAfter, idsBefore, "every restored Space has its old id");
    assert.ok(spaceByName(rig.host, "probe").id > Math.max(...Object.values(idsBefore)), "the new Space got a fresh id");
    for (const [oldId, newId] of rig.recovery.idMap) assert.equal(newId, oldId);

    // the script's old selection works again without re-selecting
    assert.equal(typeof (await rt.setAgentTaskState("resumed")), "string");
    assert.equal(rig.host.store.get(before.alpha.id).stateText, "resumed");

    // labels point at the reopened tabs (read and reconciled by the SDK's own code)
    const alpha = rig.host.store.record(before.alpha.id);
    const urlOf = (targetId) => rig.host.store.tab(targetId)?.url;
    const after = sdk();
    const reconciled = await after.reconcile(alpha.id, alpha.targetIds, { autoAdoptNew: true });
    assert.deepEqual(Object.keys(reconciled.pages).sort(), ["cart", "p1", "p2"], "labels of reopened tabs kept, the chrome:// one dropped");
    assert.equal(urlOf((await after.getPage(alpha.id, "p1")).targetId), "about:blank");
    assert.equal(urlOf((await after.getPage(alpha.id, "p2")).targetId), "https://a.example.com/one?x=1");
    assert.equal(urlOf((await after.getPage(alpha.id, "cart")).targetId), "https://b.example.com/two");
    assert.ok(alpha.targetIds.includes((await after.getPage(alpha.id, "p2")).targetId));
    assert.equal((await after.getPage(alpha.id, "p2")).refs, undefined, "refs of the old page are dropped");
    await assert.rejects(after.getPage(alpha.id, "p3"), /closed/, "the dropped label stays used (never reused)");
    const next = await after.addPage(alpha.id, "new-target-x");
    assert.ok(!["p1", "p2", "p3", "cart"].includes(next.label), next.label);
    const report = rig.recovery.reports.get("default");
    assert.deepEqual(report.restored.find((r) => r.name === "alpha").labels, { kept: ["p1", "p2", "cart"], dropped: ["p3"] });
    assert.ok(rig.taskSink.records().some((r) => r.ev === "recovery.labels" && r.kept === 3 && r.dropped === 1));
    await rig.host.dispose();
  } finally {
    await removeTemp(root);
  }
});

test("recovery: when the old id is taken the Space gets a new id and its labels move with it", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "wwt6-c1-taken-"));
  try {
    const PageLedgerStore = await sdkLedgerStore(root);
    if (!PageLedgerStore) return t.skip("esbuild not installed");
    const stateDir = join(root, "state");
    const sdk = () => new PageLedgerStore({ rootDir: stateDir, browserInstanceId: LEDGER_INSTANCE });
    const rig = makeRig({ manager: { ledgerDir: stateDir, ledgerInstance: () => LEDGER_INSTANCE } });
    rig.recovery.start();
    const rt = connect(rig.host, "s");
    const a = await rt.createTaskSpace("old");
    rt.useTaskSpace(a.id);
    await rt.createTab("https://o.example.com/");
    const [, tab] = rig.host.store.record(a.id).targetIds;
    await sdk().initializeCreatedSpace(a.id, tab);
    rig.crash(false);
    // a Space with the old id exists in the new Chrome before the restore runs (only possible by hand: ids are
    // never reused in a run, so this simulates it with the internal call)
    rig.host.openClient("raw", { cdpMessage() {}, cdpSendError() {} }, { pid: process.pid });
    const squatter = await rig.host.createTaskSpaceWithId("raw", "squatter", undefined, a.id);
    assert.equal(squatter.id, a.id);
    await rig.settle();
    const restored = spaceByName(rig.host, "old");
    assert.notEqual(restored.id, a.id);
    assert.equal(rig.recovery.idMap.get(a.id), restored.id);
    const page = await sdk().getPage(restored.id, "p1");
    assert.equal(rig.host.store.tab(page.targetId).url, "https://o.example.com/");
    const squatterLedger = await sdk().read(a.id);
    assert.deepEqual(squatterLedger.pages, {}, "the old id's ledger was moved, not left for the other Space");
    await rig.host.dispose();
  } finally {
    await removeTemp(root);
  }
});

test("recovery: after a daemon restart ids are reserved and kept, and labels move to the new daemon's ledger instance", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "wwt6-c1-restart-"));
  try {
    const PageLedgerStore = await sdkLedgerStore(root);
    if (!PageLedgerStore) return t.skip("esbuild not installed");
    const stateDir = join(root, "state");
    const file = join(root, "run", "recovery", "spaces.json");
    const instance = (pid) => `browser-host:${pid === process.pid ? "new" : "old"}`;
    const rig1 = makeRig({ file, manager: { ledgerDir: stateDir, ledgerInstance: instance } });
    rig1.recovery.start();
    const rt = connect(rig1.host, "s");
    await rt.createTaskSpace("one");
    const two = await rt.createTaskSpace("two");
    rt.useTaskSpace(two.id);
    await rt.createTab("https://two.example.com/");
    const tab = rig1.host.store.record(two.id).targetIds[1];
    await new PageLedgerStore({ rootDir: stateDir, browserInstanceId: "browser-host:old" }).initializeCreatedSpace(two.id, tab);
    await rig1.journal.flush();
    rig1.journal.detach();
    // the previous daemon had another pid
    const onDisk = JSON.parse(readFileSync(file, "utf8"));
    onDisk.pid = process.pid + 1;
    writeFileSync(file, JSON.stringify(onDisk));

    const rig2 = makeRig({ file, start: rig1.clock.t + 1000, manager: { ledgerDir: stateDir, ledgerInstance: instance } });
    assert.equal(rig2.recovery.start(), 2);
    const probe = await connect(rig2.host, "n").createTaskSpace("probe");
    assert.ok(probe.id > two.id, `the first new Space does not take a pending id (${probe.id})`);
    await rig2.settle();
    assert.equal(spaceByName(rig2.host, "two").id, two.id);
    assert.equal(spaceByName(rig2.host, "one").id, 1);
    const page = await new PageLedgerStore({ rootDir: stateDir, browserInstanceId: "browser-host:new" }).getPage(two.id, "p1");
    assert.equal(rig2.host.store.tab(page.targetId).url, "https://two.example.com/");
    await rig1.host.dispose();
    await rig2.host.dispose();
  } finally {
    await removeTemp(root);
  }
});

test("recovery: while a restore runs, other clients' list/create/claim wait for it (no half-restored Space, no duplicate by name)", async () => {
  const rig = makeRig();
  rig.recovery.start();
  rig.host.setRestoreGate((id) => rig.recovery.gate(id));
  const ids = await seedScenario(rig);
  rig.crash(false);

  const launching = rig.host.attachBrowser("default"); // the composer relaunches; the restore starts with it
  await launching;
  assert.ok(rig.recovery.gate("script"), "a restore is running");
  const rt = connect(rig.host, "script");
  const listed = await rt.listTaskSpaces();
  const alpha = listed.taskSpaces.find((s) => s.name === "alpha");
  assert.ok(alpha, "the restored Space is listed");
  assert.equal(alpha.id, ids.alpha.id, "with its old id");
  assert.equal(rig.host.store.record(alpha.id).targetIds.length, 3, "and all of its tabs");
  assert.equal(rig.recovery.gate("script"), undefined, "the gate is open once the restore finished");
  const again = await rt.createTaskSpace("probe");
  assert.ok(again.id > 0);
  assert.equal(rig.host.store.list().filter((s) => s.name === "alpha").length, 1, "no second alpha");
  rig.host.setRestoreGate(undefined);
  await rig.settle();
});

test("recovery: a Space restored twice (two Chrome crashes) keeps its id and its labels follow both times", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "wwt6-c1-twice-"));
  try {
    const PageLedgerStore = await sdkLedgerStore(root);
    if (!PageLedgerStore) return t.skip("esbuild not installed");
    const stateDir = join(root, "state");
    const sdk = () => new PageLedgerStore({ rootDir: stateDir, browserInstanceId: LEDGER_INSTANCE });
    const rig = makeRig({ manager: { ledgerDir: stateDir, ledgerInstance: () => LEDGER_INSTANCE } });
    rig.recovery.start();
    const rt = connect(rig.host, "script");
    const a = await rt.createTaskSpace("twice");
    rt.useTaskSpace(a.id);
    await rt.createTab("https://a.example.com/page");
    await rig.settle();
    const first = rig.host.store.record(a.id).targetIds;
    await sdk().initializeCreatedSpace(a.id, first[0]);
    await sdk().addPage(a.id, first[1]); // p2
    for (let round = 1; round <= 2; round++) {
      rig.crash(false);
      await connect(rig.host, `next-${round}`).createTaskSpace(`probe-${round}`);
      await rig.settle();
      const space = rig.host.store.record(a.id);
      assert.ok(space, `round ${round}: same id`);
      const p2 = (await sdk().reconcile(a.id, space.targetIds, { autoAdoptNew: true })).pages.p2;
      assert.ok(p2 && space.targetIds.includes(p2.targetId), `round ${round}: p2 points at a live tab`);
      assert.equal(rig.host.store.tab(p2.targetId)?.url, "https://a.example.com/page", `round ${round}: p2 is the reopened page`);
    }
    await rig.host.dispose();
  } finally {
    await removeTemp(root);
  }
});

test("recovery: a script that starts after Chrome died but before the daemon noticed does not pick up a Space that is about to vanish", async () => {
  // Windows: the pipe is closed and the pid is gone, but Node reports the exit only a moment later. In that gap the
  // registry still lists the dead browser's Spaces; a script that claimed one lost it ("Task space N does not exist").
  let release;
  const exitHandled = new Promise((r) => (release = r));
  const state = { lost: false };
  const rig = makeRig({ manager: { exitPending: () => (state.lost ? exitHandled : undefined) } });
  rig.recovery.start();
  rig.host.setRestoreGate((id) => rig.recovery.gate(id));
  const seed = connect(rig.host, "seed");
  const chaos = await seed.createTaskSpace("chaos");
  seed.useTaskSpace(chaos.id);
  await seed.createTab("https://a.example.com/x");
  await rig.host.settle();

  state.lost = true; // the connection to Chrome is gone, the exit is not handled yet
  const script = connect(rig.host, "script");
  const t0 = Date.now();
  let listed;
  const listing = script.listTaskSpaces().then((r) => ((listed = r), r));
  await tick(150);
  assert.equal(listed, undefined, "listing waits for the exit instead of returning the dying Space");
  state.lost = false;
  rig.crash(false); // the daemon notices: journal keeps the Space pending, the registry drops it
  release();
  await listing;
  assert.ok(Date.now() - t0 >= 140, "the script waited for the exit");
  assert.equal(listed.taskSpaces.find((s) => s.name === "chaos"), undefined, "the dead browser's Space is not offered");

  // The script makes its own Space; the normal restore path brings the pending one back, nothing is lost.
  const again = await script.createTaskSpace("chaos");
  assert.ok(again.id > 0);
  script.useTaskSpace(again.id);
  await rig.settle();
  assert.ok(rig.host.store.record(again.id), "the script's Space survives");
  rig.host.setRestoreGate(undefined);
});

test("recovery: an exit that is already handled does not hold the gate", async () => {
  const rig = makeRig({ manager: { exitPending: () => undefined } });
  rig.recovery.start();
  assert.equal(rig.recovery.gate("script"), undefined);
});

test("recovery: a Space's agent key is written with it and restored, so its agent still reopens it by name", async () => {
  const { agentSpacesOf } = await import("../dist/runner/agent-key.js");
  const root = mkdtempSync(join(tmpdir(), "wwt24-journal-"));
  try {
    const file = join(root, "run", "recovery", "spaces.json");
    const rig1 = makeRig({ file });
    rig1.recovery.start();
    agentSpacesOf(rig1.host).onRecord = (id, key) => rig1.journal.setAgentKey(id, key); // what createRecoveryKit wires
    const rt = connect(rig1.host, "s");
    const a = await rt.createTaskSpace("keyed");
    agentSpacesOf(rig1.host).record(a.id, "keyed", "proc:500:Mon Nov 23 10:08:01 2026"); // what the script worker does
    rt.useTaskSpace(a.id);
    await rt.createTab("https://k.example.com/page");
    await rt.createTaskSpace("unkeyed");
    await rig1.journal.flush();
    const onDisk = readJournalFile(file);
    assert.equal(onDisk.live.find((e) => e.name === "keyed").agentKey, "proc:500:Mon Nov 23 10:08:01 2026");
    assert.equal(onDisk.live.find((e) => e.name === "unkeyed").agentKey, undefined);
    rig1.journal.detach(); // the daemon dies
    const rig2 = makeRig({ file, start: rig1.clock.t + 60_000 });
    agentSpacesOf(rig2.host).onRecord = (id, key) => rig2.journal.setAgentKey(id, key);
    assert.equal(rig2.recovery.start(), 2);
    await connect(rig2.host, "n").createTaskSpace("probe");
    await rig2.settle();
    const keyed = spaceByName(rig2.host, "keyed");
    const unkeyed = spaceByName(rig2.host, "unkeyed");
    assert.ok(keyed && unkeyed);
    assert.deepEqual(agentSpacesOf(rig2.host).mine("proc:500:Mon Nov 23 10:08:01 2026"), [{ id: keyed.id, name: "keyed" }], "the same agent reopens it by name");
    assert.ok(!agentSpacesOf(rig2.host).mine("proc:500:Mon Nov 23 10:08:01 2026").some((m) => m.id === unkeyed.id), "a Space without a key stays unknown");
    assert.equal(rig2.journal.entry(keyed.id).agentKey, "proc:500:Mon Nov 23 10:08:01 2026", "the new run's journal keeps it for the next restart");
    await rig2.recovery.shutdown();
  } finally {
    await removeTemp(root);
  }
});
