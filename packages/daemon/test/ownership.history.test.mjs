/**
 * C3: an agent script that goes back with `page.evaluate(() => history.back())` must not hand control to the user.
 * Chrome reports every session-history traversal with the `forward_back` qualifier (webNavigation.onCommitted),
 * whether a person pressed Back or a script called `history.back()`; the input watcher treats an
 * unexplained `forward_back` commit as the user's Back button (T1c).
 *
 * Composition as in the product (createUi + SdkHost uiWiring "external"): observeAgentActions on the mux, the
 * DaemonInputWatcher fed by an extension stand-in, attachUi → host.ownership. FakeChrome cannot run page script,
 * so the commit Chrome would report is emitted by hand right after the agent's command, as the extension relays it.
 * Run: npm test -w @wwt/daemon -- --test-name-pattern="history"
 */
import test from "node:test";
import assert from "node:assert/strict";

import { FakeAgentInputLog } from "@wwt/protocol/testing";

import { AgentActionLog, DaemonInputWatcher, attachUi, observeAgentActions } from "../dist/ui/index.js";
import { cdp, connect, makeHost } from "./sdk-host-helpers.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fakePageBridge() {
  const input = new Set();
  const tab = new Set();
  return {
    available: () => true,
    onPageInput: (l) => (input.add(l), () => input.delete(l)),
    onTabEvent: (l) => (tab.add(l), () => tab.delete(l)),
    input: (e) => input.forEach((l) => l(e)),
    tab: (e) => tab.forEach((l) => l(e)),
  };
}

/** The expression the SDK's page.evaluate sends for a function (page-model.ts evaluateInSession). */
const pageEvaluate = (fn) => `(async function __btwinPageEvaluate() {\n  const __btwinCallback = (${fn});\n  return await __btwinCallback();\n})()`;

async function setup() {
  const clock = { t: 1_800_000_000_000, real: true };
  const now = () => (clock.real ? Date.now() : clock.t);
  const pageInput = fakePageBridge();
  const actions = new AgentActionLog(now);
  const watcher = new DaemonInputWatcher({ agentLog: new FakeAgentInputLog(), bridge: pageInput, actions, recheckMs: 0, now });
  const env = await makeHost({ host: { uiWiring: "external", inputWatcher: watcher, takeoverQuietMs: 50, takeoverMaxWaitMs: 200 } });
  const offObserve = observeAgentActions(env.mux, actions);
  const ui = attachUi({
    registry: env.host.store,
    control: env.host.ownership,
    overlay: { setSpaceState: async () => {}, forget() {} },
    watcher,
    bridge: env.bridge,
    isAgentTabAction: (s, t) => env.host.ownership.isAgentTabAction(s, t),
    hasHostSubscriber: () => false,
  });
  const sdk = connect(env.host, "agent");
  const ref = await sdk.createTaskSpace("history");
  sdk.useTaskSpace(ref.id);
  await sleep(20);
  const space = () => env.host.store.get(ref.id);
  const targetId = space().targetIds[0];
  const c = cdp(sdk);
  const sid = (await c.send("Target.attachToTarget", { targetId, flatten: true })).result.sessionId;
  await sleep(1600); // past the 1.5 s "agent tab action" window of the Space's first tab
  const commitBack = () =>
    pageInput.tab({ kind: "committed", targetId, windowId: space().windowId, at: now(), transitionType: "link", transitionQualifiers: ["forward_back"] });
  return {
    ...env,
    clock,
    sdk,
    c,
    sid,
    ref,
    targetId,
    space,
    commitBack,
    async close() {
      ui.detach();
      offObserve();
      await env.host.dispose();
    },
  };
}

test("history: the agent's page.evaluate(() => history.back()) keeps control with the agent (C3 repro)", async () => {
  const env = await setup();
  assert.equal(env.space().ownership, "agent");
  await env.c.send("Runtime.evaluate", { expression: pageEvaluate("() => history.back()"), awaitPromise: true, returnByValue: true }, env.sid);
  env.commitBack(); // what Chrome reports for the traversal
  await sleep(20);
  assert.equal(env.space().ownership, "agent", "the agent's own Back is not a take-over");
  // the same for history.go(-1) through Runtime.callFunctionOn, and the Navigation API
  await env.c.send("Runtime.callFunctionOn", { functionDeclaration: "function(){ history.go(-1); }", objectId: "x" }, env.sid);
  env.commitBack();
  await env.c.send("Runtime.evaluate", { expression: "navigation.back()" }, env.sid);
  env.commitBack();
  await sleep(20);
  assert.equal(env.space().ownership, "agent");
  await env.close();
});

test("history: the user's Back button still takes over — right away, and after an agent history call that did not navigate", async () => {
  const env = await setup();
  env.commitBack(); // no agent command: the person pressed Back
  await sleep(20);
  assert.equal(env.space().ownership, "agentDelegatedToUser", "user Back takes over (T1c)");
  await env.host.ownership.giveBack(env.ref.id, "app");
  assert.equal(env.space().ownership, "agent");

  // one agent history.back() explains one commit, not two: a second Back right after it is the user's
  await env.c.send("Runtime.evaluate", { expression: pageEvaluate("() => history.back()") }, env.sid);
  env.commitBack();
  env.commitBack();
  await sleep(20);
  assert.equal(env.space().ownership, "agentDelegatedToUser", "the second commit is the person's");
  await env.host.ownership.giveBack(env.ref.id, "app");

  // an agent history.back() that did not navigate (no history) does not cover a user Back seconds later
  env.clock.real = false;
  await env.c.send("Runtime.evaluate", { expression: pageEvaluate("() => history.back()") }, env.sid);
  env.clock.t += 6000;
  env.commitBack();
  await sleep(20);
  assert.equal(env.space().ownership, "agentDelegatedToUser", "an expectation older than its window is not used");
  await env.close();
});

test("history: scripts that only mention history (reads, pushState) are not agent navigations", async () => {
  const env = await setup();
  for (const expression of ["history.length", "history.state", "history.pushState({}, '', '/x')", "location.href"]) {
    await env.c.send("Runtime.evaluate", { expression }, env.sid);
  }
  env.commitBack();
  await sleep(20);
  assert.equal(env.space().ownership, "agentDelegatedToUser");
  await env.close();
});
