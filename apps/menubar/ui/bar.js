// Floating bar screen. The app (src/bar/manager.rs) sends `bar:space` with this window's
// BarSpace and `bar:messages` with its conversation; buttons call `bar_action`. The phase rules match
// packages/protocol/src/bar.ts (barView).
"use strict";

const tauri = window.__TAURI__;
const invoke = (cmd, args) => tauri.core.invoke(cmd, args);
const I18N = window.WWT_I18N || { langs: ["en"], strings: { en: {} } };
let table = {};
let lang = "en";
const t = (k, vars = {}) => (table[k] ?? (I18N.strings.en || {})[k] ?? k).replace(/\{(\w+)\}/g, (m, v) => (vars[v] !== undefined ? String(vars[v]) : m));
const $ = (id) => document.getElementById(id);
const isMac = /Mac/.test(navigator.platform);
const store = {
  get: (k) => { try { return sessionStorage.getItem(k); } catch { return null; } },
  set: (k, v) => { try { sessionStorage.setItem(k, v); } catch {} },
};

const SIGN_IN_URL = /(^https?:\/\/(accounts?|login|signin|auth|sso|id|nid)\.)|[/?#&=](log-?in|sign-?in|signon|auth(orize)?|oauth2?|sso|session)(\b|[/?#&=._-])/i;
const leftSignIn = (h) => !!h && !!h.url && SIGN_IN_URL.test(h.url) && !!h.nowUrl && h.nowUrl !== h.url && !SIGN_IN_URL.test(h.nowUrl);

/** Same as barView in packages/protocol/src/bar.ts: one bar per Chrome window of the space (windowCount, windowTabs). */
function view(s) {
  const v = viewOf(s);
  if ((s.windowCount || 1) > 1) {
    v.tabsHere = (s.windowTabs || []).length;
    if (v.phase === "working" && !(s.windowTabs || []).some((t) => t.agent)) {
      v.statusKey = "bar.elsewhere";
      v.detail = undefined;
      v.detailFull = undefined;
    }
  }
  return v;
}

function viewOf(s) {
  const title = s.label || s.name;
  if (s.extension === "missing") return { phase: "disconnected", title, statusKey: "bar.disconnected", buttons: [] };
  if (s.ownership === "user") return { phase: "done", title, statusKey: "bar.done", buttons: [] };
  if (s.ownership === "agentDelegatedToUser") {
    const panel = s.handOff ? { kind: "handoff", message: s.handOff.message, leftSignIn: leftSignIn(s.handOff) } : undefined;
    return { phase: "yourTurn", title, statusKey: "bar.wait", buttons: ["giveBack", "stop"], panel };
  }
  return { phase: "working", title, statusKey: "bar.agent", detail: s.stateText ? shortDetail(s.stateText) : undefined, detailFull: s.stateText || undefined, buttons: ["takeOver", "stop"] };
}

/** Same as shortDetail in packages/protocol/src/bar.ts: the first phrase of the agent's progress line, about 20 characters. */
const DETAIL_MAX = 20;
function shortDetail(text) {
  const one = String(text).replace(/\s+/g, " ").trim();
  const first = one.split(/(?<=[.!?。！？;；])\s|\s[-–—|·]\s|,\s|\s\(/)[0].trim() || one;
  const chars = Array.from(first);
  return chars.length > DETAIL_MAX ? chars.slice(0, DETAIL_MAX - 1).join("").trimEnd() + "…" : first;
}

const STOP_SVG = '<svg viewBox="0 0 12 12"><rect x="1" y="1" width="10" height="10" rx="2" fill="currentColor"/></svg>';
const CANCEL_SVG = '<svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M2.5 2.5l7 7M9.5 2.5l-7 7"/></svg>';
const PHASES = ["working", "yourTurn", "confirm", "done", "disconnected"];
/** How long a new message's notice line stays above the bar. */
const NOTICE_MS = 4000;
let space = null;
let folded = false;
let asking = false;
/** Kept across restarts (the person's choices): localStorage, which may be missing or refuse. */
const keep = {
  get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch {} },
};
const TL = window.WWT_BAR_TIMELINE;
const FADE = window.WWT_BAR_FADE;
/** How the talk shows (apps/menubar/src/bar/chat.rs): "card" (the message card), "overlay" (the vanishing chat:
 * lines right above the bar, gone after a while; the card's ground is off) or "off" (no message area). */
let chat = { style: "card", ground: 30, fade: "normal", hover: true, confirm: false, popups: false, waiting: false, locked: [] };
/** the ground control: its line is open / being dragged; see renderGround */
const G_LINE = 64, G_IDLE_MS = 2000;
let gOpen = false, gDrag = false, gTimer = 0;
/** bar-ask.js: the engine's open question (ghost approval) the person answered here, and the lines that
 * stay after it (approved, cancelled, no answer in time; like the progress notes, they vanish like the others). */
const ASK = window.WWT_BAR_ASK;
const answered = new Map();
const askLog = [];
let askTimer = 0;
let askShown = null;
/** The question last shown here (the engine drops it from bar.poll at its minute, maybe before the timer below). */
let askSeen = null;
const overlay = () => chat.style === "overlay";
/** The vanishing chat: first sight of each list entry (bar-fade.js), whether the pointer is on the card, and until when
 * the recent lines show again after it left (or after a scroll up on the bar). */
const seen = new Map();
const bootAt = Date.now();
let pointerOn = false;
let recallUntil = 0;
let recallTimer = 0;
let fadeTimer = 0;
let liveLines = 0;
const RECALL_MS = 4000;
const recalling = () => Date.now() < recallUntil;
/** The recent lines show (the whole list, at the height the person set). */
const hot = () => overlay() && (open || pointerOn || recalling());
/** Darker while the pointer is on it or the input is open (the "hover" option). */
const dark = () => overlay() && chat.hover && (open || pointerOn);
/** The message area is open (the bar grown upwards or downwards). One list; `mode` "all"
 * (talk, actions, requests) or "talk" (talk and requests only), remembered. */
let open = false;
let mode = keep.get("barMode") === "talk" ? "talk" : "all";
/** Folded runs of actions the person unfolded (their summary's key). */
const unfolded = new Set();
/** The card height the person dragged to (px; remembered), or null: about 45 % of the Chrome window. */
let savedH = Number(keep.get("barCardH")) > 0 ? Number(keep.get("barCardH")) : null;
/** The agent's requests (hand-offs) seen by this screen, with the time it first saw each (the engine sends no time):
 * they stay in the list after they are done. `reqNow`: the request still open (its text), or null. */
let requests = (() => { try { return JSON.parse(store.get("requests") || "[]"); } catch { return []; } })();
let reqNow = store.get("reqNow");
function noteRequest(s) {
  const msg = s && s.ownership === "agentDelegatedToUser" && s.handOff ? String(s.handOff.message || "") : null;
  if (msg === reqNow) return;
  reqNow = msg;
  if (msg === null) store.set("reqNow", "");
  else {
    store.set("reqNow", msg);
    requests.push({ at: Date.now(), message: msg });
    requests = requests.slice(-5);
    store.set("requests", JSON.stringify(requests));
  }
}
if (reqNow === "") reqNow = null;
/** The conversation of this bar's space (to and from the person), oldest first. */
let messages = [];
let messagesSeen = false;
/** The newest message from the agent the person has seen (opened the list on it): newer ones light the dot. */
let seenMessage = Number(store.get("seenMessage") || 0);
/** The newest message a notice line was shown for. */
let noticed = Number(store.get("noticed") || 0);
let notice = null;
let noticeTimer = 0;
/** The hand-off text the person clicked away (it stays until then). */
let closedHandoff = store.get("closedHandoff") || "";

const fromAgent = (m) => m.from !== "user";
const sender = (m) => (fromAgent(m) ? (space && space.caller) || t("bar.agentDefault") : t("bar.me"));
const clock = (at) => { try { return new Date(at).toLocaleTimeString(lang, { hour: "2-digit", minute: "2-digit" }); } catch { return ""; } };
const newestFromAgent = () => [...messages].reverse().find(fromAgent);
const unread = () => { const n = newestFromAgent(); return !!n && n.id > seenMessage; };

/** The agent's progress lines as they came (the list keeps the whole sentence; the bar shows its short form). */
const stateLog = [];
function noteState(s) {
  const text = s && s.stateText;
  if (text && (!stateLog.length || stateLog[stateLog.length - 1].text !== text)) {
    stateLog.push({ t: Date.now(), text });
    if (stateLog.length > 30) stateLog.shift();
  }
}

/** The take-over / give-back button is as wide as the longer of its two names in this language: one line, never cut, and
 * the bar does not change width when control changes hands. */
function actWidth() {
  const probe = document.createElement("div");
  probe.className = "acts";
  probe.style.cssText = "position:absolute;visibility:hidden;left:-9999px";
  $("bar").append(probe);
  let w = 0;
  for (const [cls, k] of [["", "bar.take"], ["give", "bar.give"]]) {
    const b = button(cls, t(k), () => {});
    probe.append(b);
    w = Math.max(w, Math.ceil(b.getBoundingClientRect().width));
  }
  probe.remove();
  if (w) document.documentElement.style.setProperty("--act-w", `${w}px`);
}

/** The border's state: the agent working (green, turning), the person needed (orange, turning), else still grey. */
function edgeState(v) {
  if (v.phase === "working") return "st-work";
  if (v.phase === "confirm" || (v.phase === "yourTurn" && v.panel && v.panel.message !== closedHandoff)) return "st-need";
  return "st-rest";
}

function button(cls, text, onClick, html) {
  const b = document.createElement("button");
  b.type = "button";
  b.className = cls;
  if (html) b.innerHTML = html;
  else b.textContent = text;
  b.addEventListener("click", onClick);
  return b;
}

function act(action, args) {
  return invoke("bar_action", args ? { action, args } : { action }).catch(() => {});
}

/** The open question of the engine (ghost approval), if the option is on: bar-ask.js askState. */
const askNow = () => (chat.confirm && space ? ASK.askState(space.confirm, Date.now(), answered) : null);
/** The other window that waits for the person ("go there"), if the option is on. */
const waitNow = () => (chat.waiting && space ? ASK.waitingOf(space) : null);

/** The person's answer: told to the engine (it checks the id and the time again), the card goes at once. */
function answer(how) {
  const c = space && space.confirm;
  const st = askNow();
  if (!c || !st || (how === "approve" && !st.ready)) return;
  answered.set(c.id, how);
  askLog.push({ t: Date.now(), text: ASK.askAfter(c, how, t) });
  act("confirm", { id: c.id, answer: how });
  render();
}

function markSeen() {
  const n = newestFromAgent();
  if (n && n.id > seenMessage) { seenMessage = n.id; store.set("seenMessage", String(seenMessage)); }
}

const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};

