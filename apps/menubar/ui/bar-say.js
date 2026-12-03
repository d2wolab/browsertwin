// Sending what the person types in the floating bar. Pure, shared by the bar screen
// (bar.js) and its unit test (test/lib/bar-say.test.mjs).
//  - One send at a time: while one is on its way the field is locked and Enter does nothing (no double send).
//  - Sent: the field empties and a short "sent" note shows for SENT_MS.
//  - Failed: the words stay in the field, a short note says it did not go, and the person can send again.
"use strict";
(function (root) {
  const SENT_MS = 2500;

  /**
   * @param {{send: (body: string) => Promise<unknown>, onChange?: (s: object) => void,
   *   setTimer?: (f: () => void, ms: number) => unknown}} io
   */
  function createSender(io) {
    const setTimer = io.setTimer || ((f, ms) => setTimeout(f, ms));
    // phase: idle | sending | sent | failed; body: the words being sent / that failed; clear: empty the field now
    let st = { phase: "idle", body: "", clear: false };
    let gen = 0;
    const set = (next) => {
      st = next;
      if (io.onChange) io.onChange(st);
    };
    function go(body) {
      const mine = ++gen;
      set({ phase: "sending", body, clear: false });
      let sent;
      try {
        sent = Promise.resolve(io.send(body));
      } catch (e) {
        sent = Promise.reject(e);
      }
      sent.then(
          () => {
            if (mine !== gen) return;
            set({ phase: "sent", body: "", clear: true });
            setTimer(() => { if (mine === gen && st.phase === "sent") set({ phase: "idle", body: "", clear: false }); }, SENT_MS);
          },
          () => {
            if (mine !== gen) return;
            set({ phase: "failed", body, clear: false });
          },
        );
      return true;
    }
    return {
      /** Sends `text` (trimmed); false when empty or a send is still on its way. */
      submit(text) {
        const body = String(text == null ? "" : text).trim();
        if (!body || st.phase === "sending") return false;
        return go(body);
      },
      /** Sends the failed words again. */
      retry() {
        if (st.phase !== "failed") return false;
        return go(st.body);
      },
      /** The person changed the words: a failure (or "sent") note goes away. */
      edited() {
        if (st.phase === "failed" || st.phase === "sent") { gen++; set({ phase: "idle", body: "", clear: false }); }
      },
      state: () => st,
    };
  }

  const api = { createSender, SENT_MS };
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.WWT_BAR_SAY = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
