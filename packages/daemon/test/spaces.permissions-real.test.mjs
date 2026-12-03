/**
 * spaces (real Chrome): permission states a page can read are the same as in an
 * untouched Chrome.
 *
 * Three temporary profiles, same product launcher:
 *   A. untouched Chrome — baseline
 *   B. Chrome driven by SdkHost with default options — must equal A
 *   C. SdkHost with the opt-in `defaultDenyPermissions: true` — must differ (the test can see the signal)
 * Each page is a local http://127.0.0.1 page (secure context). States are read in an isolated
 * world: `Notification.permission` and `navigator.permissions.query` for every prompt-type name.
 *
 * Opt-in: WWT_REAL_BROWSER=1 (takes the real-browser lock; windows small, in the work area, background).
 * Run: WWT_REAL_BROWSER=1 npm test -w @wwt/daemon -- --test-name-pattern="spaces"
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { acquireRealBrowserLock } from "../../../test/lib/realbrowser-lock.mjs";

const NAMES = [
  "notifications", "geolocation", "camera", "microphone", "midi", "clipboard-read", "clipboard-write",
  "local-fonts", "window-management", "storage-access", "top-level-storage-access", "idle-detection",
  "display-capture", "speaker-selection", "captured-surface-control", "background-sync", "persistent-storage",
  "screen-wake-lock", "accelerometer", "gyroscope", "magnetometer", "payment-handler", "local-network-access",
];

const QUERY = `(async () => {
  const out = { Notification: typeof Notification === "undefined" ? "n/a" : Notification.permission };
  for (const name of ${JSON.stringify(NAMES)}) {
    try { out[name] = (await navigator.permissions.query({ name })).state; }
    catch (e) { out[name] = "error:" + e.name; }
  }
  return out;
})()`;

const skip = process.env.WWT_REAL_BROWSER === "1" ? false : "set WWT_REAL_BROWSER=1 (real Chrome, takes the real-browser lock)";

async function isolatedEval(session, targetId, expression) {
  const { executionContextId } = await session.send("Page.createIsolatedWorld", { frameId: targetId, worldName: "wwt-perm-test" });
  const r = await session.send("Runtime.evaluate", { expression, contextId: executionContextId, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 300));
  return r.result.value;
}

async function readStates(mux, targetId, url) {
  const session = await mux.internalSession(targetId);
  try {
    for (let i = 0; i < 100; i++) {
      const s = await isolatedEval(session, targetId, "({href: location.href, ready: document.readyState})").catch(() => undefined);
      if (s && s.href === url && s.ready === "complete") break;
      await new Promise((r) => setTimeout(r, 50));
    }
    return await isolatedEval(session, targetId, QUERY);
  } finally {
    await session.detach().catch(() => {});
  }
}

test("spaces (real Chrome): page-visible permission states equal an untouched Chrome; opt-in deny is the only difference", { skip, timeout: 1_500_000 }, async () => {
  const { ChromeHostImpl } = await import("../dist/chrome/index.js");
  const { SdkHost, staticBrowsers, staticProfiles } = await import("../dist/sdk-host/index.js");
  const { createFakeSdkRuntime } = await import("@wwt/protocol/testing");

  const server = createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<!doctype html><title>perm</title><p>permission parity</p>");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${server.address().port}/perm`;
  const lock = await acquireRealBrowserLock({ owner: "[wwt] 6 permission parity", timeoutMs: 20 * 60_000 });
  const root = mkdtempSync(join(tmpdir(), "wwt6-perm-"));
  const chromeHost = new ChromeHostImpl();
  const states = {};
  try {
    // A. untouched
    {
      const inst = await chromeHost.launch({ id: "pristine", userDataDir: join(root, "a") });
      const { targetId } = await inst.mux.browserCall("Target.createTarget", { url, newWindow: true, background: true, left: 60, top: 60, width: 640, height: 480 });
      states.pristine = await readStates(inst.mux, targetId, url);
      await chromeHost.close("pristine");
    }
    // B, C. through SdkHost
    for (const [key, deny] of [["host", false], ["optIn", true]]) {
      const inst = await chromeHost.launch({ id: key, userDataDir: join(root, key) });
      const host = new SdkHost({
        profiles: staticProfiles([{ id: key, name: key, isDefault: true }]),
        browsers: staticBrowsers({ [key]: { mux: inst.mux } }),
        windowSize: { width: 640, height: 480 },
        ...(deny ? { defaultDenyPermissions: true } : {}),
        log: () => {},
      });
      await host.attachBrowser(key);
      if (deny) await host.permissionReport(key);
      const sdk = createFakeSdkRuntime(host, `perm-${key}`);
      const ref = await sdk.createTaskSpace(`perm-${key}`);
      sdk.useTaskSpace(ref.id);
      const { targetId } = await sdk.createTab(url);
      states[key] = await readStates(inst.mux, targetId, url);
      await sdk.close();
      await host.dispose();
      await chromeHost.close(key);
    }
  } finally {
    await chromeHost.close().catch(() => {});
    server.close();
    for (let i = 0; i < 10; i++) {
      try {
        rmSync(root, { recursive: true, force: true });
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 500));
      }
    }
    await lock.release();
  }
  process.stdout.write(`# permission states ${JSON.stringify(states)}\n`);
  assert.equal(states.pristine.Notification, "default", "baseline: a person's Chrome");
  assert.deepEqual(states.host, states.pristine, "SdkHost (default options) must not change page-visible permission states");
  assert.equal(states.optIn.Notification, "denied", "the opt-in deny is visible (sanity: the test sees the denied state)");
  assert.notDeepEqual(states.optIn, states.pristine);
});
