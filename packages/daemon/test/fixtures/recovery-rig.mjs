// Real-Chrome rig: ChromeHostImpl + SdkHost + RecoveryManager + TaskLog, wired the way the composer
// should wire them. Only use inside withRealBrowserLock, with a temporary profile folder.
import { createServer } from "node:http";
import { join } from "node:path";

import { createFakeSdkRuntime } from "@wwt/protocol/testing";

import { extensionDir } from "@wwt/extension";

import { ChromeHostImpl } from "../../dist/chrome/index.js";
import { RingAgentInputLog } from "../../dist/input/index.js";
import { createUi } from "../../dist/ui/index.js";
import { SdkHost, staticProfiles } from "../../dist/sdk-host/index.js";
import { RecoveryManager, SpaceJournal } from "../../dist/recovery/index.js";
import { TaskLog, TaskLogWriter } from "../../dist/tasklog/index.js";

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const PROFILE_ID = "wwt14";

/** Tiny page server on 127.0.0.1: `/p/<name>` answers a page titled `<name>`. */
export async function startPages() {
  const server = createServer((req, res) => {
    const name = decodeURIComponent((req.url ?? "/").split("/").pop()?.split("?")[0] ?? "x");
    res.writeHead(200, { "content-type": "text/html" });
    res.end(`<!doctype html><title>${name}</title><body><h1>${name}</h1></body>`);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  return { port, url: (name) => `http://127.0.0.1:${port}/p/${name}`, close: () => new Promise((r) => server.close(r)) };
}

/**
 * Builds and starts the rig.
 * @param {{ dir: string, journalFile: string, logDir: string, quickCrashMs?: number }} o
 */
export async function startRig(o) {
  const inputLog = new RingAgentInputLog();
  const chromeHost = new ChromeHostImpl({ inputLog });
  const withExtension = o.extension ?? true; // the product runs with the companion extension (D-TAB 1st plan: no focus change)
  const journal = new SpaceJournal({ file: o.journalFile, debounceMs: 100 });
  const writer = new TaskLogWriter({ dir: o.logDir });
  const taskLog = new TaskLog({ sink: writer, usageIntervalMs: 0 });
  const logLines = [];
  let recovery;
  const uis = [];
  const host = new SdkHost({
    uiWiring: withExtension ? "external" : "internal",
    inputLog,
    profiles: staticProfiles([{ id: PROFILE_ID, name: "wwt14", isDefault: true }]),
    browsers: {
      async ensure(profileId) {
        let inst;
        for (let i = 0; ; i++) {
          try {
            inst = await chromeHost.launch({ id: profileId, userDataDir: o.dir });
            break;
          } catch (e) {
            if (e.code !== "PROFILE_IN_USE" || i >= 20) throw e; // the dead Chrome's lock can linger for a moment
            await sleep(500);
          }
        }
        taskLog.auditCdp(inst.mux, { profileId, onActivity: (id) => journal.touch(id) });
        let bridge;
        if (withExtension) {
          const ui = await createUi({ mux: inst.mux, agentLog: inputLog, extensionPath: extensionDir() });
          if (ui.extensionError) logLines.push(`running without the extension: ${ui.extensionError}`);
          ui.attach({
            registry: host.store,
            control: host.ownership,
            isAgentTabAction: (s, t) => host.ownership.isAgentTabAction(s, t),
            hasHostSubscriber: () => false,
          });
          bridge = ui.bridge;
          uis.push(ui);
        }
        recovery.scheduleRestore(profileId); // right after the launch, never awaited here
        return { mux: inst.mux, bridge };
      },
    },
    windowSize: { width: 640, height: 480 },
    log: (m, e) => logLines.push(`${m} ${e ? String(e?.message ?? e) : ""}`),
  });
  recovery = new RecoveryManager({ host, journal, journalFile: o.journalFile, taskLog, quickCrashMs: o.quickCrashMs, log: (m) => logLines.push(m) });
  chromeHost.onExit((info) => {
    recovery.onChromeExit(info); // first, before detachBrowser
    host.detachBrowser(info.profileId);
  });
  recovery.start();
  taskLog.attachRegistry(host.store);
  taskLog.daemonStart({ version: "rig", pid: process.pid, resumed: recovery.previousUnclean });
  let n = 0;
  return {
    host,
    chromeHost,
    recovery,
    journal,
    taskLog,
    writer,
    logLines,
    /** A script-like SDK client. */
    sdk: (label = "script") => createFakeSdkRuntime(host, `${label}-${++n}`, { pid: process.pid }),
    chromePid: () => chromeHost.get(PROFILE_ID)?.pid,
    /** Spaces as plain data (names, ownership, tab URLs). */
    state() {
      return host.store.list().map((s) => ({
        id: s.id,
        name: s.name,
        ownership: s.ownership,
        createdBy: s.createdBy,
        stateText: s.stateText,
        tabs: host.store.tabsOf(host.store.record(s.id)).map((t) => t.url),
        active: host.store.tab(s.activeTargetId ?? "")?.url,
      }));
    },
    /** Page targets of the live Chrome, straight from Chrome. */
    async chromePages() {
      const inst = chromeHost.get(PROFILE_ID);
      const { targetInfos } = await inst.mux.browserCall("Target.getTargets");
      return targetInfos.filter((t) => t.type === "page").map((t) => t.url);
    },
    async close() {
      for (const ui of uis) await ui.dispose?.().catch(() => {});
      await recovery.shutdown().catch(() => {});
      await host.dispose().catch(() => {});
      await chromeHost.close().catch(() => {});
      await taskLog.close().catch(() => {});
    },
  };
}
