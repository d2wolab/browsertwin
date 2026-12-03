/**
 * Native contract conformance suite (12 items).
 * Implementation-independent: every test receives an adapter.
 *
 * Adapter shape (see adapters/fake.mjs for the reference):
 *
 *   {
 *     name: string,
 *     available(): Promise<true | string>      // string = skip reason
 *     setup(): Promise<env>
 *     connect(env, label): Promise<rt>        // `rt` as one fresh script process sees it; rt.close?() optional
 *     disconnect?(env, rt): Promise<void>
 *     createUserSpace?(env, name): Promise<number>   // a window the user opened (item 7)
 *     chromeCommands?(env): {method, sessionId?}[]   // commands that really reached Chrome (item 9)
 *     runScript(env, source, { sdkPath? }): Promise<{ code, stdout, stderr }>
 *                                              // run ESM `source` in a separate script process with
 *                                              // globalThis.btwinRuntime installed (and the SDK at sdkPath imported first)
 *     teardown(env): Promise<void>
 *   }
 *
 * Adapters live in test/contract/adapters/: fake.mjs, worker.mjs,
 * daemon-real.mjs.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { validateSnapshot } from "../lib/snapshot-grammar.mjs";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
/** SDK bundle produced by `npm run build:sdk`. */
export const SDK_ENTRY = join(repoRoot, "dist", "sdk", "index.js");

const SDK_METHODS = [
  "useTaskSpace", "listTaskSpaces", "createTaskSpace", "claimTaskSpace", "closeTaskSpace",
  "completeTaskSpace", "handOffTaskSpace", "takeOverTaskSpace", "setAgentTaskState", "listProfiles",
  "createTab", "listTabs", "snapshot", "animationHighlightMouseToPosition", "sendCDPMessage",
];

