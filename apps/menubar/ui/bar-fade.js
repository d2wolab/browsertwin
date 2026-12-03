// The vanishing chat: which of the
// bar's list entries still show right above the bar while nobody looks at them, and when the next one goes. Pure,
// shared by the bar screen (bar.js) and its unit test (test/lib/bar-fade.test.mjs).
//  - An entry shows from when this screen first saw it, for its life (talk longer than actions), then fades out
//    (OUT_MS, by its own opacity only: no gradient anywhere) and is gone. Entries there when the screen started are
//    old: they do not pop up.
//  - At most MAX lines at a time (the height the person set may hold fewer: the screen cuts the oldest).
//  - Requests (what the person must do) are not lines: they stay in their own card until handled.
"use strict";
(function (root) {
  /** ms a line shows, per choice; `off`: lines never go. */
  const LIFE = {
    short: { talk: 6000, act: 3000 },
    normal: { talk: 12000, act: 5000 },
    long: { talk: 30000, act: 12000 },
  };
  const OUT_MS = 1200;
  const MAX = 4;

  /** When this screen first saw an entry (a folded run: its newest action). */
  function seenOf(e, seen) {
    if (e.type === "acts") return Math.max(0, ...e.items.map((i) => seen.get(i.k) || 0));
    return seen.get(e.k) || 0;
  }

  /** Records the entries' first sight (`start`: the first call, they are all old). */
  function note(entries, seen, now, start) {
    for (const e of entries) {
      const parts = e.type === "acts" ? e.items : [e];
      for (const p of parts) if (!seen.has(p.k)) seen.set(p.k, start ? 0 : now);
    }
  }

  /**
   * @param {Array<object>} entries  the list (TL.group(TL.merge(…))), oldest first
   * @param {Map<string, number>} seen  first sight per key (bar.js keeps it; `note` fills it)
   * @param {number} now
   * @param {"off"|"short"|"normal"|"long"} fade
   * @returns {{lines: Array<{e: object, ending: boolean}>, next: number|null}}  the lines to show (oldest first) and in
   *   how many ms the next one starts to fade out or goes (null: nothing will change)
   */
  function pick(entries, seen, now, fade) {
    const lines = entries.filter((e) => e.type !== "req" && !(e.type === "acts" && e.open));
    if (fade === "off") return { lines: lines.slice(-MAX).map((e) => ({ e, ending: false })), next: null };
    const life = LIFE[fade] || LIFE.normal;
    const out = [];
    let next = null;
    const soon = (ms) => { if (ms > 0 && (next === null || ms < next)) next = ms; };
    for (const e of lines) {
      const at = seenOf(e, seen);
      if (!at) continue;
      const ms = e.type === "msg" ? life.talk : life.act;
      const left = at + ms - now;
      if (left <= 0) continue;
      const ending = left <= OUT_MS;
      out.push({ e, ending });
      soon(ending ? left : left - OUT_MS);
    }
    return { lines: out.slice(-MAX), next };
  }

  const api = { pick, note, LIFE, OUT_MS, MAX };
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.WWT_BAR_FADE = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
