// augment explainBlocked / explainNoRole: the daemon's early failure and role locators that match nothing.
import assert from "node:assert/strict";
import { test } from "node:test";

import { BLOCKED_MARK, explainBlocked, explainNoRole } from "../dist/augment/index.js";

test("explainBlocked: the daemon's CDP error becomes the action's own failure text", () => {
  const e = new Error(`Runtime.evaluate failed: ${BLOCKED_MARK} 612 a modal is open: "안내" <div id="pop">; close it first: page.click("#ok"), then retry (code -32000)`);
  e.error_code = "BTWIN_CDP_SEND_FAILED";
  explainBlocked(e, "click", "#kw", Date.now() - 700);
  assert.match(e.message, /^page\.click failed after \d+ms: Selector #kw cannot receive input; a modal is open: "안내" <div id="pop">; close it first: page\.click\("#ok"\), then retry$/);
  assert.equal(e.error_code, undefined, "not a transport failure");
  assert.match(e.blocked, /^a modal is open/);
  assert.match(e.stack, /^Error: page\.click failed after/);
  const l = new Error(`x ${BLOCKED_MARK} 600 element is a hidden check box`);
  explainBlocked(l, "click", 'loc=role:checkbox[name="용역"]', Date.now());
  assert.match(l.message, /Locator loc=role:checkbox\[name="용역"\] cannot receive input; element is a hidden check box$/);
  const other = new Error("page.click timed out after 3000ms: something");
  explainBlocked(other, "click", "#a", 0);
  assert.equal(other.message, "page.click timed out after 3000ms: something");
});

test("explainNoRole: names visible elements that show the name without the role", async () => {
  const calls = [];
  const page = {
    async cdp(method, params) {
      calls.push(method);
      if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "F" } } };
      if (method === "Page.createIsolatedWorld") return { executionContextId: 9 };
      if (method === "Runtime.evaluate") {
        assert.equal(params.contextId, 9, "isolated world");
        return { result: { value: [{ tag: '<div id="btnSearch">', role: "", sel: "#btnSearch", text: "검색" }] } };
      }
      return {};
    },
  };
  const e = new Error('page.click failed: Locator loc=role:button[name="검색"] matched 0 elements. The page has been idle for 534ms.');
  await explainNoRole(e, page);
  assert.equal(
    e.message,
    'page.click failed: Locator loc=role:button[name="검색"] matched 0 elements; no element has role "button" with that name, but 1 visible element shows "검색": <div id="btnSearch"> (no role); use page.click("#btnSearch") or page.click("text=검색"). The page has been idle for 534ms.',
  );
  const css = new Error("page.click failed: Selector #x matched 0 elements");
  await explainNoRole(css, page);
  assert.equal(css.message, "page.click failed: Selector #x matched 0 elements");
  const none = new Error('Locator loc=role:button[name="없음"] matched 0 elements.');
  await explainNoRole(none, { cdp: async (m) => (m === "Runtime.evaluate" ? { result: { value: [] } } : m === "Page.getFrameTree" ? { frameTree: { frame: { id: "F" } } } : { executionContextId: 1 }) });
  assert.equal(none.message, 'Locator loc=role:button[name="없음"] matched 0 elements.');
});