/** A message: the agent's on the left (pale bubble), the person's on the right (white bubble, black words). */
function bubble(m) {
  const mine = !fromAgent(m);
  const r = el("div", `row msg ${mine ? "me" : "agent"}`);
  const b = el("div", "bub", m.body);
  b.title = `${sender(m)} · ${clock(m.at)}`;
  // the vanishing chat writes the speaker first, as a game's chat does ("Claude  …"); hidden on the card
  b.prepend(el("span", "who", sender(m)));
  const foot = el("div", "foot");
  foot.append(el("span", "at", clock(m.at)));
  // the person's message: room for "read" / "listening" (38: the engine will say whether the agent got it). Empty and
  // hidden until then; filled by data-msg (the message id).
  if (mine) { const rc = el("span", "rcpt hidden"); rc.dataset.msg = String(m.id); foot.append(rc); }
  r.append(b, foot);
  return r;
}

/** One action: a small grey line between the talk. The sentence is the engine's key and vars, in this language. */
function actLine(e) {
  const r = el("div", "row act", e.line.key ? t(e.line.key, e.line.vars || {}) : e.line.text);
  r.title = clock(e.t);
  // closed pop-ups; "turn off on this site" only while the recent lines show (the pointer is on them)
  if (e.line.key === "act.popups" && (hot() || (open && !overlay())) && e.line.vars && e.line.vars.site) {
    r.classList.add("pop");
    const off = button("popoff", t("bar.popupsOff"), (ev) => { ev.stopPropagation(); act("popupsOff", { site: e.line.vars.site, off: true }); off.disabled = true; });
    r.append(off);
  }
  return r;
}

const KIND_KEY = (k) => "bar.kind" + k[0].toUpperCase() + k.slice(1);
/** A folded run of actions: "▸ 6 actions (click 4, scroll 2)"; pressed, it unfolds (and folds back from "▾ …"). */
function actsLine(g) {
  const kinds = g.counts.map(([k, n]) => t("bar.kindCount", { kind: t(KIND_KEY(k)), n })).join(", ");
  const b = el("button", `row acts${g.open ? " open" : ""}`);
  b.type = "button";
  b.append(el("span", "tri", g.open ? "▾" : "▸"), el("span", "", t("bar.acts", { n: g.items.length, kinds })));
  b.setAttribute("aria-expanded", String(g.open));
  b.addEventListener("click", () => {
    if (unfolded.has(g.k)) unfolded.delete(g.k); else unfolded.add(g.k);
    listKey = "";
    renderList();
  });
  return b;
}

/** What the agent asked the person to do (hand-off): a bordered card in the list; brighter while it is still open. */
function requestCard(r) {
  const c = el("div", `row req${r.now ? " now" : ""}`);
  c.append(el("div", "rh", t("bar.handoffTitle")), el("div", "rm", r.message || t("bar.handoffDefault")));
  c.title = clock(r.at);
  return c;
}

