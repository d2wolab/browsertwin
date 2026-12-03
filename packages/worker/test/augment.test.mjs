import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";

import { augmentPagePrototype, installPageAugment, CLOSED_MESSAGE, isTargetGoneError, PAGE_COMPAT_METHOD_NAMES, toClosedError } from "../dist/augment/index.js";

/** Fake DOM for the probe functions: evaluate(fn, arg) runs fn against it. */
function makePage({ elements = {}, history, throwOn } = {}) {
  const cdpLog = [];
  const state = { index: history?.currentIndex ?? 0, entries: history?.entries ?? [], url: history ? history.entries[history.currentIndex].url : "about:blank" };
  class FakePage {
    constructor() {
      this.label = "p1";
    }
    async evaluate(fn, arg) {
      if (throwOn === "evaluate") throw Object.assign(new Error("Target closed"), { error_code: "BTWIN_OPERATION_FAILED" });
      const el = (selector) => elements[selector] ?? null;
      const doc = {
        doctype: { name: "html", publicId: "", systemId: "" },
        documentElement: { outerHTML: "<html><body>hi</body></html>" },
        querySelector: (s) => el(s),
        defaultView: { getComputedStyle: (e) => ({ visibility: e.hidden ? "hidden" : "visible" }) },
      };
      const sandbox = { document: doc, XPathResult: {} };
      for (const e of Object.values(elements)) {
        e.ownerDocument = doc;
        e.getBoundingClientRect ??= () => ({ width: e.hidden ? 0 : 10, height: e.hidden ? 0 : 10 });
        e.hasAttribute ??= (n) => e.attrs?.[n] !== undefined;
        e.getAttribute ??= (n) => e.attrs?.[n] ?? null;
        e.closest ??= () => null;
      }
      return vm.runInNewContext(`(${fn.toString()})`, sandbox)(arg);
    }
    async cdp(method, params) {
      cdpLog.push({ method, params });
      if (method === "Page.getNavigationHistory") return { currentIndex: state.index, entries: state.entries };
      if (method === "Page.navigateToHistoryEntry") {
        const at = state.entries.findIndex((e) => e.id === params.entryId);
        state.index = at;
        state.url = state.entries[at].url;
      }
      return {};
    }
    async url() {
      return state.url;
    }
    async waitForLoadState(s, o) {
      cdpLog.push({ method: "waitForLoadState", params: { s, o } });
    }
    async goto() {}
    async close() {}
  }
  augmentPagePrototype(FakePage.prototype);
  return { page: new FakePage(), cdpLog };
}

test("augment: adds the guard methods and the structured readers", () => {
  const { page } = makePage();
  for (const name of ["goBack", "goForward", "content", "innerText", "textContent", "getAttribute", "inputValue", "isVisible", "isEnabled", "isChecked", "readTables", "readPairs"]) {
    assert.equal(typeof page[name], "function", name);
  }
  assert.equal(PAGE_COMPAT_METHOD_NAMES.length, 12);
});

test("augment: goBack / goForward use navigation history and edge returns null", async () => {
  const entries = [
    { id: 1, url: "https://a/" },
    { id: 2, url: "https://b/" },
    { id: 3, url: "https://c/" },
  ];
  const { page, cdpLog } = makePage({ history: { currentIndex: 1, entries } });
  assert.equal(await page.goBack(), null);
  assert.deepEqual(cdpLog.find((c) => c.method === "Page.navigateToHistoryEntry").params, { entryId: 1 });
  assert.equal(await page.url(), "https://a/");
  assert.equal(await page.goBack(), null);
  assert.equal(cdpLog.filter((c) => c.method === "Page.navigateToHistoryEntry").length, 1, "nothing before the first entry");
  assert.equal(await page.goForward({ waitUntil: "domcontentloaded" }), null);
  assert.equal(await page.url(), "https://b/");
  assert.equal(cdpLog.at(-1).params.s, "domcontentloaded");
});

test("augment: content includes the doctype", async () => {
  const { page } = makePage();
  assert.equal(await page.content(), "<!DOCTYPE html><html><body>hi</body></html>");
});

