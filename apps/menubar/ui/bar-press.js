// "A press is going on" for the bar screen (bar.js): the hover waits until the press is over, so a press whose target
// the hover would rebuild is not lost. Pure, shared by bar.js and its unit test (test/lib/bar-press.test.mjs).
// A press whose pointerup never reached the page stayed "on" for good,
// the hover was put off until the next release and then came late (the bar grew under the next press). So the press
// also ends when a pointer event shows no button held, when the window loses focus or is hidden, when the capture is
// lost, or after maxMs at the latest.
"use strict";
(function (root) {
  /**
   * @param {{maxMs?: number, now?: () => number}} [opts]  maxMs: the longest a press counts without a release (ms)
   */
  function createPress(opts) {
    const maxMs = opts && opts.maxMs > 0 ? opts.maxMs : 5000;
    const now = (opts && opts.now) || Date.now;
    let since = 0; // when the press began; 0: no press
    return {
      /** pointerdown; `buttons` 0 (no button held: not a real press) does not start one */
      down(buttons) { since = buttons === 0 ? 0 : Math.max(1, now()); },
      /** pointerup, pointercancel, lostpointercapture, blur, hidden */
      up() { since = 0; },
      /** any other pointer event (move, over): no button held means the release was missed */
      seen(buttons) { if (since && buttons === 0) since = 0; },
      active() {
        if (since && now() - since > maxMs) since = 0;
        return since !== 0;
      },
    };
  }
  const api = { createPress };
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.WWT_BAR_PRESS = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