let listKey = "";
function renderList() {
  const list = $("list");
  const reqs = requests.map((r, i) => ({ ...r, now: i === requests.length - 1 && reqNow !== null && r.message === reqNow }));
  let activity = (space && space.activity) || [];
  // popups: the engine's closed pop-ups as one action line (option); without the option, not shown at all
  const pop = chat.popups && space ? ASK.popupsEntry(space.popups) : null;
  if (!chat.popups) activity = activity.filter((a) => a.key !== "act.popups");
  else if (pop && !activity.some((a) => a.key === "act.popups" && a.t === pop.t)) activity = [...activity, pop].sort((a, b) => a.t - b.t);
  const notes = askLog.length ? [...stateLog, ...askLog].sort((a, b) => a.t - b.t) : stateLog;
  const all = TL.group(TL.merge({ messages, activity, notes, requests: reqs }, overlay() ? "all" : mode), unfolded);
  // the vanishing chat at rest: only the lines still alive (bar-fade.js); the next change is timed (one timer, no polling)
  let entries = all;
  let ending = new Set();
  const now = Date.now();
  if (overlay()) {
    FADE.note(all, seen, now, now - bootAt < 1500);
    clearTimeout(fadeTimer);
    if (!hot()) {
      const p = FADE.pick(all, seen, now, chat.fade);
      entries = p.lines.map((l) => l.e);
      ending = new Set(p.lines.filter((l) => l.ending).map((l) => l.e.k));
      if (p.next !== null) fadeTimer = setTimeout(() => { render(); }, p.next + 20);
    }
    liveLines = entries.length;
  }
  const fresh = (e) => overlay() && !hot() && now - (e.type === "acts" ? Math.max(...e.items.map((i) => seen.get(i.k) || 0)) : seen.get(e.k) || 0) < 400;
  const lines = entries.map((e) => [e.k + (e.type === "acts" && e.open ? "+" : "") + (e.type === "req" && e.now ? "*" : "") + (ending.has(e.k) ? "~" : ""),
    () => {
      const r = e.type === "msg" ? bubble(e.msg) : e.type === "req" ? requestCard(e.req) : e.type === "acts" ? actsLine(e) : actLine(e);
      if (ending.has(e.k)) r.classList.add("ending");
      else if (fresh(e)) r.classList.add("in");
      return r;
    }]);
  const key = mode + "|" + chat.style + "|" + hot() + "|" + lang + "|" + (space && space.caller) + "|" + lines.map((l) => l[0]).join(",");
  if (key === listKey) return;
  const atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 8;
  listKey = key;
  list.textContent = "";
  if (!lines.length && !overlay()) list.append(el("div", "empty", t("bar.noMessages")));
  else for (const [, make] of lines) list.append(make());
  // newest at the bottom, right above the input: keep it in view unless the person scrolled up
  if (atBottom || !list.dataset.shown) list.scrollTop = list.scrollHeight;
  list.dataset.atBottom = atBottom || !list.dataset.shown ? "1" : "0";
  list.dataset.shown = "1";
}

/**
 * Approval cards above the bar (pinned: what the person must do never vanishes): the engine's question (ghost approval)
 * with its minute line, and the other window that waits for the person. One timer: when "approve" becomes pressable
 * and when the question ends (no answer in time: a line stays, the engine cancels on its side).
 */
function renderAsk(ask, wait) {
  const box = $("ask");
  const c = space && space.confirm;
  box.classList.toggle("hidden", !ask || folded);
  clearTimeout(askTimer);
  if (ask && c) {
    $("aq").textContent = ASK.askQuestion(c, t);
    $("av").textContent = ASK.askValues(c, t);
    $("av").classList.toggle("hidden", !$("av").textContent);
    $("aw").textContent = t(c.irreversible ? "bar.askNote" : "bar.askNoteSoft");
    askSeen = c;
    if (askShown !== ask.id) {
      askShown = ask.id;
      // the minute line: one plain line that gets shorter (transform only; still with reduced motion)
      const i = $("ati");
      i.style.animation = "none";
      void i.offsetWidth;
      i.style.animation = `ask-tick ${ask.total}ms linear ${ask.left - ask.total}ms forwards`;
    }
    askTimer = setTimeout(render, ask.ready ? ask.left + 20 : ask.readyIn + 20);
  } else if (askShown && askSeen && askShown === askSeen.id && !answered.has(askSeen.id) && (c ? c.id === askSeen.id : Date.now() >= Number(askSeen.expiresAt) - 1500)) {
    // the minute is over with no answer here (the engine may already have dropped the question: askSeen; a question it
    // dropped early, e.g. the agent stopped, leaves no line)
    askLog.push({ t: Date.now(), text: ASK.askAfter(askSeen, "expired", t) });
    answered.set(askSeen.id, "expired");
    askShown = null;
    askSeen = null;
  } else if (!ask) askShown = null;
  $("there").classList.toggle("hidden", !wait || folded);
  if (wait) {
    $("tt").textContent = t("bar.there");
    $("tw").textContent = wait.what ? "· " + wait.what : "";
  }
}

/** The space this screen last showed (told to the debug log once per change: tests check each bar shows its own). */
let shownSpace = null;

