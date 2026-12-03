// Which way the bar's card opens. Pure, shared by the bar screen (bar.js) and its unit test
// (test/lib/bar-open.test.mjs). The app tells the screen how much room its Chrome window leaves above and below the bar
// row (`room`, px); the screen asks `openWay` where its card (the message area, a notice line, a hand-off note) goes and
// how much of the message list to cut so that it fits.
"use strict";
(function (root) {
  /**
   * @param {{above: number, below: number} | null} room  room above and below the bar row (px), or null when not known
   * @param {number} need  height the window holds besides the row (px): the open card, the notice
   * @param {boolean} wasDown  the card opens downwards now (kept while it still fits, so it does not flip sides when the
   *   person switches tabs)
   * @returns {{down: boolean, cut: number}}  downwards or not, and how many px the list gives up (0: it all fits)
   */
  function openWay(room, need, wasDown) {
    // nothing besides the row (closed, folded): it keeps its side, so a closing card never flips over for a frame
    if (!(need > 0)) return { down: !!wasDown, cut: 0 };
    if (!room) return { down: false, cut: 0 };
    const above = Math.max(0, room.above || 0);
    const below = Math.max(0, room.below || 0);
    if (wasDown && below >= need) return { down: true, cut: 0 };
    // upwards by default; downwards only when the room above is too small and the room below is larger
    if (above >= need) return { down: false, cut: 0 };
    if (below > above) return { down: true, cut: Math.max(0, Math.ceil(need - below)) };
    return { down: false, cut: Math.ceil(need - above) };
  }
  const api = { openWay };
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.WWT_BAR_OPEN = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