test("augment: element readers", async () => {
  const elements = {
    "#t": { innerText: "Hello", textContent: " Hello ", tagName: "DIV", attrs: { "data-x": "1" } },
    "#i": { tagName: "INPUT", type: "text", value: "typed", attrs: {} },
    "#c": { tagName: "INPUT", type: "checkbox", checked: true, attrs: {} },
    "#d": { tagName: "BUTTON", attrs: { disabled: "" } },
    "#h": { tagName: "DIV", hidden: true, attrs: {} },
  };
  const { page } = makePage({ elements });
  assert.equal(await page.innerText("#t"), "Hello");
  assert.equal(await page.textContent("#t"), " Hello ");
  assert.equal(await page.getAttribute("#t", "data-x"), "1");
  assert.equal(await page.getAttribute("#t", "missing"), null);
  assert.equal(await page.inputValue("#i"), "typed");
  await assert.rejects(page.inputValue("#t"), /not an <input>/);
  assert.equal(await page.isChecked("#c"), true);
  await assert.rejects(page.isChecked("#t"), /Not a checkbox/);
  assert.equal(await page.isEnabled("#d"), false);
  assert.equal(await page.isEnabled("#i"), true);
  assert.equal(await page.isVisible("#t"), true);
  assert.equal(await page.isVisible("#h"), false);
  assert.equal(await page.isVisible("#nope"), false, "isVisible does not wait and does not throw");
  const err = await page.innerText("#nope", { timeout: 80 }).catch((e) => e);
  assert.equal(err.name, "TimeoutError");
  assert.equal(err.error_code, "BTWIN_SELECTOR_TIMEOUT");
  await assert.rejects(page.innerText("@12"), /SDK-only form/);
});

test("augment: target-gone errors become the Playwright closed text and keep error_code", async () => {
  const { page } = makePage({ throwOn: "evaluate" });
  const err = await page.content().catch((e) => e);
  assert.match(err.message, new RegExp(CLOSED_MESSAGE));
  assert.equal(err.error_code, "BTWIN_OPERATION_FAILED");
  assert.equal(err.cause.message, "Target closed");
  assert.ok(isTargetGoneError({ error_code: "BTWIN_TASK_SPACE_NOT_FOUND", message: "x" }));
  assert.ok(!isTargetGoneError(new Error("Timeout 5ms exceeded")));
});

test("augment: after close() the handle reports closed", async () => {
  const { page } = makePage();
  await page.close();
  const err = await page.url().catch((e) => e);
  assert.match(err.message, /has been closed/);
  assert.match(err.message, /\(page p1 was closed\)$/,"keeps the SDK words for a closed label");
});

test("augment: installPageAugment patches the prototype from the first TaskSpace", async () => {
  class P {
    async url() {
      return "u";
    }
  }
  const target = {
    async taskSpace() {
      return { page: () => new P() };
    },
  };
  installPageAugment(target);
  installPageAugment(target); // idempotent
  assert.equal(typeof P.prototype.goBack, "undefined");
  await target.taskSpace("x");
  assert.equal(typeof P.prototype.goBack, "function");
  assert.equal(typeof P.prototype.isVisible, "function");
});

test("augment: guard.js call shapes (shaped(): selector + {timeout}, goBack {waitUntil, timeout})", async () => {
  const entries = [{ id: 1, url: "https://a/" }, { id: 2, url: "https://b/" }];
  const elements = { "#t": { innerText: "x", textContent: "x", tagName: "DIV", attrs: { a: "1" } }, "#i": { tagName: "INPUT", type: "text", value: "v", attrs: {} } };
  const { page } = makePage({ history: { currentIndex: 1, entries }, elements });
  assert.equal(await page.innerText("#t", { timeout: 500 }), "x");
  assert.equal(await page.textContent("#t", { timeout: 500 }), "x");
  assert.equal(await page.getAttribute("#t", "a", { timeout: 500 }), "1");
  assert.equal(await page.inputValue("#i", { timeout: 500 }), "v");
  assert.equal(await page.isVisible("#t", { timeout: 500 }), true);
  assert.equal(await page.isEnabled("#i", { timeout: 500 }), true);
  assert.equal(await page.goBack({ waitUntil: "load", timeout: 5000 }), null);
  assert.equal(await page.content(), "<!DOCTYPE html><html><body>hi</body></html>");
});