function render() {
  if (!space) return;
  if (space.id !== shownSpace) { shownSpace = space.id; invoke("bar_debug", { msg: `shows space ${space.id}` }).catch(() => {}); }
  const v = view(space);
  const ask = askNow();
  const wait = ask ? null : waitNow();
  // the engine's question is the person's turn: the ring turns orange (bar-ui.css "confirm"), whatever the owner
  if (ask) v.phase = "confirm";
  const bar = $("bar");
  const chip = $("chip");
  for (const p of PHASES) {
    bar.classList.toggle(p, v.phase === p);
    chip.classList.toggle(p, v.phase === p);
  }
  // shared look (bar-ui.css): "user" = the ring stands still and the status dims, as in the page layer
  bar.classList.toggle("user", v.phase !== "working");
  bar.classList.toggle("attn", v.phase === "disconnected");
  bar.classList.toggle("asking", asking);
  const edge = edgeState(v);
  for (const c of ["st-work", "st-need", "st-rest"]) {
    bar.classList.toggle(c, c === edge);
    chip.classList.toggle(c, c === edge);
  }
  // One line: the task's name, and it never
  // changes: the stop question and a lost connection are in the tooltip only.
  const titleEl = $("title");
  titleEl.textContent = v.title;
  // one line when it fits in the name's 240 px; otherwise two smaller lines, never more (bar.css .title.two)
  titleEl.classList.remove("two");
  if (titleEl.scrollWidth > titleEl.clientWidth + 1) titleEl.classList.add("two");
  const here = v.tabsHere !== undefined ? ` · ${t("bar.tabsHere", { n: v.tabsHere })}` : "";
  $("status").textContent = asking ? t("bar.stopAsk") : (v.detail || t(v.statusKey)) + here;
  // the whole sentence on hover (the bar shows one short line)
  $("txt").title = [v.title, asking ? t("bar.stopAsk") : (v.detailFull || t(v.statusKey)) + here].join("\n");
  const icons = window.__wwtMarkSvg || window.__wwtIconSvg || {};
  const iconState = v.phase === "working" ? "agent" : v.phase === "yourTurn" ? "user" : v.phase === "disconnected" || v.phase === "confirm" ? "attention" : "idle";
  if ($("icon").dataset.state !== iconState) {
    $("icon").innerHTML = icons[iconState] || "";
    $("cicon").innerHTML = (icons[iconState] || "").replaceAll("wwt-", "wwtc-");
    $("icon").dataset.state = iconState;
  }
  const acts = $("acts");
  acts.textContent = "";
  if (ask) {
    // ghost approval: "approve" (the one worded button) + × (cancel); not pressable for its first 0.3 s
    const ok = button("approve", t("bar.approve"), () => answer("approve"));
    if (!ask.ready) ok.setAttribute("aria-disabled", "true");
    const no = button("cancel", "", () => answer("cancel"), CANCEL_SVG);
    no.title = t("bar.cancel");
    no.setAttribute("aria-label", t("bar.cancel"));
    acts.append(ok, no);
  } else if (asking) {
    // one worded button at a time: "cancel" is an icon (x) with its word as tooltip
    const no = button("cancel", "", () => { asking = false; render(); }, CANCEL_SVG);
    no.title = t("bar.cancel");
    no.setAttribute("aria-label", t("bar.cancel"));
    acts.append(button("yes", t("bar.stop"), () => { asking = false; act("stop"); render(); }), no);
  } else {
    for (const b of v.buttons) {
      // "go there": the agent does not work in this window, so "go there" instead of "take over"
      if (b === "takeOver" && wait) acts.append(button("give", t("bar.goThere"), () => act("focusWindow", { windowId: wait.windowId })));
      else if (b === "takeOver") acts.append(button("", t("bar.take"), () => act("takeOver")));
      // the person's turn is in another window of this space: "go there" (one worded button), not "give back"
      if (b === "giveBack" && wait) acts.append(button("give", t("bar.goThere"), () => act("focusWindow", { windowId: wait.windowId })));
      else if (b === "giveBack") {
        // the shortcut is in the tooltip (the hand-off card has no hint line)
        const g = button("give", t("bar.give"), () => act("giveBack"));
        g.title = t("bar.handoffBack", { key: isMac ? "⌘⇧Y" : "Ctrl+Shift+Y" });
        acts.append(g);
      }
      if (b === "stop") {
        const s = button("stop", "", () => { asking = true; render(); }, STOP_SVG);
        s.title = t("bar.stopTip");
        s.setAttribute("aria-label", t("bar.stopTip"));
        acts.append(s);
      }
    }
  }
  $("fold").title = t("bar.fold");
  $("fold").setAttribute("aria-label", t("bar.fold"));
  $("chip").title = t("bar.expand");
  $("chip").setAttribute("aria-label", `${t("bar.expand")} · ${v.title} · ${t(v.statusKey)}`);
  $("talk").title = t("bar.messages");
  $("talk").setAttribute("aria-label", t("bar.messages"));
  $("talk").setAttribute("aria-expanded", String(open));
  $("talk").classList.toggle("on", open);
  // what the person must do (hand-off): above the bar until clicked away
  const p = v.panel && v.panel.message !== closedHandoff ? v.panel : undefined;
  // while the card is open the request is in its list (a bordered card), so the note above the bar waits until it closes
  // (the vanishing chat: while the recent lines show; at rest the request stays above the bar until it is handled)
  $("panel").classList.toggle("hidden", !p || folded || open || hot());
  if (p) {
    $("ph").textContent = t("bar.handoffTitle");
    $("pm").textContent = p.message || t("bar.handoffDefault");
    $("pb").textContent = t("bar.handoffBack", { key: isMac ? "⌘⇧Y" : "Ctrl+Shift+Y" });
    $("pl").textContent = t("bar.handoffLeft");
    $("pl").classList.toggle("hidden", !p.leftSignIn);
  }
  renderAsk(ask, wait);
  // the message area (the vanishing chat: shown while lines are alive or the recent ones show; read once looked at)
  const html = document.documentElement;
  html.classList.toggle("overlay", overlay());
  html.classList.toggle("hot", hot());
  html.classList.toggle("dark", dark());
  html.style.setProperty("--g", String(Math.max(0, Math.min(100, Number(chat.ground) || 0)) / 100));
  $("talk").classList.toggle("hidden", chat.style === "off");
  if (open || (overlay() && pointerOn)) markSeen();
  if (overlay()) renderList();
  const boxShown = (open || (overlay() && (hot() || liveLines > 0))) && chat.style !== "off";
  $("card").classList.toggle("open", boxShown && !folded);
  $("box").classList.toggle("hidden", !boxShown || folded);
  $("say").classList.toggle("hidden", overlay() && !open);
  if (overlay() && !open) $("sayNote").classList.add("hidden");
  renderGround();
  $("view").classList.toggle("hidden", overlay());
  // the top line: the task's name, and "all / talk only"
  $("task").textContent = v.title || "";
  $("task").title = v.title || "";
  $("viewAll").textContent = t("bar.viewAll");
  $("viewTalk").textContent = t("bar.viewTalk");
  $("viewAll").classList.toggle("on", mode === "all");
  $("viewTalk").classList.toggle("on", mode === "talk");
  $("viewAll").setAttribute("aria-checked", String(mode === "all"));
  $("viewTalk").setAttribute("aria-checked", String(mode === "talk"));
  $("view").setAttribute("aria-label", t("bar.view"));
  $("sizer").title = t("bar.resize");
  $("sayText").placeholder = t("bar.sayPh");
  $("sayBtn").textContent = t("bar.send");
  if (open && !overlay()) renderList();
  // the notice line, and the dot once it is gone
  const showNotice = !!notice && !open && !folded;
  $("notice").classList.toggle("hidden", !showNotice);
  if (notice) {
    $("nwho").textContent = sender(notice);
    $("nwhat").textContent = notice.body;
  }
  const dot = unread() && !showNotice;
  $("unread").classList.toggle("hidden", !dot || open);
  // unread: the talk icon is filled ; the dot is hidden by CSS
  $("talk").classList.toggle("unread-fill", dot && !open);
  $("cunread").classList.toggle("hidden", !unread());
  // the folded chip turns white with a black logo while a message is unread (black / white inversion only, no blue)
  $("chip").classList.toggle("unread-fill", unread());
  $("card").classList.toggle("hidden", folded);
  chip.classList.toggle("hidden", !folded);
  scheduleReport();
}

/** New messages from the agent: the newest gets the notice line for NOTICE_MS (not the ones there when the bar opened). */
function takeMessages(list) {
  messages = Array.isArray(list) ? list : [];
  const n = newestFromAgent();
  if (!messagesSeen) {
    messagesSeen = true;
    if (n && n.id > noticed && Date.now() - n.at > 60_000) { noticed = n.id; store.set("noticed", String(noticed)); }
  }
  if (n && n.id > noticed) {
    noticed = n.id;
    store.set("noticed", String(noticed));
    if (!open && !overlay()) {
      notice = n;
      clearTimeout(noticeTimer);
      noticeTimer = setTimeout(() => { notice = null; render(); }, NOTICE_MS);
      const el = $("notice");
      el.classList.remove("in");
      void el.offsetWidth;
      if (!matchMedia("(prefers-reduced-motion: reduce)").matches) el.classList.add("in");
    }
  }
  render();
}

/**
 * Size report after layout. requestAnimationFrame does not run while the window is not drawn (covered, screen
 * locked), so a timer backs it up: otherwise a fold-out opened then never grows the window.
 */
let reportTimer = 0;
function scheduleReport() {
  clearTimeout(reportTimer);
  requestAnimationFrame(() => { clearTimeout(reportTimer); report(); });
  reportTimer = setTimeout(report, 80);
}

/** Room the Chrome window leaves above and below the bar row (px), from the app (`bar:room`, `bar_size`'s answer). */
let room = null;
/** The card (message area, notice, hand-off note) is below the bar row: there was not enough room above it. */
let down = false;
/** What was last told to the app (sent again only when it changes). */
let sentSize = "";
/** The card is never cut below this (px): the top line, a little of the list and the input still show. */
const BOX_MIN = 120;
const openWay = (window.WWT_BAR_OPEN && window.WWT_BAR_OPEN.openWay) || (() => ({ down: false, cut: 0 }));

/** Canvas mode (Windows): the window keeps one size ({w, up, h}) and shows only the part the
 * screen draws, so it never resizes while the card opens; the bar row's top is `up` px from the window's top. */
let canvas = (() => {
  const c = new URLSearchParams(location.search).get("canvas");
  if (!c) return null;
  const [w, up, h] = c.split(",").map(Number);
  return w > 0 && up > 0 && h > 0 ? { w, up, h } : null;
})();
if (canvas) {
  document.documentElement.classList.add("canvas");
  document.documentElement.style.setProperty("--up", `${canvas.up}px`);
}