/** Small CDP client over rt.sendCDPMessage / onCDPMessage. */
export function cdpOver(rt) {
  let nextId = 1;
  const waiting = new Map();
  const messages = [];
  const sendErrors = [];
  rt.onCDPMessage = (payload) => {
    const msg = JSON.parse(payload);
    messages.push(msg);
    if (typeof msg.id === "number" && waiting.has(msg.id)) {
      waiting.get(msg.id)(msg);
      waiting.delete(msg.id);
    }
  };
  rt.onSendCDPMessageError = (message, code) => sendErrors.push({ message, code });
  return {
    messages,
    sendErrors,
    /** Sends with an explicit id (to test id collisions) or the next id. */
    send(method, params = {}, sessionId, id = nextId++) {
      return new Promise((resolve) => {
        waiting.set(id, resolve);
        rt.sendCDPMessage(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      });
    },
    waitSendError(timeoutMs = 2000) {
      return new Promise((resolve, reject) => {
        const start = Date.now();
        const tick = () => {
          if (sendErrors.length) return resolve(sendErrors.shift());
          if (Date.now() - start > timeoutMs) return reject(new Error("no onSendCDPMessageError"));
          setTimeout(tick, 10);
        };
        tick();
      });
    },
  };
}

function expectTypeError(fn, label) {
  let threw;
  try {
    const r = fn();
    if (r && typeof r.then === "function") r.catch(() => {});
  } catch (error) {
    threw = error;
  }
  assert.ok(threw, `${label}: expected a synchronous TypeError`);
  assert.ok(threw instanceof TypeError, `${label}: not a TypeError (${threw})`);
  assert.equal(threw.error_code, "BTWIN_INVALID_ARGUMENT", `${label}: error_code`);
}

/**
 * Registers the 12 contract tests for one adapter.
 * @param {object} adapter
 */
export function defineContractSuite(adapter) {
  test(`contract[${adapter.name}]`, async (t) => {
    const ready = await adapter.available();
    if (ready !== true) {
      t.skip(String(ready));
      return;
    }
    const env = await adapter.setup();
    const opened = [];
    const connect = async (label) => {
      const rt = await adapter.connect(env, label);
      opened.push(rt);
      return rt;
    };
    t.after(async () => {
      for (const rt of opened) {
        if (adapter.disconnect) await adapter.disconnect(env, rt).catch(() => {});
        else if (typeof rt.close === "function") await rt.close().catch(() => {});
      }
      await adapter.teardown(env);
    });

    await t.test("01 the runtime is a plain object with own enumerable writable methods", async () => {
      const rt = await connect("c01");
      assert.equal(typeof rt, "object");
      assert.ok(!Object.isFrozen(rt) && Object.isExtensible(rt));
      for (const name of SDK_METHODS) {
        const d = Object.getOwnPropertyDescriptor(rt, name);
        assert.ok(d, `missing own property ${name}`);
        assert.equal(typeof d.value, "function", `${name} is not a function`);
        assert.ok(d.enumerable, `${name} not enumerable`);
        assert.ok(d.writable, `${name} not writable`);
      }
      rt.onCDPMessage = () => {};
      rt.onSendCDPMessageError = () => {};
      rt.helpers = {};
      assert.equal(typeof rt.onCDPMessage, "function");
    });

    await t.test("02 argument validation throws TypeError(BTWIN_INVALID_ARGUMENT) synchronously", async () => {
      const rt = await connect("c02");
      const bad = [
        ["useTaskSpace('x')", () => rt.useTaskSpace("x")],
        ["useTaskSpace()", () => rt.useTaskSpace()],
        ["useTaskSpace(1, 2)", () => rt.useTaskSpace(1, 2)],
        ["listTaskSpaces(1)", () => rt.listTaskSpaces(1)],
        ["createTaskSpace('')", () => rt.createTaskSpace("")],
        ["createTaskSpace(1)", () => rt.createTaskSpace(1)],
        ["createTaskSpace('a', 1)", () => rt.createTaskSpace("a", 1)],
        ["createTaskSpace('a', 'b', 'c')", () => rt.createTaskSpace("a", "b", "c")],
        ["claimTaskSpace('x')", () => rt.claimTaskSpace("x")],
        ["claimTaskSpace(1, 2)", () => rt.claimTaskSpace(1, 2)],
        ["closeTaskSpace(1)", () => rt.closeTaskSpace(1)],
        ["completeTaskSpace(1)", () => rt.completeTaskSpace(1)],
        ["handOffTaskSpace(1)", () => rt.handOffTaskSpace(1)],
        ["takeOverTaskSpace(1)", () => rt.takeOverTaskSpace(1)],
        ["setAgentTaskState()", () => rt.setAgentTaskState()],
        ["setAgentTaskState(1)", () => rt.setAgentTaskState(1)],
        ["listProfiles(1)", () => rt.listProfiles(1)],
        ["createTab()", () => rt.createTab()],
        ["createTab(1)", () => rt.createTab(1)],
        ["listTabs(1)", () => rt.listTabs(1)],
        ["animationHighlightMouseToPosition(1)", () => rt.animationHighlightMouseToPosition(1)],
        ["animationHighlightMouseToPosition('a', 1)", () => rt.animationHighlightMouseToPosition("a", 1)],
        ["sendCDPMessage()", () => rt.sendCDPMessage()],
        ["sendCDPMessage({})", () => rt.sendCDPMessage({})],
      ];
      for (const [label, fn] of bad) expectTypeError(fn, label);
      assert.equal(rt.useTaskSpace(12345), 12345, "useTaskSpace returns id synchronously");
    });

    await t.test("03 task calls before selection: BTWIN_TASK_SPACE_NOT_SELECTED (object; snapshot rejects; CDP via onSendCDPMessageError)", async () => {
      const rt = await connect("c03");
      const tabs = await rt.listTabs();
      assert.equal(tabs.error_code, "BTWIN_TASK_SPACE_NOT_SELECTED");
      assert.equal(typeof tabs.error, "string");
      const created = await rt.createTab("about:blank");
      assert.equal(created.error_code, "BTWIN_TASK_SPACE_NOT_SELECTED");
      await assert.rejects(rt.snapshot(), (e) => e instanceof Error && e.error_code === "BTWIN_TASK_SPACE_NOT_SELECTED");
      const cdp = cdpOver(rt);
      rt.sendCDPMessage(JSON.stringify({ id: 1, method: "Target.getTargets" }));
      const err = await cdp.waitSendError();
      assert.equal(err.code, "BTWIN_TASK_SPACE_NOT_SELECTED");
    });

    await t.test("04 createTaskSpace → {id, taskId, name}; listed as agent/agent", async () => {
      const rt = await connect("c04");
      const name = `contract-04-${Date.now()}`;
      const ref = await rt.createTaskSpace(name);
      assert.equal(typeof ref.id, "number");
      assert.equal(ref.name, name);
      assert.equal(ref.taskId, name);
      const { taskSpaces } = await rt.listTaskSpaces();
      const s = taskSpaces.find((x) => x.id === ref.id);
      assert.ok(s, "space listed");
      assert.equal(s.createdBy, "agent");
      assert.equal(s.ownership, "agent");
      assert.ok(Array.isArray(s.recentTabTitles));
      const { profiles } = await rt.listProfiles();
      assert.ok(profiles.length >= 1 && profiles.some((p) => p.isDefault));
      const missing = await rt.createTaskSpace(`${name}-x`, "no-such-profile");
      assert.deepEqual(missing, { error: "Profile not found", error_code: "BTWIN_PROFILE_NOT_FOUND" });
      rt.useTaskSpace(ref.id);
      await rt.closeTaskSpace();
    });

    await t.test("05 handOff: gated calls report manual_takeover; CDP send error BTWIN_TASK_SPACE_USER_IN_CONTROL", async () => {
      const rt = await connect("c05");
      const ref = await rt.createTaskSpace(`contract-05-${Date.now()}`);
      rt.useTaskSpace(ref.id);
      const msg = await rt.handOffTaskSpace();
      assert.equal(msg, `${ref.id} has been handed off to the user.`);
      const { taskSpaces } = await rt.listTaskSpaces();
      assert.equal(taskSpaces.find((x) => x.id === ref.id).ownership, "agentDelegatedToUser");
      assert.deepEqual(await rt.listTabs(), { error: "manual_takeover", error_code: "BTWIN_TASK_SPACE_USER_IN_CONTROL" });
      const tab = await rt.createTab("about:blank");
      assert.equal(tab.error_code, "BTWIN_TASK_SPACE_USER_IN_CONTROL");
      await assert.rejects(rt.snapshot(), (e) => e.error_code === "BTWIN_TASK_SPACE_USER_IN_CONTROL" && /manual_takeover/.test(e.message));
      const probe = await rt.setAgentTaskState("Waiting for the user");
      assert.deepEqual(probe, { error: "manual_takeover", error_code: "BTWIN_TASK_SPACE_USER_IN_CONTROL" });
      const cdp = cdpOver(rt);
      rt.sendCDPMessage(JSON.stringify({ id: 1, method: "Target.getTargets" }));
      assert.equal((await cdp.waitSendError()).code, "BTWIN_TASK_SPACE_USER_IN_CONTROL");
      // not gated
      assert.ok(Array.isArray((await rt.listProfiles()).profiles));
      assert.equal(await rt.takeOverTaskSpace(), `${ref.id} has been taken over by the agent.`);
      await rt.closeTaskSpace();
    });

    await t.test("06 takeOver restores; complete → user (same id); close → NOT_FOUND", async () => {
      const rt = await connect("c06");
      const ref = await rt.createTaskSpace(`contract-06-${Date.now()}`);
      rt.useTaskSpace(ref.id);
      await rt.handOffTaskSpace();
      await rt.takeOverTaskSpace();
      const tabs = await rt.listTabs();
      assert.ok(Array.isArray(tabs.tabs) && tabs.tabs.length >= 1, "listTabs works again");
      assert.equal(tabs.tabs.filter((x) => x.active).length, 1);
      for (const tab of tabs.tabs) {
        assert.equal(typeof tab.index, "number");
        assert.equal(typeof tab.targetId, "string");
        assert.equal(typeof tab.url, "string");
        assert.equal(typeof tab.title, "string");
      }
      assert.equal(await rt.setAgentTaskState("working"), `${ref.id} state updated.`);
      assert.equal(await rt.completeTaskSpace(), `${ref.id} task space completed.`);
      let s = (await rt.listTaskSpaces()).taskSpaces.find((x) => x.id === ref.id);
      assert.equal(s.ownership, "user");

      const ref2 = await rt.createTaskSpace(`contract-06b-${Date.now()}`);
      rt.useTaskSpace(ref2.id);
      assert.equal(await rt.closeTaskSpace(), `${ref2.id} task space closed.`);
      s = (await rt.listTaskSpaces()).taskSpaces.find((x) => x.id === ref2.id);
      assert.equal(s, undefined);
      rt.useTaskSpace(ref2.id);
      assert.equal((await rt.listTabs()).error_code, "BTWIN_TASK_SPACE_NOT_FOUND");
      assert.equal((await rt.closeTaskSpace()).error_code, "BTWIN_TASK_SPACE_NOT_FOUND");
    });

    await t.test("07 claimTaskSpace keeps id and tabs, does not select", async (st) => {
      if (!adapter.createUserSpace) return st.skip("adapter has no createUserSpace");
      const rt = await connect("c07");
      const userId = await adapter.createUserSpace(env, `user-07-${Date.now()}`);
      let s = (await rt.listTaskSpaces()).taskSpaces.find((x) => x.id === userId);
      assert.equal(s.createdBy, "user");
      assert.equal(s.ownership, "user");
      const titles = s.recentTabTitles.length;
      const claimed = await rt.claimTaskSpace(userId, "claimed-07");
      assert.deepEqual(claimed, { id: userId, taskId: "claimed-07", name: "claimed-07" });
      s = (await rt.listTaskSpaces()).taskSpaces.find((x) => x.id === userId);
      assert.equal(s.ownership, "agent");
      assert.equal(s.name, "claimed-07");
      assert.equal((await rt.listTabs()).error_code, "BTWIN_TASK_SPACE_NOT_SELECTED", "claim must not select");
      rt.useTaskSpace(userId);
      const tabs = await rt.listTabs();
      assert.equal(tabs.tabs.length, titles, "tabs kept");
      const missing = await rt.claimTaskSpace(987654);
      assert.deepEqual(missing, { error: "Task space not found: 987654", error_code: "BTWIN_TASK_SPACE_NOT_FOUND" });
      await rt.closeTaskSpace();
    });

    await t.test("08 two processes, same CDP ids: no mixing; session events stay with the owner", async () => {
      const a = await connect("c08a");
      const b = await connect("c08b");
      const ra = await a.createTaskSpace(`contract-08a-${Date.now()}`);
      const rb = await b.createTaskSpace(`contract-08b-${Date.now()}`);
      a.useTaskSpace(ra.id);
      b.useTaskSpace(rb.id);
      const ta = (await a.listTabs()).tabs[0].targetId;
      const tb = (await b.listTabs()).tabs[0].targetId;
      const ca = cdpOver(a);
      const cb = cdpOver(b);
      const [aa, ab] = await Promise.all([
        ca.send("Target.attachToTarget", { targetId: ta, flatten: true }, undefined, 1),
        cb.send("Target.attachToTarget", { targetId: tb, flatten: true }, undefined, 1),
      ]);
      const sa = aa.result.sessionId;
      const sb = ab.result.sessionId;
      assert.ok(sa && sb && sa !== sb);
      const rounds = [];
      for (let id = 2; id < 22; id++) {
        rounds.push(ca.send("Target.getTargetInfo", { targetId: ta }, undefined, id));
        rounds.push(cb.send("Target.getTargetInfo", { targetId: tb }, undefined, id));
      }
      const replies = await Promise.all(rounds);
      replies.forEach((r, i) => assert.equal(r.result.targetInfo.targetId, i % 2 === 0 ? ta : tb, `reply ${i} mixed`));
      for (const list of [ca.messages, cb.messages]) {
        const ids = list.filter((m) => typeof m.id === "number").map((m) => m.id);
        assert.equal(new Set(ids).size, ids.length, "each id answered once");
      }
      // Space boundary: B cannot attach A's tab.
      const cross = await cb.send("Target.attachToTarget", { targetId: ta, flatten: true });
      assert.ok(cross.error, "cross-space attach must fail");
      // Session events: Runtime.enable on a non-automated session emits executionContextCreated to A only.
      await ca.send("Runtime.enable", {}, sa);
      await new Promise((r) => setTimeout(r, 50));
      assert.ok(ca.messages.some((m) => m.method === "Runtime.executionContextCreated" && m.sessionId === sa), "owner got its event");
      assert.ok(!cb.messages.some((m) => m.sessionId === sa), "other process got none of A's session traffic");
      await ca.send("Runtime.disable", {}, sa);
      await a.closeTaskSpace();
      await b.closeTaskSpace();
    });

    await t.test("09 btwinAutomation.enable/disable/ping and virtual Runtime.enable", async () => {
      const rt = await connect("c09");
      const ref = await rt.createTaskSpace(`contract-09-${Date.now()}`);
      rt.useTaskSpace(ref.id);
      const target = (await rt.listTabs()).tabs[0].targetId;
      const c = cdpOver(rt);
      const sid = (await c.send("Target.attachToTarget", { targetId: target, flatten: true })).result.sessionId;
      assert.deepEqual((await c.send("btwinAutomation.ping", {}, sid)).result, { result: "pong" });
      assert.deepEqual((await c.send("btwinAutomation.enable", {}, sid)).result, {});
      const unknown = await c.send("btwinAutomation.foo", {}, sid);
      assert.equal(unknown.error?.code, -32601);
      const before = adapter.chromeCommands ? adapter.chromeCommands(env).length : 0;
      assert.deepEqual((await c.send("Runtime.enable", {}, sid)).result, {});
      if (adapter.chromeCommands) {
        const sent = adapter.chromeCommands(env).slice(before);
        assert.ok(!sent.some((m) => m.method === "Runtime.enable" && m.sessionId === sid), "Runtime.enable must not reach Chrome on an automated session");
      }
      assert.deepEqual((await c.send("btwinAutomation.disable", {}, sid)).result, {});
      if (adapter.chromeCommands) {
        const sent = adapter.chromeCommands(env).slice(before);
        assert.ok(sent.some((m) => m.method === "Runtime.enable" && m.sessionId === sid), "after disable the pending Runtime.enable reaches Chrome");
      }
      await rt.closeTaskSpace();
    });

    await t.test("10 snapshot follows the §3.2 grammar; refs match the text", async () => {
      const rt = await connect("c10");
      const ref = await rt.createTaskSpace(`contract-10-${Date.now()}`);
      rt.useTaskSpace(ref.id);
      const snap = await rt.snapshot();
      validateSnapshot(snap);
      const probe = await rt.snapshot({ maxResultLength: 1 });
      assert.equal(typeof probe.content, "string");
      await rt.closeTaskSpace();
    });

    await t.test("11 process.ppid is stable across script processes", async () => {
      const src = "process.stdout.write(JSON.stringify({ ppid: process.ppid, pid: process.pid, runtime: typeof globalThis.btwinRuntime }));";
      const one = await adapter.runScript(env, src, {});
      const two = await adapter.runScript(env, src, {});
      assert.equal(one.code, 0, one.stderr);
      assert.equal(two.code, 0, two.stderr);
      const a = JSON.parse(one.stdout.trim().split("\n").pop());
      const b = JSON.parse(two.stdout.trim().split("\n").pop());
      assert.equal(a.runtime, "object");
      assert.equal(a.ppid, b.ppid, "ledger parent pid must not change");
      assert.notEqual(a.pid, b.pid, "each script runs in a fresh process");
    });

    await t.test("12 disposeSdk() empties callback slots and rejects pending requests", async (st) => {
      if (!existsSync(SDK_ENTRY)) return st.skip(`SDK bundle missing (${SDK_ENTRY}); run npm run build:sdk`);
      const sdkUrl = pathToFileURL(SDK_ENTRY).href;
      const src = `
        const { disposeSdk } = await import(${JSON.stringify(sdkUrl)});
        const out = (o) => process.stdout.write("\\n" + JSON.stringify(o) + "\\n");
        const space = await btwinRuntime.createTaskSpace("contract-12-" + Date.now());
        btwinRuntime.useTaskSpace(space.id);
        const original = btwinRuntime.sendCDPMessage;
        let armed = true, before;
        btwinRuntime.sendCDPMessage = function (message) {
          const r = original.call(this, message);
          if (armed) {
            armed = false;
            before = { onCDP: typeof btwinRuntime.onCDPMessage, onErr: typeof btwinRuntime.onSendCDPMessageError };
            queueMicrotask(() => { void disposeSdk(); });
          }
          return r;
        };
        let error;
        const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error("timeout: request neither sent nor rejected")), 5000));
        try { await Promise.race([globalThis.cdp("Target.getTargets"), timeout]); } catch (e) { error = e; }
        btwinRuntime.sendCDPMessage = original;
        out({ before, rejected: !!error, message: error && error.message, onCDP: typeof btwinRuntime.onCDPMessage, onErr: typeof btwinRuntime.onSendCDPMessageError });
        process.exit(0);
      `;
      const r = await adapter.runScript(env, src, { sdkPath: SDK_ENTRY });
      assert.equal(r.code, 0, r.stderr);
      const line = r.stdout.trim().split("\n").filter((l) => l.startsWith("{")).pop();
      const res = JSON.parse(line);
      assert.deepEqual(res.before, { onCDP: "function", onErr: "function" }, "SDK had bound the callbacks");
      assert.ok(res.rejected, "pending request rejected");
      assert.match(res.message, /disposed/);
      assert.equal(res.onCDP, "undefined");
      assert.equal(res.onErr, "undefined");
    });
  });
}