test("augment: whole-browser loss says 'Browser has been closed' (embedding apps classify it as browser_gone)", async () => {
  const { page } = makePage({ throwOn: "evaluate" });
  page.evaluate = async () => {
    throw Object.assign(new Error("No active browser"), { error_code: "BTWIN_BROWSER_UNAVAILABLE" });
  };
  const err = await page.content().catch((e) => e);
  assert.match(err.message, /^page.content: Browser has been closed$/);
  assert.equal(err.error_code, "BTWIN_BROWSER_UNAVAILABLE");
  const tab = makePage({ throwOn: "evaluate" });
  assert.match((await tab.page.content().catch((e) => e)).message, /Target page, context or browser has been closed/);
});

test("augment: the closed text keeps the SDK's own words (SDK-style 'page p2 was closed')", async () => {
  const err = toClosedError("snapshot", Object.assign(new Error("page p2 was closed\nmore"), { error_code: "BTWIN_OPERATION_FAILED" }));
  assert.equal(err.message, "page.snapshot: Target page, context or browser has been closed (page p2 was closed)");
  assert.match(err.message.toLowerCase(), /target page, context or browser has been closed/, "embedding apps classify this as tab_closed");
  assert.equal(toClosedError("url").message, "page.url: Target page, context or browser has been closed");
});

test("augment: task.ownership follows handOff / waitForControl / finish", async () => {
  const { augmentFromTask } = await import("../dist/augment/index.js");
  class FakeTaskSpace {
    constructor() { this.ownership = "agent"; this.calls = []; }
    page() { return {}; }
    async handOff() { this.calls.push("handOff"); }
    async waitForControl() { this.calls.push("wait"); }
    async finish() { return { kept: [] }; }
  }
  const task = new FakeTaskSpace();
  augmentFromTask(task);
  augmentFromTask(new FakeTaskSpace()); // idempotent
  const handed = await task.handOff();
  assert.equal(handed.ownership, "agentDelegatedToUser", "handOff resolves to the new state");
  assert.match(handed.next, /waitForControl/);
  assert.equal(task.ownership, "agentDelegatedToUser");
  await task.waitForControl({ timeout: 10 });
  assert.equal(task.ownership, "agent");
  assert.deepEqual(task.calls, ["handOff", "wait"], "each original ran once");
  assert.deepEqual(await task.finish({ keep: [] }), { kept: [] });
  assert.equal(task.ownership, "user");
  // A rejected call leaves ownership as it was.
  class Failing { constructor() { this.ownership = "agent"; } page() { return {}; } async handOff() { throw new Error("denied"); } }
  const f = new Failing();
  augmentFromTask(f);
  await assert.rejects(() => f.handOff(), /denied/);
  assert.equal(f.ownership, "agent");
});

test("augment: goto adds a notice when the loaded page has no title and no visible text (isolated-world probe)", async () => {
  const { augmentPagePrototype, EMPTY_PAGE_NOTICE } = await import("../dist/augment/index.js");
  const calls = [];
  let content = { title: "", text: 0, url: "https:" };
  class P {
    async goto() { return { popups: [] }; }
    async cdp(method, params) {
      calls.push([method, params?.contextId ?? params?.worldName]);
      if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "F" } } };
      if (method === "Page.createIsolatedWorld") return { executionContextId: 9 };
      if (method === "Runtime.evaluate") return { result: { value: content } };
      return {};
    }
  }
  augmentPagePrototype(P.prototype);
  const page = new P();
  const r = await page.goto("https://example.test/");
  assert.equal(r.notice, EMPTY_PAGE_NOTICE);
  assert.deepEqual(r.popups, []);
  assert.ok(calls.some(([m, c]) => m === "Runtime.evaluate" && c === 9), "evaluated in the isolated world, not the main world");
  content = { title: "Shop", text: 0, url: "https:" };
  assert.equal((await page.goto("https://example.test/")).notice, undefined);
  content = { title: "", text: 0, url: "about:" };
  assert.equal((await page.goto("about:blank")).notice, undefined, "only http/https pages");
});