/** The shown parts: their size, the bar row's height, and (canvas mode) where they are in the window. */
function measure() {
  const shown = folded ? [$("chip")] : [$("notice"), $("ask"), $("there"), $("panel"), $("card")].filter((e) => !e.classList.contains("hidden"));
  // the bar row: the bar (or the folded chip) with the window's 4 px margin above and below it
  const row = Math.ceil((folded ? $("chip") : $("bar")).getBoundingClientRect().height) + 8;
  // the row's height also starts the card's uncovering (bar.css open-up / open-down): only the bar shows at first
  document.documentElement.style.setProperty("--rowh", `${row}px`);
  if (canvas) {
    let l = Infinity, t = Infinity, r = -Infinity, b = -Infinity;
    for (const e of shown) {
      const q = e.getBoundingClientRect();
      l = Math.min(l, q.left); t = Math.min(t, q.top); r = Math.max(r, q.right); b = Math.max(b, q.bottom);
    }
    if (!shown.length) return { w: 44, h: 44, row, x: 0, y: 0 };
    const x = Math.floor(l) - 4, y = Math.floor(t) - 4;
    return { w: Math.ceil(r) + 4 - x, h: Math.ceil(b) + 4 - y, row, x, y };
  }
  // measured as wide as they want to be (up to their max-width), not as wide as the window is now
  const wrap = $("wrap");
  wrap.style.right = "auto";
  wrap.style.width = "1000px";
  let w = 0;
  let h = 0;
  for (const e of shown) {
    const r = e.getBoundingClientRect();
    w = Math.max(w, Math.ceil(r.width));
    h += Math.ceil(r.height);
  }
  wrap.style.right = "";
  wrap.style.width = "";
  return { w: Math.max(w + 8, 44), h: Math.max(h + (shown.length - 1) * 8 + 8, 44), row };
}

/**
 * Tells the app how big the content is and which part is the bar row. The row stays where it
 * is; the rest goes up, or down when there is not room enough above (ui/bar-open.js), and the message list is cut when
 * neither side has room for all of it (the tabs and the input always show). Laid out here first, in the same frame, so
 * the window changes once.
 */
/** Height of the Chrome window's page area (px), as the app tells it (`room.win`), or worked out from the room. */
function pageHeight() {
  if (room && room.win > 0) return room.win;
  if (room) return room.above + room.below + 52;
  return 600;
}

function report() {
  const list = $("list");
  const box = $("box");
  // the card's height: about 45 % of the Chrome window, or what the person dragged it to
  const shown = !box.classList.contains("hidden") && !folded;
  const want = shown ? TL.cardHeight(pageHeight(), savedH).h : 0;
  // the vanishing chat at rest: as tall as its lines (never more than the height the person set); full height while
  // the recent lines show
  const fit = overlay() && !hot();
  box.style.height = shown && !fit ? `${want}px` : "";
  box.style.maxHeight = shown && fit ? `${want}px` : "";
  let m = measure();
  const way = openWay(room, m.h - m.row, down);
  if (way.down !== down) {
    down = way.down;
    $("wrap").classList.toggle("down", down);
    m = measure();
  }
  if (shown && !fit) {
    // never out of the Chrome window (the side's room) nor out of the canvas (Windows)
    let h = want - way.cut;
    if (canvas) h -= Math.max(0, m.h - m.row - ((down ? canvas.h - canvas.up - m.row : canvas.up) - 4));
    h = Math.max(BOX_MIN, Math.min(want, h));
    if (h !== want) {
      box.style.height = `${h}px`;
      m = measure();
    }
    if (list.dataset.atBottom !== "0") list.scrollTop = list.scrollHeight;
  }
  const parts = pieces();
  const key = `${m.w}x${m.h}/${m.row}/${down}/${m.x}/${m.y}/${parts ? parts.map((r) => `${r.x},${r.y},${r.w},${r.h}`).join(";") : ""}`;
  if (key === sentSize) return;
  sentSize = key;
  const send = () => {
    if (key !== sentSize) return;
    if (canvas) shownPart = { x: m.x, y: m.y, w: m.w, h: m.h };
    // canvas: `cup` says which canvas this was laid out in (the app drops a report for a canvas it has since changed)
    invoke("bar_size", canvas ? { width: m.w, height: m.h, row: m.row, down, x: m.x, y: m.y, cup: canvas.up, parts } : { width: m.w, height: m.h, row: m.row, down, parts })
      .then((r) => takeRoom(r))
      .catch(() => { if (key === sentSize) sentSize = ""; });
  };
  // Canvas: a part that grows is shown only once this frame is on screen. Shown at once, the newly uncovered part of
  // the window showed for a frame what was drawn there last time (the card of the last opening, without its
  // background). The card starts clipped to the bar row, so the wait does not show. A part that shrinks goes at once.
  const p = shownPart;
  const grows = canvas && (!p || m.x < p.x || m.y < p.y || m.x + m.w > p.x + p.w || m.y + m.h > p.y + p.h);
  if (grows) requestAnimationFrame(() => requestAnimationFrame(send));
  else send();
}
/** The part the app was last told to show (canvas mode). */
let shownPart = null;
// The vanishing chat's pieces are measured in this window: a report made before the window got its new size measured
// them in the old one (81 px off after growing from 96 to 177 on macOS). Once the size changes, measure
// and tell them again (the app takes new pieces alone; nothing else moves).
addEventListener("resize", () => { if (overlay() && !canvas) { sentSize = ""; scheduleReport(); } });

/**
 * The vanishing chat: the pieces of the window that draw something and take clicks (window coordinates, px):
 * the bar row, the request card, each line's band; the whole card while the pointer is on it or the input is open.
 * Everything else lets clicks through to the page (the app: Windows window region, macOS ignoring the mouse there).
 * null: the whole shown part (the message card, folded, off).
 */
function pieces() {
  if (!overlay() || folded) return null;
  const out = [];
  const add = (e, pad = 2) => {
    if (!e || e.classList.contains("hidden")) return;
    const r = e.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return;
    const x = Math.floor(r.left) - pad, y = Math.floor(r.top) - pad;
    out.push({ x, y, w: Math.ceil(r.right) + pad - x, h: Math.ceil(r.bottom) + pad - y });
  };
  add($("ask"));
  add($("there"));
  add($("panel"));
  if (open || pointerOn) { add($("card")); return out; }
  add($("bar"));
  if (!$("box").classList.contains("hidden")) for (const r of $("list").children) add(r.classList.contains("msg") ? r.querySelector(".bub") : r);
  return out;
}

/** New room from the app: lay out again when it changed (the window moved or was resized, the bar was dragged). */
function takeRoom(r) {
  if (!r || typeof r.above !== "number") return;
  // the canvas (Windows) is sized to the monitor: a new one when the Chrome window moved to
  // another monitor. The app hid the shown part meanwhile; the next report shows it again (once drawn: a new part grows).
  const c = r.canvas;
  if (c && (!canvas || c.w !== canvas.w || c.up !== canvas.up || c.h !== canvas.h)) {
    canvas = { w: c.w, up: c.up, h: c.h };
    document.documentElement.classList.add("canvas");
    document.documentElement.style.setProperty("--up", `${canvas.up}px`);
    sentSize = "";
    shownPart = null;
    scheduleReport();
  }
  const win = typeof r.win === "number" ? r.win : 0;
  if (room && room.above === r.above && room.below === r.below && room.win === win) return;
  room = { above: r.above, below: r.below, win };
  scheduleReport();
}

/** Tests (WWT_BAR_SELFTEST=openclose): the message area opens without taking the keyboard. */
let noKeys = false;

function setOpen(on) {
  open = on;
  if (on) { notice = null; clearTimeout(noticeTimer); }
  if (!noKeys) invoke("bar_input", { on }).catch(() => {});
  render();
  if (noKeys) return;
  if (on) setTimeout(() => $("sayText").focus(), 30);
  if (!on) $("talk").focus({ preventScroll: true });
}

