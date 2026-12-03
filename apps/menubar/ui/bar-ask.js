// Approval options on the bar. Pure, shared
// by the bar screen (bar.js) and its unit test (test/lib/bar-ask.test.mjs). The engine sends the fields in the bar's
// space (bar.poll); each one is an option (apps/menubar/src/bar/chat.rs: confirm, popups, waiting), off by default.
//  - confirm (ghost approval): the engine stopped right before a risky step and asks. Shown while it is open (not
//    answered here, not past expiresAt); "approve" counts only from readyAt (the engine refuses earlier answers too).
//  - popups: closed pop-ups become one action line among the others (it vanishes like them).
//  - waiting: another window of the same space waits for the person: one pinned line and "go there".
"use strict";
(function (root) {
  const ASK_KEYS = { click: "bar.askClick", submit: "bar.askSubmit", select: "bar.askSelect", other: "bar.askOther" };

  /**
   * @param {object|undefined} c  space.confirm
   * @param {number} now
   * @param {Map<string, string>} answered  id → "approve" | "cancel" (what the person pressed here)
   * @returns {null | {id: string, ready: boolean, left: number, total: number, readyIn: number}}
   */
  function askState(c, now, answered) {
    if (!c || typeof c.id !== "string" || !c.target || answered.has(c.id)) return null;
    const asked = Number(c.askedAt) || now;
    const end = Number(c.expiresAt) || asked + 60_000;
    if (now >= end) return null;
    const readyAt = Number(c.readyAt) || asked + 300;
    return { id: c.id, ready: now >= readyAt, left: end - now, total: Math.max(1, end - asked), readyIn: Math.max(0, readyAt - now) };
  }

  /** The question: "Press the 'Pay now' button?" (by the action). */
  function askQuestion(c, t) {
    return t(ASK_KEYS[c.action] || ASK_KEYS.other, { name: String((c.target && c.target.name) || "") });
  }

  /** The second line: where, then the values the engine already hid (a card: only its last 4). */
  function askValues(c, t) {
    const parts = [];
    if (c.site) parts.push(String(c.site));
    for (const v of Array.isArray(c.values) ? c.values : []) {
      if (!v || !v.text) continue;
      parts.push(v.kind === "card" ? t("bar.askCard", { n: String(v.text).slice(-4) }) : String(v.text));
    }
    return parts.join(" · ");
  }

  /** What stays in the list after an answer or the end (a line like the others; it vanishes like them). */
  function askAfter(c, how, t) {
    const name = String((c.target && c.target.name) || "");
    return t(how === "approve" ? "bar.askDone" : how === "cancel" ? "bar.askCancelled" : "bar.askExpired", { name });
  }

  /** space.popups → one activity entry (key act.popups), or null. At most three names, short. */
  function popupsEntry(p) {
    if (!p || !(Number(p.closed) > 0)) return null;
    const names = (Array.isArray(p.names) ? p.names : []).slice(0, 3).map((n) => String(n).slice(0, 24)).join(", ");
    return { t: Number(p.at) || 0, key: "act.popups", vars: { n: Number(p.closed), names, site: p.site || "" } };
  }

  /** space.waiting → what to show, or null (only with more than one window of the space). */
  function waitingOf(s) {
    const w = s && s.waiting;
    if (!w || w.windowId === undefined || w.windowId === null) return null;
    if ((Number(s.windowCount) || 1) < 2) return null;
    // the bar of the waiting window itself has nothing to send the person to
    if (s.window && s.window.windowId === w.windowId) return null;
    return { windowId: w.windowId, what: String(w.what || "").slice(0, 40), reason: w.reason || "handOff" };
  }

  const api = { askState, askQuestion, askValues, askAfter, popupsEntry, waitingOf };
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.WWT_BAR_ASK = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
