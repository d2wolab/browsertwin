// The bar's message card as one list. Pure, shared by the bar screen (bar.js) and its unit
// test (test/lib/bar-timeline.test.mjs):
//  - `merge`: the conversation, the activity lines and the hand-off requests in one list, oldest first (newest at the
//    bottom); "talk only" keeps the conversation and the requests.
//  - `group`: a run of more than three actions in a row is folded into one summary line ("6 actions (click 4, scroll 2)").
//  - `cardHeight`: how tall the open card is (about 45 % of the Chrome window, 220 px at least, 70 % of it at most).
"use strict";
(function (root) {
  /** Actions in a row shown as they are; one more and they are folded. */
  const FOLD_OVER = 3;
  /** Kinds a summary counts (the rest is "other"); each has its word in the language tables (bar.kind<Kind>). */
  const KINDS = ["click", "type", "press", "select", "upload", "submit", "open", "scroll", "note", "other"];

  /** The kind of one activity line (`{key, vars}` from the engine, or a progress line `{text}` → "note"). */
  function kindOf(line) {
    if (!line || !line.key) return "note";
    let k = String(line.key).replace(/^act\./, "").replace(/Bare$/, "");
    if (k === "secret") k = "type";
    if (k === "other") k = String((line.vars && line.vars.action) || "other").toLowerCase();
    if (k === "navigate") k = "open";
    if (k === "fill") k = "type";
    if (k === "wheel") k = "scroll";
    return KINDS.includes(k) ? k : "other";
  }

  /**
   * @param {{messages?: Array<{id:number, at:number, from?:string, body:string}>,
   *          activity?: Array<{t:number, key:string, vars?:object}>,
   *          notes?: Array<{t:number, text:string}>,
   *          requests?: Array<{at:number, message:string, now?:boolean}>}} src
   * @param {"all"|"talk"} mode
   * @returns {Array<object>} entries oldest first: {type:"msg"|"act"|"req", k, t, ...}
   */
  function merge(src, mode) {
    const out = [];
    let seq = 0;
    const push = (e) => out.push({ ...e, seq: seq++ });
    for (const m of src.messages || []) push({ type: "msg", k: "m" + m.id, t: Number(m.at) || 0, msg: m });
    for (const r of src.requests || []) push({ type: "req", k: "r" + r.at, t: Number(r.at) || 0, req: r });
    if (mode !== "talk") {
      (src.activity || []).forEach((l, i) => push({ type: "act", k: `l${l.t}-${i}`, t: Number(l.t) || 0, line: l, kind: kindOf(l) }));
      for (const n of src.notes || []) push({ type: "act", k: `s${n.t}`, t: Number(n.t) || 0, line: n, kind: "note" });
    }
    // by time; same time: in the order given (messages, requests, then actions)
    return out.sort((a, b) => a.t - b.t || a.seq - b.seq);
  }

  /**
   * Folds each run of more than FOLD_OVER actions into one entry {type:"acts", k, items, counts: [[kind, n], …]}
   * (most first). `open`: keys of runs the person unfolded (they stay as their lines, with the run's summary kept as
   * a "fold back" line: {type:"acts", open:true}).
   */
  function group(entries, open) {
    const out = [];
    let run = [];
    const flush = () => {
      if (run.length > FOLD_OVER) {
        const n = {};
        for (const e of run) n[e.kind] = (n[e.kind] || 0) + 1;
        const counts = Object.entries(n).sort((a, b) => b[1] - a[1] || KINDS.indexOf(a[0]) - KINDS.indexOf(b[0]));
        const k = "g" + run[0].k;
        const unfolded = !!open && open.has(k);
        out.push({ type: "acts", k, t: run[0].t, items: run, counts, open: unfolded });
        if (unfolded) out.push(...run);
      } else out.push(...run);
      run = [];
    };
    for (const e of entries) {
      // the closed pop-ups line is never folded away (it carries "turn off on this site")
      if (e.type === "act" && !(e.line && e.line.key === "act.popups")) run.push(e);
      else { flush(); out.push(e); }
    }
    flush();
    return out;
  }

  /** Smallest card height (px) and the share of the Chrome window it starts at and may grow to. */
  const MIN_H = 220;
  const START = 0.45;
  const MAX = 0.7;

  /**
   * The open card's height (px, everything above or below the bar row: the top line, the list, the input).
   * @param {number} win  height of the Chrome window's page area (px)
   * @param {number|null} saved  the height the person dragged it to last (null: none yet)
   * @returns {{h: number, lo: number, hi: number}}  the height and the range dragging keeps it in
   */
  function cardHeight(win, saved) {
    const w = Math.max(0, Number(win) || 0);
    const hi = Math.max(1, Math.floor(w * MAX));
    const lo = Math.min(MIN_H, hi);
    const want = saved > 0 ? saved : Math.round(w * START);
    return { h: Math.max(lo, Math.min(hi, want)), lo, hi };
  }

  const api = { merge, group, kindOf, cardHeight, KINDS, FOLD_OVER, MIN_H };
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.WWT_BAR_TIMELINE = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