/** "All" (talk, actions, requests) or "talk only"; remembered. */
function setMode(which) {
  mode = which === "talk" ? "talk" : "all";
  keep.set("barMode", mode);
  invoke("bar_debug", { msg: `view ${mode}` }).catch(() => {}); // WWT_BAR_DEBUG only (bartests: the switch happened)
  listKey = "";
  $("list").dataset.shown = "";
  render();
}

// The vanishing chat: the pointer on the card shows the recent lines (darker); they stay RECALL_MS after it left. A
// scroll up on the bar row shows them too.
const recall = () => {
  recallUntil = Date.now() + RECALL_MS;
  clearTimeout(recallTimer);
  recallTimer = setTimeout(() => { listKey = ""; render(); }, RECALL_MS + 20);
};
// The hover starts a moment after the pointer came (and never in the middle of a press): it rebuilds the list, and a
// press whose target was rebuilt under it went nowhere (a tap on a line or the talk button with no hover before it).
// Darker 150 ms later is not seen as late.
let enterTimer = 0;
/** a press going on (ui/bar-press.js): ends on release, cancel, lost capture, blur, hidden, a pointer with no button held, or after 5 s */
const pressNow = WWT_BAR_PRESS.createPress();
const HOVER_MS = 150;
function goHot() {
  enterTimer = 0;
  if (pointerOn || !overlay()) return;
  if (pressNow.active()) { enterTimer = setTimeout(goHot, 60); return; }
  pointerOn = true;
  listKey = "";
  render();
}
document.addEventListener("pointerdown", (e) => pressNow.down(e.buttons), true);
for (const n of ["pointerup", "pointercancel", "lostpointercapture"]) document.addEventListener(n, () => pressNow.up(), true);
for (const n of ["pointermove", "pointerover"]) document.addEventListener(n, (e) => pressNow.seen(e.buttons), true);
window.addEventListener("blur", () => pressNow.up());
document.addEventListener("visibilitychange", () => { if (document.hidden) pressNow.up(); });
$("card").addEventListener("pointerenter", () => { if (!overlay() || pointerOn || enterTimer) return; enterTimer = setTimeout(goHot, HOVER_MS); });
$("card").addEventListener("pointerleave", () => {
  if (enterTimer) { clearTimeout(enterTimer); enterTimer = 0; }
  if (!pointerOn) return;
  pointerOn = false; recall(); listKey = ""; render();
});
/** macOS, click catchers: the app saw the pointer leave the pieces (a pointer that jumped away makes no exit the
 * web view sees). */
const pointerLeft = () => { if (enterTimer) { clearTimeout(enterTimer); enterTimer = 0; } if (!pointerOn) return; pointerOn = false; recall(); listKey = ""; render(); };
$("bar").addEventListener("wheel", (e) => { if (overlay() && e.deltaY < 0 && !hot()) { recall(); listKey = ""; render(); } }, { passive: true });
/* The ground control a faint icon in the list's top-right corner; pressed, a 64 px line
 * with a dot shows right under it (lower = darker, steps of 10, 0..100). The number shows only while it is dragged. A
 * press outside, or 2 s untouched, closes it. The value is kept by the app (set_bar_chat), the same as in the settings. */
const gValue = () => Math.max(0, Math.min(100, Math.round(Number(chat.ground) || 0)));
const gLocked = () => (chat.locked || []).includes("barChatGround");
function renderGround() {
  const shown = overlay() && hot();
  if (!shown && gOpen) setGround(false);
  $("ground").classList.toggle("hidden", !overlay());
  if (shown) $("ground").style.setProperty("--gtop", $("list").offsetTop + "px");
  $("groundBtn").setAttribute("aria-label", t("bar.ground"));
  $("groundBtn").title = t("bar.ground");
  $("groundBtn").disabled = gLocked();
  $("groundBtn").setAttribute("aria-expanded", String(gOpen));
  $("groundLine").classList.toggle("hidden", !gOpen);
  $("groundLine").setAttribute("aria-label", t("bar.ground"));
  $("groundLine").setAttribute("aria-valuenow", String(gValue()));
  $("groundLine").setAttribute("aria-valuetext", gValue() + "%");
  $("groundNum").textContent = gValue() + "%";
}
function gIdle() { clearTimeout(gTimer); gTimer = gOpen && !gDrag ? setTimeout(() => setGround(false), G_IDLE_MS) : 0; }
function setGround(on) {
  gOpen = on && !gLocked();
  if (!gOpen) { gDrag = false; document.documentElement.classList.remove("gdrag"); }
  gIdle();
  $("groundBtn").setAttribute("aria-expanded", String(gOpen));
  $("groundLine").classList.toggle("hidden", !gOpen);
}
function gSet(v, save) {
  const value = Math.max(0, Math.min(100, Math.round(v / 10) * 10));
  if (value !== gValue()) { chat = { ...chat, ground: value }; render(); }
  if (save) invoke("set_bar_chat", { key: "barChatGround", value }).catch(() => {});
}
const gAt = (e) => ((e.clientY - $("groundLine").getBoundingClientRect().top - 6) / G_LINE) * 100;
$("groundBtn").addEventListener("click", () => { setGround(!gOpen); if (gOpen) $("groundLine").focus({ preventScroll: true }); });
$("groundLine").addEventListener("pointerdown", (e) => {
  if (!gOpen || e.button !== 0) return;
  e.preventDefault(); e.stopPropagation();
  try { $("groundLine").setPointerCapture(e.pointerId); } catch {}
  gDrag = true; gIdle(); document.documentElement.classList.add("gdrag");
  gSet(gAt(e), false);
});
$("groundLine").addEventListener("pointermove", (e) => { if (gDrag) gSet(gAt(e), false); });
for (const n of ["pointerup", "pointercancel"]) $("groundLine").addEventListener(n, () => {
  if (!gDrag) return;
  gDrag = false; document.documentElement.classList.remove("gdrag");
  gSet(gValue(), true); gIdle();
});
$("groundLine").addEventListener("keydown", (e) => {
  const step = { ArrowDown: 10, ArrowRight: 10, ArrowUp: -10, ArrowLeft: -10 }[e.key];
  if (step !== undefined) { e.preventDefault(); gSet(gValue() + step, true); gIdle(); }
  else if (e.key === "Home" || e.key === "End") { e.preventDefault(); gSet(e.key === "Home" ? 0 : 100, true); gIdle(); }
  else if (e.key === "Escape") { e.preventDefault(); setGround(false); $("groundBtn").focus({ preventScroll: true }); }
});
document.addEventListener("pointerdown", (e) => { if (gOpen && !$("ground").contains(e.target)) setGround(false); }, true);
function takeChat(c) {
  if (!c || typeof c !== "object") return;
  const was = chat.style;
  chat = { ...chat, ...c };
  if (was !== chat.style) { listKey = ""; notice = null; if (chat.style === "off" && open) setOpen(false); }
  render();
}

$("fold").addEventListener("click", () => { folded = true; if (open) setOpen(false); render(); });
$("talk").addEventListener("click", () => setOpen(!open));
$("notice").addEventListener("click", () => setOpen(true));
$("viewAll").addEventListener("click", () => setMode("all"));
$("viewTalk").addEventListener("click", () => setMode("talk"));

