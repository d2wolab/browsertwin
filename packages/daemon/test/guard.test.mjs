/**
 * Trust guard: per-site rules (allow / confirm / read-only / block) enforced on agent CDP, the network
 * watch, the confirm flow, the action log and the user-only rule changes. Fake mux; no Chrome.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  ActionLog,
  RULE_BLOCKED,
  RulesFile,
  TrustService,
  defaultRules,
  installTrustGuard,
  irreversibleReason,
  looseningOf,
  maskTokens,
  matchConfirmWord,
  normalizeSiteKey,
  parseRules,
  ruleFor,
  stricterOf,
  trustCommands,
} from "../dist/guard/index.js";
import { MemorySink } from "../dist/tasklog/writer.js";
import { CdpExtensionBridge } from "../dist/ui/extension-bridge.js";

const tick = () => new Promise((r) => setImmediate(r));

// ------------------------------------------------------------------ rules

test("rules: keys normalize; an origin beats a host, a longer host beats a shorter one, unknown sites follow the default", () => {
  assert.equal(normalizeSiteKey("https://Shop.Example/path?q=1"), "https://shop.example");
  assert.equal(normalizeSiteKey("*.Example.com."), "example.com");
  assert.equal(normalizeSiteKey("127.0.0.1:8080"), "127.0.0.1:8080");
  assert.equal(normalizeSiteKey("javascript:alert(1)"), undefined);
  assert.equal(normalizeSiteKey("ftp://x"), undefined);
  const r = { ...defaultRules(), sites: { "example.com": "read-only", "pay.example.com": "confirm", "https://pay.example.com": "block", "127.0.0.1:9": "block" } };
  assert.equal(ruleFor(r, "https://www.example.com/a").mode, "read-only");
  assert.equal(ruleFor(r, "http://pay.example.com/a").mode, "confirm");
  assert.equal(ruleFor(r, "https://pay.example.com/a").mode, "block");
  assert.equal(ruleFor(r, "https://notexample.com/").mode, "allow");
  assert.equal(ruleFor(r, "http://127.0.0.1:9/x").mode, "block");
  assert.equal(ruleFor(r, "http://127.0.0.1:10/x").mode, "allow");
  assert.equal(ruleFor(r, "about:blank").mode, "allow");
  assert.equal(ruleFor({ ...r, default: "read-only" }, "https://other.test/").mode, "read-only");
});

test("rules: confirm words match whole Latin words and Korean anywhere; the list is the user's", () => {
  const w = defaultRules().confirmWords;
  assert.equal(matchConfirmWord(w, "Pay now"), "pay");
  assert.equal(matchConfirmWord(w, "Display settings"), undefined);
  assert.equal(matchConfirmWord(w, "주문하기"), "주문");
  assert.equal(matchConfirmWord(w, "결제 진행"), "결제");
  assert.equal(matchConfirmWord(w, "Next"), undefined);
  assert.equal(matchConfirmWord(["확인"], "확인"), "확인");
  assert.equal(irreversibleReason(defaultRules(), { role: "button", name: "Continue", submit: true }, "click"), "form submit");
  assert.equal(irreversibleReason(defaultRules(), { role: "textbox", name: "q", editable: true, inForm: true }, "enter"), "form submit");
  assert.equal(irreversibleReason(defaultRules(), { role: "frame", name: "", frame: true }, "click"), "inside a frame BrowserTwin cannot read");
  assert.equal(irreversibleReason(defaultRules(), { role: "link", name: "Help" }, "click"), undefined);
});

test("rules: loosening is found key by key; the stricter of two sets wins per site", () => {
  const a = { ...defaultRules(), sites: { "bank.test": "read-only", "shop.test": "confirm" } };
  const b = { ...defaultRules(), sites: { "bank.test": "allow", "shop.test": "block" } };
  assert.deepEqual(looseningOf(a, b), ["bank.test: read-only → allow"]);
  assert.deepEqual(looseningOf(a, { ...a, sites: { ...a.sites, "x.test": "block" } }), []);
  assert.deepEqual(looseningOf(a, { ...a, confirmWords: a.confirmWords.filter((w) => w !== "pay") }), ["confirm words removed: pay"]);
  const s = stricterOf(a, b);
  assert.equal(s.sites["bank.test"], "read-only");
  assert.equal(s.sites["shop.test"], "block");
  assert.throws(() => parseRules('{"v":1,"sites":{"a.test":"maybe"}}'));
});

test("rules file: owner-only; unreadable → every site read-only; an outside loosening edit is held back", () => {
  const dir = mkdtempSync(join(tmpdir(), "wwt-rules-"));
  const f = new RulesFile(join(dir, "rules.json"));
  assert.equal(f.load().rules.default, "allow", "no file: nothing changes");
  f.save({ ...defaultRules(), sites: { "bank.test": "read-only" } });
  if (process.platform !== "win32") assert.equal(statSync(join(dir, "rules.json")).mode & 0o777, 0o600);
  assert.deepEqual(f.load().rules.sites, { "bank.test": "read-only" });
  writeFileSync(join(dir, "rules.json"), JSON.stringify({ v: 1, default: "allow", sites: { "bank.test": "allow", "new.test": "block" } }));
  const l = f.load();
  assert.equal(l.changedOutside, true);
  assert.deepEqual(l.heldBack, ["bank.test: read-only → allow"]);
  assert.equal(l.rules.sites["bank.test"], "read-only", "held back");
  assert.equal(l.rules.sites["new.test"], "block", "the stricter part applies");
  writeFileSync(join(dir, "rules.json"), "{ not json");
  const bad = f.load();
  assert.ok(bad.invalid);
  assert.equal(bad.rules.default, "read-only");
});

// ------------------------------------------------------------------ guard harness

function harness({ rules = defaultRules(), url = "https://shop.test/cart", answer = "approve", answerDelayMs = 0, holdMs, userInControl = false, now: nowIn, point = { role: "button", name: "Pay now" }, focused = { role: "textbox", name: "Card", editable: true } } = {}) {
  const handlers = [];
  const browserListeners = [];
  const sessions = [];
  const asked = [];
  let current = rules;
  const ruleListeners = new Set();
  const tabs = new Map([["T1", { url, windowId: 5, spaceId: 1 }]]);
  const mux = {
    registerInterceptor(pattern, handler) {
      const e = { pattern, handler };
      handlers.push(e);
      return () => handlers.splice(handlers.indexOf(e), 1);
    },
    onBrowserEvent(l) {
      browserListeners.push(l);
      return () => {};
    },
    async internalSession(targetId) {
      const listeners = [];
      const s = {
        targetId,
        sessionId: `int-${targetId}`,
        sent: [],
        async send(method, params) {
          s.sent.push({ method, params });
          return {};
        },
        onEvent(l) {
          listeners.push(l);
          return () => {};
        },
        emit(ev) {
          for (const l of listeners) l(ev);
        },
        async detach() {},
      };
      sessions.push(s);
      return s;
    },
  };
  let skew = 0;
  const now = () => (nowIn ? nowIn() : Date.now()) + skew;
  const notices = [];
  const sink = new MemorySink();
  const log = new ActionLog(sink);
  const confirmer = {
    async ask(req, timeoutMs) {
      asked.push({ req, timeoutMs });
      if (answerDelayMs) await new Promise((r) => setTimeout(r, answerDelayMs));
      return typeof answer === "function" ? answer(req) : answer;
    },
  };
  const guard = installTrustGuard(mux, {
    rules: () => current,
    onRulesChange: (l) => (ruleListeners.add(l), () => ruleListeners.delete(l)),
    tab: (t) => tabs.get(t),
    userInControl: () => userInControl,
    log,
    confirmer,
    ...(holdMs !== undefined ? { holdMs } : {}),
    now,
    notify: (t) => notices.push(t),
  });
  const forwarded = [];
  const send = async (method, params = {}, { targetId = "T1", spaceId = 1, clientKind = "sdk" } = {}) => {
    const ctx = {
      clientId: "c1",
      clientKind,
      spaceId,
      targetId,
      command: { id: 1, method, params, sessionId: targetId ? "S1" : undefined },
      async forward(m, p) {
        forwarded.push({ method: m, params: p });
        if (m === "Page.createIsolatedWorld") return { executionContextId: 9 };
        if (m === "DOM.describeNode") return { node: { backendNodeId: 3 } };
        if (m === "DOM.resolveNode") return { object: { objectId: "iso" } };
        if (m === "Target.getTargetInfo") return { targetInfo: { url: p.targetId === "EXT" ? "chrome-extension://abc/confirm.html" : "https://shop.test/" } };
        if (m === "Runtime.callFunctionOn") {
          const fn = String(p.functionDeclaration);
          if (fn.startsWith("function (x, y)")) return { result: { value: point } };
          return { result: { value: focused } };
        }
        return {};
      },
      emitToClient() {},
    };
    for (const h of handlers.filter((h) => h.pattern === "*" || h.pattern === method)) {
      const d = await h.handler(ctx);
      if (d) return d;
    }
    return undefined;
  };
  return {
    send,
    guard,
    log,
    sink,
    asked,
    sessions,
    notices,
    advance: (ms) => (skew += ms),
    forwarded,
    tabs,
    setRules(r) {
      current = r;
      for (const l of ruleListeners) l();
    },
    browserEvent(ev) {
      for (const l of browserListeners) l(ev);
    },
    entries: () => sink.lines.map((l) => JSON.parse(l)),
  };
}

const rules = (sites, extra = {}) => ({ ...defaultRules(), sites, ...extra });
const isRefusal = (d) => d && d.kind === "error" && d.message.startsWith(RULE_BLOCKED);

// ------------------------------------------------------------------ read-only

test("read-only: every action path fails with a clear rule message; moves, scrolls and reads pass", async () => {
  const h = harness({ rules: rules({ "shop.test": "read-only" }) });
  const blocked = [
    ["Input.dispatchMouseEvent", { type: "mousePressed", x: 10, y: 10, button: "left", clickCount: 1 }, "click"],
    ["Input.dispatchMouseEvent", { type: "mouseReleased", x: 10, y: 10 }, "click"],
    ["Input.insertText", { text: "hello" }, "type"],
    ["Input.dispatchKeyEvent", { type: "keyDown", key: "Enter" }, "press"],
    ["Input.dispatchKeyEvent", { type: "keyUp", key: "a" }, "press"],
    ["Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [] }, "dispatchTouchEvent"],
    ["Input.dispatchDragEvent", { type: "drop", x: 1, y: 1 }, "dispatchDragEvent"],
    ["DOM.setFileInputFiles", { files: ["/tmp/a"] }, "upload"],
    ["Runtime.callFunctionOn", { functionDeclaration: "function fillPreparation(value, clearFirst) {}", objectId: "o1" }, "fill"],
    ["Runtime.callFunctionOn", { functionDeclaration: "function focusElementForAction() {}", objectId: "o1" }, "press"],
    ["Runtime.callFunctionOn", { functionDeclaration: "function selectOptionsForAction(c) {}", objectId: "o1" }, "select"],
    ["Runtime.callFunctionOn", { functionDeclaration: "function resolveFileInputForUpload() {}", objectId: "o1" }, "upload"],
  ];
  for (const [m, p, what] of blocked) {
    const d = await h.send(m, p);
    assert.ok(isRefusal(d), `${m} ${p.type ?? ""} is refused`);
    assert.match(d.message, new RegExp(`site shop\\.test is read-only \\(${what}\\)`));
  }
  for (const [m, p] of [
    ["Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 }],
    ["Input.dispatchMouseEvent", { type: "mouseWheel", x: 1, y: 1, deltaY: 100 }],
    ["Runtime.evaluate", { expression: "document.title", returnByValue: true }],
    ["Page.captureScreenshot", {}],
    ["Page.navigate", { url: "https://shop.test/other" }],
  ]) {
    assert.equal(await h.send(m, p), undefined, `${m} passes`);
  }
  const e = h.entries();
  assert.ok(e.some((x) => x.action === "click" && x.result === "blocked" && x.target === 'button "Pay now"' && x.rule === "read-only"));
  assert.ok(e.some((x) => x.action === "type" && x.result === "blocked" && x.text === "hello"));
});

test("read-only: text typed into a secret field is masked in the log", async () => {
  const h = harness({ rules: rules({ "shop.test": "read-only" }), focused: { role: "textbox", name: "Password", editable: true, secret: true } });
  await h.send("Input.insertText", { text: "hunter2!" });
  const t = h.entries().find((x) => x.action === "type");
  assert.equal(t.text, "•••(8)");
  assert.ok(!h.sink.lines.join("\n").includes("hunter2"));
});

test("rules apply to agents only: while the user controls the Space, and for other clients, everything passes", async () => {
  const h = harness({ rules: rules({ "shop.test": "read-only" }), userInControl: true });
  assert.equal(await h.send("Input.dispatchMouseEvent", { type: "mousePressed", x: 1, y: 1 }), undefined);
  const g = harness({ rules: rules({ "shop.test": "read-only" }) });
  assert.equal(await g.send("Input.dispatchMouseEvent", { type: "mousePressed", x: 1, y: 1 }, { clientKind: "internal" }), undefined);
  assert.equal(await g.send("Input.dispatchMouseEvent", { type: "mousePressed", x: 1, y: 1 }, { spaceId: 2 }), undefined, "another Space's tab: the SDK host gate answers");
});

// ------------------------------------------------------------------ block

test("block: navigate, new tab and any action on the site fail; leaving passes", async () => {
  const h = harness({ rules: rules({ "evil.test": "block" }), url: "https://evil.test/" });
  assert.ok(isRefusal(await h.send("Page.navigate", { url: "https://a.evil.test/x" })));
  assert.ok(isRefusal(await h.send("Target.createTarget", { url: "https://evil.test/" }, { targetId: undefined })));
  assert.ok(isRefusal(await h.send("Runtime.evaluate", { expression: "document.body.innerText" })));
  assert.ok(isRefusal(await h.send("Page.captureScreenshot", {})));
  assert.ok(isRefusal(await h.send("Input.dispatchMouseEvent", { type: "mousePressed", x: 1, y: 1 })));
  assert.match((await h.send("Page.navigate", { url: "https://evil.test/" })).message, /site evil\.test is blocked/);
  assert.equal(await h.send("Page.navigate", { url: "https://fine.test/" }), undefined);
  assert.equal(await h.send("Page.enable", {}), undefined);
  assert.equal(await h.send("Target.createTarget", { url: "https://fine.test/" }, { targetId: undefined }), undefined);
});

// ------------------------------------------------------------------ confirm

test("confirm: a click on an irreversible control waits for the user; approve runs it, deny and timeout fail it", async () => {
  const ok = harness({ rules: rules({ "shop.test": "confirm" }), answer: "approve" });
  assert.equal(await ok.send("Input.dispatchMouseEvent", { type: "mousePressed", x: 5, y: 5 }), undefined);
  assert.equal(ok.asked.length, 1);
  assert.deepEqual({ site: ok.asked[0].req.site, action: ok.asked[0].req.action, target: ok.asked[0].req.target, windowId: ok.asked[0].req.windowId }, { site: "shop.test", action: "click", target: 'button "Pay now"', windowId: 5 });
  assert.equal(await ok.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: 5, y: 5 }), undefined);
  assert.ok(ok.entries().some((e) => e.action === "click" && e.result === "confirmed" && e.reason === 'matches "pay"'));

  const no = harness({ rules: rules({ "shop.test": "confirm" }), answer: "deny" });
  const d = await no.send("Input.dispatchMouseEvent", { type: "mousePressed", x: 5, y: 5 });
  assert.ok(isRefusal(d));
  assert.match(d.message, /needs confirmation and the user denied click button "Pay now"/);

  const late = harness({ rules: rules({ "shop.test": "confirm" }), answer: "timeout" });
  const t = await late.send("Input.dispatchMouseEvent", { type: "mousePressed", x: 5, y: 5 });
  assert.match(t.message, /did not answer .* \(counted as deny\)/);
  assert.ok(late.entries().some((e) => e.result === "timeout"));
});

test("confirm: ordinary clicks pass without a question; Enter in a form field asks (form submit)", async () => {
  const h = harness({ rules: rules({ "shop.test": "confirm" }), point: { role: "link", name: "Next page" }, focused: { role: "textbox", name: "q", editable: true, inForm: true } });
  assert.equal(await h.send("Input.dispatchMouseEvent", { type: "mousePressed", x: 5, y: 5 }), undefined);
  assert.equal(h.asked.length, 0);
  assert.equal(await h.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter" }), undefined);
  assert.equal(h.asked.length, 1);
  assert.equal(h.asked[0].req.reason, "form submit");
});

test("confirm: a slow answer returns 'still waiting'; a late approval lets the agent's retry of the same action pass", async () => {
  const h = harness({ rules: rules({ "shop.test": "confirm" }), answer: "approve", answerDelayMs: 60, holdMs: 10 });
  const first = await h.send("Input.dispatchMouseEvent", { type: "mousePressed", x: 5, y: 5 });
  assert.ok(isRefusal(first));
  assert.match(first.message, /waiting for the user to approve click button "Pay now".*Run the same action again/);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(await h.send("Input.dispatchMouseEvent", { type: "mousePressed", x: 5, y: 5 }), undefined, "retry passes on the grant");
  assert.equal(h.asked.length, 1, "asked once");
});

test("confirm: an approval covers that one action only; the next irreversible click asks again (and a late grant is used once)", async () => {
  const ok = harness({ rules: rules({ "shop.test": "confirm" }), answer: "approve" });
  assert.equal(await ok.send("Input.dispatchMouseEvent", { type: "mousePressed", x: 5, y: 5 }), undefined);
  assert.equal(await ok.send("Input.dispatchMouseEvent", { type: "mousePressed", x: 5, y: 5 }), undefined);
  assert.equal(ok.asked.length, 2, "the same click right after an approval is asked again");

  const late = harness({ rules: rules({ "shop.test": "confirm" }), answer: "approve", answerDelayMs: 60, holdMs: 10 });
  assert.ok(isRefusal(await late.send("Input.dispatchMouseEvent", { type: "mousePressed", x: 5, y: 5 })));
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(await late.send("Input.dispatchMouseEvent", { type: "mousePressed", x: 5, y: 5 }), undefined, "the retry passes");
  await late.send("Input.dispatchMouseEvent", { type: "mousePressed", x: 5, y: 5 });
  assert.equal(late.asked.length, 2, "a third click is asked again");
});

test("confirm: without a confirm window (no extension) an irreversible step is denied", async () => {
  const h = harness({ rules: rules({ "shop.test": "confirm" }) });
  h.guard.dispose();
  const handlers = [];
  const mux = { registerInterceptor: (p, f) => (handlers.push(f), () => {}), onBrowserEvent: () => () => {}, internalSession: async () => ({ send: async () => ({}), onEvent: () => () => {}, detach: async () => {} }) };
  installTrustGuard(mux, { rules: () => rules({ "shop.test": "confirm" }), onRulesChange: () => () => {}, tab: () => ({ url: "https://shop.test/", windowId: 1, spaceId: 1 }), userInControl: () => false, log: new ActionLog(undefined) });
  const ctx = { clientKind: "sdk", spaceId: 1, targetId: "T1", command: { id: 1, method: "Input.dispatchMouseEvent", sessionId: "S1", params: { type: "mousePressed", x: 1, y: 1 } }, forward: async (m) => (m === "Page.createIsolatedWorld" ? { executionContextId: 1 } : { result: { value: { role: "button", name: "Delete" } } }) };
  const d = await handlers[0](ctx);
  assert.ok(isRefusal(d));
});

// ------------------------------------------------------------------ network

test("network: nothing is watched while every rule is allow (default unchanged)", async () => {
  const h = harness();
  await h.send("Page.navigate", { url: "https://shop.test/" });
  await h.send("Runtime.evaluate", { expression: "1" });
  await tick();
  assert.equal(h.sessions.length, 0);
});

test("network: read-only fails form submits by any route and script POSTs; GETs and later requests pass", async () => {
  const h = harness({ rules: rules({ "shop.test": "read-only" }) });
  await h.send("Page.navigate", { url: "https://shop.test/" });
  await tick();
  assert.equal(h.sessions.length, 1);
  const s = h.sessions[0];
  assert.ok(s.sent.some((m) => m.method === "Fetch.enable" && m.params.patterns.some((p) => p.resourceType === "XHR")));
  const paused = async (id, url, method, resourceType, frameId = "T1") => {
    s.emit({ method: "Fetch.requestPaused", params: { requestId: id, request: { url, method }, resourceType, frameId } });
    for (let i = 0; i < 5; i++) await tick();
    return s.sent.filter((m) => m.params?.requestId === id).map((m) => m.method);
  };
  assert.deepEqual(await paused("r1", "https://shop.test/order", "POST", "Document"), ["Fetch.fulfillRequest"]);
  const body = Buffer.from(s.sent.find((m) => m.params?.requestId === "r1").params.body, "base64").toString();
  assert.match(body, /blocked by user rule: site shop\.test is read-only \(form submit\)/);
  assert.deepEqual(await paused("r2", "https://shop.test/search?q=1", "GET", "Document"), ["Fetch.continueRequest"]);
  assert.deepEqual(await paused("r3", "https://shop.test/api/x", "POST", "XHR"), ["Fetch.continueRequest"], "no agent script just ran");
  await h.send("Runtime.evaluate", { expression: "document.querySelector('#buy').click()" });
  assert.deepEqual(await paused("r4", "https://shop.test/api/buy", "POST", "Fetch"), ["Fetch.failRequest"]);
  assert.ok(h.entries().some((e) => e.action === "request" && e.result === "blocked" && e.target === "POST to shop.test/api/buy"));
  assert.match(h.notices.at(-1), /^btwin: blocked by user rule: POST to shop\.test\/api\/buy was stopped: site shop\.test is read-only .*may also be the page's own request/);
  // the page's own autosave later, outside the script window, goes through
  h.advance(2_000);
  assert.deepEqual(await paused("r5", "https://shop.test/autosave?id=7", "POST", "XHR"), ["Fetch.continueRequest"]);
  assert.ok(!h.sink.lines.join("\n").includes("id=7"), "no query strings in the log");
});

test("network: block fails document requests to the site (links, redirects, frames)", async () => {
  const h = harness({ rules: rules({ "evil.test": "block" }) });
  await h.send("Page.navigate", { url: "https://shop.test/" });
  await tick();
  const s = h.sessions[0];
  s.emit({ method: "Fetch.requestPaused", params: { requestId: "r1", request: { url: "https://evil.test/", method: "GET" }, resourceType: "Document", frameId: "F2" } });
  for (let i = 0; i < 5; i++) await tick();
  assert.deepEqual(s.sent.filter((m) => m.params?.requestId === "r1").map((m) => m.method), ["Fetch.fulfillRequest"]);
});

test("network: confirm asks before a form submit, and before a POST sent by page.evaluate", async () => {
  let clock = 1_000_000;
  const h = harness({ rules: rules({ "shop.test": "confirm" }), now: () => clock, answer: (req) => (req.action === "form submit" ? "approve" : "deny") });
  await h.send("Page.navigate", { url: "https://shop.test/" });
  await tick();
  const s = h.sessions[0];
  s.emit({ method: "Fetch.requestPaused", params: { requestId: "r1", request: { url: "https://shop.test/pay", method: "POST" }, resourceType: "Document", frameId: "T1" } });
  for (let i = 0; i < 5; i++) await tick();
  assert.deepEqual(s.sent.filter((m) => m.params?.requestId === "r1").map((m) => m.method), ["Fetch.continueRequest"]);
  await h.send("Runtime.evaluate", { expression: "(async function __btwinPageEvaluate() { return await (() => fetch('/x',{method:'POST'}))(); })()", returnByValue: true, awaitPromise: true, timeout: 14000 });
  clock += 6_000; // past the approval grant of the form submit
  await h.send("Runtime.evaluate", { expression: "(async function __btwinPageEvaluate() { return 1 })()", returnByValue: true, awaitPromise: true, timeout: 14000 });
  s.emit({ method: "Fetch.requestPaused", params: { requestId: "r2", request: { url: "https://shop.test/api/transfer", method: "POST" }, resourceType: "Fetch", frameId: "T1" } });
  for (let i = 0; i < 5; i++) await tick();
  assert.deepEqual(s.sent.filter((m) => m.params?.requestId === "r2").map((m) => m.method), ["Fetch.failRequest"]);
  assert.equal(h.asked[1].req.action, "script request POST");
  assert.equal(h.asked[1].req.target, "shop.test/api/transfer");
});

test("network: rules turned back to allow drop the watch", async () => {
  const h = harness({ rules: rules({ "shop.test": "read-only" }) });
  await h.send("Page.navigate", { url: "https://shop.test/" });
  await tick();
  assert.equal(h.sessions.length, 1);
  h.setRules(defaultRules());
  await h.send("Input.dispatchMouseEvent", { type: "mousePressed", x: 1, y: 1 });
  assert.equal(h.sessions.length, 1, "no new watch");
});

test("allowed sites only (default block): unlisted sites cannot be opened, framed or submitted to; an allowed page still loads from other hosts", async () => {
  const h = harness({ rules: rules({ "shop.test": "allow" }, { default: "block" }) });
  assert.ok(isRefusal(await h.send("Page.navigate", { url: "https://elsewhere.test/" })));
  assert.ok(isRefusal(await h.send("Target.createTarget", { url: "https://elsewhere.test/" }, { targetId: undefined })));
  assert.equal(await h.send("Page.navigate", { url: "https://shop.test/b" }), undefined);
  await tick();
  const s = h.sessions[0];
  const paused = async (id, url, method, resourceType, frameId = "T1") => {
    s.emit({ method: "Fetch.requestPaused", params: { requestId: id, request: { url, method }, resourceType, frameId } });
    for (let i = 0; i < 5; i++) await tick();
    return s.sent.filter((m) => m.params?.requestId === id).map((m) => m.method);
  };
  assert.deepEqual(await paused("d1", "https://elsewhere.test/", "GET", "Document"), ["Fetch.fulfillRequest"], "link or redirect out");
  assert.deepEqual(await paused("d2", "https://ads.elsewhere.test/f", "GET", "Document", "F9"), ["Fetch.fulfillRequest"], "frame");
  assert.deepEqual(await paused("d3", "https://elsewhere.test/collect", "POST", "Document"), ["Fetch.fulfillRequest"], "form submit");
  assert.deepEqual(await paused("x1", "https://cdn.elsewhere.test/api", "GET", "XHR"), ["Fetch.continueRequest"], "the page's own XHR");
  assert.deepEqual(looseningOf(rules({}, { default: "block" }), rules({}, { default: "allow" })), ["default: block → allow"], "turning it off needs Approve");
});

test("strict (default off): with allowed sites only, requests of every kind to other hosts fail; off is a loosening", async () => {
  const h = harness({ rules: rules({ "shop.test": "allow" }, { default: "block", strictSubrequests: true }) });
  await h.send("Page.navigate", { url: "https://shop.test/" });
  await tick();
  const s = h.sessions[0];
  assert.deepEqual(s.sent.find((m) => m.method === "Fetch.enable").params.patterns, [{ urlPattern: "*", requestStage: "Request" }], "every kind is watched");
  const paused = async (id, url, method, resourceType) => {
    s.emit({ method: "Fetch.requestPaused", params: { requestId: id, request: { url, method }, resourceType, frameId: "T1" } });
    for (let i = 0; i < 5; i++) await tick();
    return s.sent.filter((m) => m.params?.requestId === id).map((m) => m.method);
  };
  assert.deepEqual(await paused("i1", "https://cdn.elsewhere.test/a.png", "GET", "Image"), ["Fetch.failRequest"]);
  assert.deepEqual(await paused("x1", "https://collect.elsewhere.test/c", "POST", "XHR"), ["Fetch.failRequest"]);
  assert.deepEqual(await paused("i2", "https://shop.test/a.png", "GET", "Image"), ["Fetch.continueRequest"]);
  assert.equal(defaultRules().strictSubrequests, false);
  assert.deepEqual(looseningOf({ ...defaultRules(), strictSubrequests: true }, defaultRules()), ["strict (block requests of every kind): on → off"]);
});

test("action log: number masking (default on) hides card, resident registration, account and phone numbers; off is a loosening", async () => {
  const log = new ActionLog(undefined);
  const e = log.record({ action: "type", text: "card 4111 1111 1111 1111, rrn 900101-1234567, acct 110-234-567890, tel 010-1234-5678, qty 12", result: "ok" });
  assert.equal(e.text, "card #(16 digits), rrn #(13 digits), acct #(12 digits), tel #(11 digits), qty 12");
  const off = new ActionLog(undefined, Date.now, () => false);
  assert.equal(off.record({ action: "type", text: "010-1234-5678", result: "ok" }).text, "010-1234-5678");
  assert.deepEqual(looseningOf(defaultRules(), { ...defaultRules(), maskNumbers: false }), ["number masking in the action log: on → off"]);
  assert.equal(parseRules('{"v":1}').maskNumbers, true, "files without the field mask");
});

// ------------------------------------------------------------------ action log

test("action log: typing is one entry per field; token-like text and secret fields are masked; clicks name their target", async () => {
  const h = harness({ focused: { role: "textbox", name: "Search", editable: true } });
  await h.send("Input.dispatchMouseEvent", { type: "mousePressed", x: 5, y: 5 });
  for (const ch of "hi there") await h.send("Input.dispatchKeyEvent", { type: "keyDown", key: ch, text: ch });
  await h.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter" });
  const e = h.entries();
  assert.deepEqual(
    e.map((x) => [x.action, x.target, x.text, x.result]),
    [
      ["click", 'button "Pay now"', undefined, "ok"],
      ["type", 'textbox "Search"', "hi there", "ok"],
      ["press", 'textbox "Search"', "Enter", "ok"],
    ],
  );
  assert.equal(maskTokens("key sk_live_abcdefghijklmnop123456 ok"), "key •••(30) ok");
  assert.equal(maskTokens("hello world"), "hello world");
});

test("action log: typing and Enter name their field, select names the option, scrolls and reloads are one entry each", async () => {
  const h = harness({ focused: { role: "textbox", name: "검색어", editable: true } });
  await h.send("Input.insertText", { text: "LMS" });
  await h.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter" });
  for (let i = 0; i < 3; i++) await h.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: 5, y: 5, deltaX: 0, deltaY: 120 });
  await h.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: 5, y: 5, deltaX: 0, deltaY: -120 });
  await h.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 9, y: 9 });
  await h.send("Page.reload", {});
  await h.send("Page.navigateToHistoryEntry", { entryId: 3 });
  const e = h.entries();
  assert.deepEqual(
    e.map((x) => [x.action, x.target, x.text]),
    [
      ["type", 'textbox "검색어"', "LMS"],
      ["press", 'textbox "검색어"', "Enter"],
      ["scroll", undefined, "down"],
      ["scroll", undefined, "up"],
      ["reload", undefined, undefined],
      ["history", undefined, undefined],
    ],
  );
  h.guard.dispose();

  const s = harness({ focused: { role: "combobox", name: "지역", option: "서울" } });
  await s.send("Runtime.callFunctionOn", { functionDeclaration: "function selectOptionsForAction(choices) {}", objectId: "o1", arguments: [{ value: ["11"] }] });
  const sel = s.entries()[0];
  assert.deepEqual([sel.action, sel.target, sel.text], ["select", 'combobox "지역"', "서울"]);
  const call = s.forwarded.find((f) => f.method === "Runtime.callFunctionOn" && String(f.params.functionDeclaration).startsWith("function (choices)"));
  assert.deepEqual(call.params.arguments, [{ value: ["11"] }], "the probe gets the agent's choices to name the option");
  s.guard.dispose();

  const p = harness({ focused: { role: "textbox", name: "비밀번호", editable: true, secret: true } });
  await p.send("Input.insertText", { text: "hunter2!" });
  p.guard.dispose();
  const pw = p.entries()[0];
  assert.deepEqual([pw.action, pw.target, pw.text], ["type", 'textbox "비밀번호"', "•••(8)"]);
});

// ------------------------------------------------------------------ rule changes are the user's

test("rule changes: tightening applies at once; loosening waits for Approve in the Chrome window; deny or no window keeps the rules", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wwt-trust-"));
  let answer = "approve";
  let window = true;
  const asked = [];
  const svc = new TrustService({ rulesFile: join(dir, "rules.json"), confirmer: () => (window ? { ask: async (r) => (asked.push(r), answer) } : undefined) });
  let r = await svc.change(svc.withSite("bank.test", "read-only"), "test");
  assert.equal(r.applied, true);
  assert.equal(asked.length, 0);
  answer = "deny";
  r = await svc.change(svc.withSite("bank.test", "allow"), "btwin rules");
  assert.equal(r.applied, false);
  assert.equal(asked[0].action, "rule change");
  assert.match(asked[0].target, /bank\.test: read-only → allow/);
  assert.equal(svc.rules().sites["bank.test"], "read-only");
  window = false;
  r = await svc.change(svc.withoutSite("bank.test"), "btwin rules");
  assert.match(r.error, /needs your approval in the BrowserTwin Chrome window/);
  window = true;
  answer = "approve";
  r = await svc.change(svc.withDefault("allow"), "x");
  assert.equal(r.applied, true, "same default: nothing loosened");
  r = await svc.change(svc.withoutSite("bank.test"), "btwin rules");
  assert.equal(r.applied, true);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "rules.json"), "utf8")).sites, {});
  assert.ok(svc.recent().some((e) => e.action === "rules" && e.result === "denied"));
});

test("btwin rules: list, set, words, log; bad input is a usage error", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wwt-trust-"));
  const svc = new TrustService({ rulesFile: join(dir, "rules.json"), confirmer: () => ({ ask: async () => "approve" }) });
  const { rules: cmd } = trustCommands(svc);
  const run = async (...argv) => {
    let out = "";
    let err = "";
    const code = await cmd({ argv }, { stdout: (t) => (out += t), stderr: (t) => (err += t) });
    return { code, out, err };
  };
  assert.match((await run()).out, /default: allow\nsites: \(none\)/);
  assert.equal((await run("set", "https://Shop.test/x", "confirm")).code, 0);
  assert.match((await run("list")).out, /https:\/\/shop\.test {2}confirm/);
  assert.equal((await run("set", "shop.test", "maybe")).code, 2);
  assert.equal((await run("words", "add", "확인,proceed")).code, 0);
  assert.match((await run("words")).out, /확인, proceed/);
  assert.equal((await run("remove", "nothing.test")).code, 1);
  assert.match((await run("log", "5")).out, /rules/);
  assert.match((await run("help")).out, /btwin rules set <site>/);
});

// ------------------------------------------------------------------ extension bridge

test("extension bridge: confirm opens the window and resolves with the extension's answer; a timeout closes it", async () => {
  const calls = [];
  const bridge = new CdpExtensionBridge({ browserCall: async () => ({ targetInfos: [] }), internalSession: async () => ({}), onBrowserEvent: () => () => {} }, {});
  bridge.call = async (expr) => (calls.push(expr), true);
  const p = bridge.confirm({ id: "c1", site: "shop.test", action: "click", target: "button", reason: "x", windowId: 3 }, 1000);
  await tick();
  assert.match(calls[0], /^wwt\.confirmAction\(\{"id":"c1"/);
  bridge.dispatch({ ev: "confirm", id: "c1", answer: "approve" });
  assert.equal(await p, "approve");
  const t = await bridge.confirm({ id: "c2", site: "s", action: "a", target: "t", reason: "r" }, 20);
  assert.equal(t, "timeout");
  assert.match(calls.at(-1), /^wwt\.closeConfirm\("c2"\)/);
});