// The handle on the card's far edge (top when it opens upwards, bottom when downwards): dragged, the card is taller or
// shorter, within 220 px .. 70 % of the Chrome window and the room on its side, so it
// never leaves the window nor turns over. The bar row does not move. The height is remembered.
let sizing = null;
$("sizer").addEventListener("pointerdown", (e) => {
  if (e.button !== 0) return;
  e.preventDefault();
  $("sizer").setPointerCapture(e.pointerId);
  sizing = { y: e.screenY, h: Math.round($("box").getBoundingClientRect().height), raf: 0 };
  document.documentElement.classList.add("sizing");
});
$("sizer").addEventListener("pointermove", (e) => {
  if (!sizing) return;
  const dy = e.screenY - sizing.y;
  const { lo, hi } = TL.cardHeight(pageHeight(), null);
  const side = room ? (down ? room.below : room.above) : hi;
  savedH = Math.round(Math.max(lo, Math.min(hi, side, sizing.h + (down ? dy : -dy))));
  if (!sizing.raf) sizing.raf = requestAnimationFrame(() => { if (sizing) sizing.raf = 0; report(); });
});
const endSizing = () => {
  if (!sizing) return;
  sizing = null;
  document.documentElement.classList.remove("sizing");
  if (savedH) keep.set("barCardH", String(savedH));
  scheduleReport();
};
$("sizer").addEventListener("pointerup", endSizing);
$("sizer").addEventListener("pointercancel", endSizing);
$("sizer").addEventListener("lostpointercapture", endSizing);
$("panel").addEventListener("click", () => {
  const v = space && view(space);
  if (v && v.panel) { closedHandoff = v.panel.message; store.set("closedHandoff", closedHandoff); render(); }
});
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  if (askNow()) answer("cancel");
  else if (asking) { asking = false; render(); } else if (open) setOpen(false);
});
// Sending (ui/bar-say.js): one at a time (Enter twice sends once), "sent" for a moment, a failed send keeps the
// words with a short note and a try-again button. No bubble of its own: the message comes back in the list
// (bar:messages) like the agent's.
const sayer = WWT_BAR_SAY.createSender({ send: (body) => invoke("bar_send", { body }), onChange: renderSay });
function renderSay(st) {
  const sending = st.phase === "sending";
  if (st.clear) $("sayText").value = "";
  $("sayText").readOnly = sending;
  $("sayBtn").setAttribute("aria-disabled", String(sending));
  $("say").setAttribute("aria-busy", String(sending));
  const note = st.phase === "sent" ? t("bar.sent") : st.phase === "failed" ? t("bar.sendFailed") : "";
  $("sayNote").classList.toggle("hidden", !note);
  $("sayNote").classList.toggle("fail", st.phase === "failed");
  $("sayNoteText").textContent = note;
  $("sayNoteText").title = note;
  $("sayRetry").textContent = t("bar.retry");
  $("sayRetry").classList.toggle("hidden", st.phase !== "failed");
}
$("say").addEventListener("submit", (e) => {
  e.preventDefault();
  sayer.submit($("sayText").value);
});
$("sayRetry").addEventListener("click", () => {
  // the words in the field are what gets sent (the person may have fixed a typo)
  if ($("sayText").value.trim()) { sayer.edited(); sayer.submit($("sayText").value); } else sayer.retry();
  $("sayText").focus();
});
$("sayText").addEventListener("input", () => sayer.edited());

// Dragging: the whole bar and the folded chip. A click still clicks (buttons, unfold); pressed and moved a few px, the
// window is dragged instead (it moves natively; the place is kept per window and pressed back inside it). A double
// click on the bar (not a button) puts it back in its usual place.
// macOS: the app moves the window itself ("manual", held inside the Chrome window all along); the pointer is captured
// so its moves keep coming while it is outside the bar window.
const DRAG_PX = 4;
let press = null;
let dragged = false;
/** A drag the app moves itself: where it began (screen), the newest move not sent yet, and whether one is on its way. */
let manual = null;
const sendMove = () => {
  if (!manual || manual.busy || !manual.next) return;
  const { dx, dy } = manual.next;
  manual.next = null;
  manual.busy = true;
  invoke("bar_drag_move", { dx, dy }).catch(() => {}).finally(() => { if (manual) { manual.busy = false; sendMove(); } });
};
for (const el of [$("bar"), $("chip")]) {
  el.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    // the hand closes while the bar is held (bar.css: grab / grabbing)
    if (!e.target.closest("button") || el === $("chip")) document.documentElement.classList.add("grabbing");
    press = { x: e.screenX, y: e.screenY, id: e.pointerId };
    dragged = false;
    manual = null;
  });
  el.addEventListener("pointermove", (e) => {
    if (manual && e.buttons & 1) {
      manual.next = { dx: e.screenX - manual.x, dy: e.screenY - manual.y };
      if (manual.ready) sendMove();
      return;
    }
    if (!press || dragged || !(e.buttons & 1)) return;
    if (Math.hypot(e.screenX - press.x, e.screenY - press.y) < DRAG_PX) return;
    dragged = true;
    document.documentElement.classList.add("grabbing");
    const from = press;
    press = null;
    // the moves keep coming here while the pointer is outside the bar window (macOS drag; harmless for a native one)
    try { el.setPointerCapture(from.id); } catch {}
    invoke("bar_drag_start").then((mode) => {
      if (mode !== "manual" || !dragged) return;
      manual = { x: from.x, y: from.y, next: { dx: e.screenX - from.x, dy: e.screenY - from.y }, busy: false, ready: true };
      sendMove();
    }).catch(() => {});
  });
  const up = () => { press = null; manual = null; document.documentElement.classList.remove("grabbing"); };
  el.addEventListener("pointerup", up);
  el.addEventListener("pointercancel", up);
}
// a drag that ended over a button is not a click on it
$("wrap").addEventListener("click", (e) => {
  if (!dragged) return;
  dragged = false;
  e.preventDefault();
  e.stopPropagation();
}, true);
$("chip").addEventListener("click", () => { folded = false; render(); });
$("bar").addEventListener("dblclick", (e) => { if (!e.target.closest("button")) invoke("bar_reset_place").catch(() => {}); });

/** Events for this bar's window only (the app sends them with emit_to; a global listener would also get the other
 * bars' events), and a space only when it is this bar's (`?bar=<space>-<window>`, the view's barKey). */
const me = tauri.webviewWindow && tauri.webviewWindow.getCurrentWebviewWindow ? tauri.webviewWindow.getCurrentWebviewWindow() : null;
const on = (name, fn) => (me ? me.listen(name, fn) : tauri.event.listen(name, fn));
const myKey = new URLSearchParams(location.search).get("bar");
const mine = (s) => !s || !s.barKey || !myKey || String(s.barKey) === myKey;
// a native drag ends without a pointerup in the page: the hand opens again on the next move or when the window loses focus
for (const ev of ["pointercancel", "blur"]) window.addEventListener(ev, () => document.documentElement.classList.remove("grabbing"));
window.addEventListener("pointermove", (e) => { if (!(e.buttons & 1)) document.documentElement.classList.remove("grabbing"); });

(async () => {
  lang = await invoke("bar_lang").catch(() => "en");
  table = I18N.strings[lang] || {};
  document.documentElement.lang = lang;
  actWidth();
  // off screen (window minimized, being moved): animations stop until it is back
  on("bar:visible", (e) => document.documentElement.classList.toggle("paused", e.payload === false));
  // back after a move or resize of the Chrome window: fade in (about 100 ms; none with reduced motion)
  on("bar:appear", () => {
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    $("wrap").animate([{ opacity: 0 }, { opacity: 1 }], { duration: 100, easing: "ease-out" });
  });
  takeChat(await invoke("bar_chat").catch(() => null));
  on("bar:chat", (e) => takeChat(e.payload));
  on("bar:left", () => pointerLeft());
  on("bar:space", (e) => { if (!mine(e.payload)) return; space = e.payload; noteState(space); noteRequest(space); render(); selftest(); });
  on("bar:messages", (e) => takeMessages(e.payload));
  on("bar:room", (e) => takeRoom(e.payload));
  const s = await invoke("bar_space").catch(() => null);
  if (s && !space && mine(s)) { space = s; noteState(space); noteRequest(space); render(); }
  if (space) selftest();
})();

/** WWT_BAR_SELFTEST=input (a real-Chrome test): open the message area once, and say whether the
 * input has the focus and the window the keyboard. =folddrag: fold, drop the chip far outside, unfold. */
let selftested = false;
function selftest() {
  if (!selftested && new URLSearchParams(location.search).get("selftest") === "folddrag") {
    // fold, drop the chip far outside the window (as a drag would), unfold: the app must keep both inside the window
    selftested = true;
    folded = true;
    render();
    setTimeout(() => invoke("bar_test_drop", { x: 6000, y: 6000 }).catch(() => {}), 800);
    setTimeout(() => { folded = false; render(); invoke("bar_debug", { msg: "folddrag unfolded" }).catch(() => {}); }, 2500);
    return;
  }
  if (!selftested && new URLSearchParams(location.search).get("selftest") === "passthrough") {
    // Real-Chrome passthrough test: two new lines of the
    // vanishing chat (it must be on: WWT_BAR_CHAT=overlay), that never go (fade off), then the pieces that take clicks
    // (window px) and every press on the screen, in the debug log
    selftested = true;
    chat = { ...chat, fade: "off" };
    setTimeout(() => {
      const now = Date.now();
      takeMessages([...messages, { id: 900001, at: now, from: "agent", body: "통과 시험 첫째 줄 · first line" }, { id: 900002, at: now, from: "user", body: "둘째 줄 · second" }]);
    }, 1800);
    const tell = () => invoke("bar_debug", { msg: `passthrough pieces=${JSON.stringify(pieces())} dpr=${window.devicePixelRatio} overlay=${overlay()}` }).catch(() => {});
    setInterval(tell, 1500);
    document.addEventListener("pointerdown", (e) => {
      const t = e.target.closest(".bub, .row, #panel, #bar, #say, #chip");
      invoke("bar_debug", { msg: `passthrough down ${Math.round(e.clientX)},${Math.round(e.clientY)} on ${t ? (t.id || t.className.split(" ")[0]) : "nothing"}` }).catch(() => {});
    }, true);
    return;
  }
  if (!selftested && new URLSearchParams(location.search).get("selftest") === "g206") {
    // TEST ONLY: a real-Chrome approval test (the app sets selftest=g206 only with WWT_BAR_SELFTEST=g206 and the
    // test's own server name wwt-g206-…, apps/menubar/src/bar/manager.rs). No real mouse: the screen presses its own
    // buttons (the same click handlers a press runs) in a fixed order, and the engine still checks each answer (id and
    // time window). 1st question: "approve" at once (must be refused: not ready), then "approve" after 2 s; 2nd: × after
    // 2 s; later ones: nothing (the engine cancels after its minute). "Go there": pressed 2.5 s after it shows. What the
    // screen shows is logged whenever it changes ("g206 state {…}").
    selftested = true;
    chat = { ...chat, fade: "off" };
    const say = (msg) => invoke("bar_debug", { msg: `g206 ${msg}` }).catch(() => {});
    const press = (sel) => { const b = document.querySelector(sel); if (b) b.click(); return !!b; };
    const asks = [];
    const there = new Set();
    let last = "";
    setInterval(() => {
      const c = space && space.confirm;
      const st = askNow();
      const ok = document.querySelector("#acts button.approve");
      const go = [...document.querySelectorAll("#acts button.give")].find((b) => b.textContent === t("bar.goThere"));
      const tick = getComputedStyle($("ati"));
      const pop = chat.popups && space ? ASK.popupsEntry(space.popups) : null;
      const popText = pop ? t(pop.key, pop.vars) : "";
      const state = {
        ask: st ? st.id : "", shown: !$("ask").classList.contains("hidden"), ready: st ? st.ready : null,
        okDisabled: ok ? ok.getAttribute("aria-disabled") === "true" : null, okOpacity: ok ? Number(getComputedStyle(ok).opacity) : null,
        tick: st ? `${tick.animationName} ${tick.animationDuration}` : "", ring: $("bar").classList.contains("confirm"),
        timing: c ? [c.readyAt - c.askedAt, c.expiresAt - c.askedAt] : null, values: st ? $("av").textContent : "",
        after: askLog.length ? askLog[askLog.length - 1].text : "", popups: space && space.popups ? { closed: space.popups.closed, site: space.popups.site } : null,
        popRow: popText && [...document.querySelectorAll("#list .row.act")].some((r) => r.textContent.startsWith(popText)) ? popText : "",
        there: !$("there").classList.contains("hidden"), goThere: !!go, win: space && space.window ? space.window.windowId : null,
        waitWin: space && space.waiting ? space.waiting.windowId : null,
      };
      const j = JSON.stringify(state);
      if (j !== last) { last = j; say(`state ${j}`); }
      if (st && !asks.includes(st.id)) {
        const k = asks.push(st.id) - 1;
        const id = st.id;
        // only while it is not ready yet (a question that reached the screen late is not pressed early: the test fails A2)
        if (k === 0 && !st.ready) { press("#acts button.approve"); say(`early approve ${id} answered=${answered.has(id)}`); }
        else if (k === 0) say(`early approve ${id} skipped: already ready when shown`);
        if (k <= 1) setTimeout(() => { const how = k === 0 ? "approve" : "cancel"; say(`press ${how} ${id} found=${press(k === 0 ? "#acts button.approve" : "#acts button.cancel")}`); }, 2000);
      }
      if (go && state.waitWin !== null && !there.has(state.waitWin)) {
        const w = state.waitWin;
        there.add(w);
        setTimeout(() => { const b = [...document.querySelectorAll("#acts button.give")].find((x) => x.textContent === t("bar.goThere")); if (b) b.click(); say(`press goThere ${w} found=${!!b}`); }, 2500);
      }
    }, 100);
    return;
  }
  if (!selftested && new URLSearchParams(location.search).get("selftest") === "openclose") {
    // Frame-capture check: open, talk only, all, close, again and again; each step logged with its time
    // so the frames captured meanwhile can be matched to it (the bar row must not move in any of them)
    selftested = true;
    const say = (msg) => invoke("bar_debug", { msg: `openclose ${msg} t=${Date.now()} down=${down} room=${room ? room.above + "/" + room.below : "-"} list=${Math.round($("list").getBoundingClientRect().height)}` }).catch(() => {});
    // never the keyboard: the rounds run on a desktop somebody may be typing on
    noKeys = true;
    const steps = [() => setOpen(true), () => setMode("talk"), () => setMode("all"), () => setOpen(false)];
    const names = ["open", "talk", "all", "close"];
    let i = 0;
    const next = () => { if (i >= steps.length * 4) { say("done"); return; } const k = i % steps.length; steps[k](); setTimeout(() => say(names[k]), 400); i++; setTimeout(next, 1500); };
    setTimeout(next, 6000);
    return;
  }
  if (selftested || new URLSearchParams(location.search).get("selftest") !== "input") return;
  selftested = true;
  setOpen(true);
  setTimeout(() => {
    const box = $("sayText");
    const shown = !$("box").classList.contains("hidden") && !$("say").classList.contains("hidden");
    invoke("bar_debug", { msg: `input selftest open=${shown} focused=${document.activeElement === box} hasFocus=${document.hasFocus()}` }).catch(() => {});
  }, 800);
}
