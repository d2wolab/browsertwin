// Menu bar panel.
// Plain script, no build step; talks to the Rust side with Tauri `invoke`.
// Wording is short and plain.
"use strict";

const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;
const MAC = /Mac/i.test(navigator.platform || navigator.userAgent);

// Words come from i18n/<lang>.json (scripts/make-i18n.mjs → ui/i18n.js, loaded before this file). English
// fills any word a language lacks. `T` keeps the shape the code below reads.
const I18N = window.WWT_I18N || { langs: ["en"], strings: { en: {} } };

/** Supported language for a locale ("ko-KR" → ko, "zh-TW" → zh-Hant, "pt-PT" → pt-BR); undefined when none. */
function matchLang(locale) {
  const l = String(locale || "").trim().replace(/_/g, "-").toLowerCase();
  if (!l) return undefined;
  if (l.startsWith("zh")) return /hant|tw|hk|mo/.test(l) ? "zh-Hant" : "zh-Hans";
  if (l.startsWith("pt")) return "pt-BR";
  const base = l.split("-")[0] === "in" ? "id" : l.split("-")[0];
  return I18N.langs.find((x) => x.toLowerCase() === l) || (I18N.langs.includes(base) ? base : undefined);
}

function makeT(lang) {
  const table = I18N.strings[lang] || {};
  const en = I18N.strings.en || {};
  const fill = (text, vars) => text.replace(/\{(\w+)\}/g, (m, v) => (vars[v] !== undefined ? String(vars[v]) : m));
  const s = (k, vars = {}) => fill(table[k] ?? en[k] ?? k, vars);
  // Plural words (bundle 3, key.one / key.other): the language's plural category for {n}, else key.other, else the
  // plain key. A language without the forms falls back to English with English rules.
  const cat = (l, n) => { try { return new Intl.PluralRules(l).select(Number(n)); } catch { return "other"; } };
  const form = (t, l, k, n) => t[`${k}.${cat(l, n)}`] ?? t[`${k}.other`];
  const sp = (k, vars = {}) => fill(form(table, lang, k, vars.n) ?? form(en, "en", k, vars.n) ?? table[k] ?? en[k] ?? k, vars);
  const opt = (k, values) => [s(`set.${k}`), s(`set.${k}.hint`), values && Object.fromEntries(values.map((v) => [v, s(`set.${k}.${v}`)]))];
  return {
    s,
    sp,
    countHint: (n) => sp("panel.count", { n }),
    more: s("panel.more"),
    empty: s("panel.empty"),
    emptyGuide: { title: s("panel.emptyTitle"), ask: s("panel.emptyAsk"), example: s("panel.emptyExample"), login: s("panel.emptyLogin"), loginBtn: s("panel.emptyLoginBtn") },
    listError: s("panel.listError"), retry: s("panel.retry"),
    preparing: s("shot.preparing"), userWindow: s("shot.userWindow"), noNew: s("shot.noNew"),
    take: s("card.take"), give: s("card.give"),
    rename: s("card.rename"), openWindow: s("card.open"), namePh: s("card.namePh"),
    tip: { task: s("tip.task"), app: s("tip.app"), doing: s("tip.doing"), page: s("tip.page") },
    login: { title: s("login.title"), menu: s("login.menu"), intro: s("login.intro"), privacy: s("login.privacy"), name: s("login.name"), sites: s("login.sites"), addPh: s("login.addPh"), add: s("login.add"), open: s("login.open"), opened: s("login.opened"), done: s("login.done"), later: s("login.later"), marked: s("login.marked"), badUrl: s("login.badUrl"), none: s("login.none"), account: { info: s("login.account.info"), sw: s("login.account.switch"), warn: s("login.account.warn") }, site: (id) => { const k = `login.site.${id}`; const v = s(k); return v === k ? "" : v; } },
    trust: { menu: s("trust.menu"), title: s("trust.title"), hint: s("trust.hint"), def: s("trust.default"), defHint: s("trust.default.hint"), mode: (m) => s(`trust.mode.${m}`), sites: s("trust.sites"), none: s("trust.none"), addPh: s("trust.addPh"), add: s("trust.add"), badSite: s("trust.badSite"), words: s("trust.words"), wordsHint: s("trust.words.hint"), save: s("trust.save"), approveNote: s("trust.approveNote"), denied: (reason) => s("trust.denied", { reason }), invalid: s("trust.invalid"), outside: (what) => s("trust.outside", { what }), log: s("trust.log"), logEmpty: s("trust.logEmpty"), refresh: s("trust.refresh"), result: (r) => s(`trust.result.${r}`), defBlock: s("trust.default.block"), mask: s("trust.mask"), maskHint: s("trust.mask.hint"), strict: s("trust.strict"), strictHint: s("trust.strict.hint"), limits: s("trust.limits") },
    menu: { settings: s("menu.settings"), names: s("menu.names"), update: s("menu.update"), logs: s("menu.logs"), about: s("menu.about"), restart: s("menu.restart"), quit: s("menu.quit") },
    settings: s("sheet.settings"), names: s("sheet.names"), about: s("sheet.about"), defaults: s("settings.defaults"),
    sections: { general: s("sec.general"), browser: s("sec.browser"), advanced: s("sec.advanced") },
    autostart: [s("set.autostart"), s("set.autostart.hint")],
    prewarm: [s("set.prewarm"), s("set.prewarm.hint")],
    lang: [s("set.lang"), s("set.lang.hint"), s("set.lang.auto")],
    opts: {
      WWT_WHEEL_MODE: opt("wheel", ["fast", "human", "jump"]),
      WWT_USER_TABS: opt("userTabs"),
      WWT_COWORK: opt("cowork"),
      WWT_TAB_GROUPS: opt("tabGroups"),
      WWT_UI_GRID: opt("grid"),
      WWT_SHOW_WINDOW: opt("showWindow"),
      WWT_STALL_HANDOFF: opt("stall", ["on", "observe", "off"]),
      WWT_ISOLATE_PROBES: opt("isolate"),
    },
    optKey: { WWT_WHEEL_MODE: "wheel", WWT_USER_TABS: "userTabs", WWT_COWORK: "cowork", WWT_TAB_GROUPS: "tabGroups", WWT_UI_GRID: "grid", WWT_SHOW_WINDOW: "showWindow", WWT_STALL_HANDOFF: "stall", WWT_ISOLATE_PROBES: "isolate" },
    sectionOf: { WWT_WHEEL_MODE: "browser", WWT_USER_TABS: "browser", WWT_COWORK: "browser", WWT_TAB_GROUPS: "browser", WWT_UI_GRID: "browser", WWT_SHOW_WINDOW: "browser", WWT_STALL_HANDOFF: "advanced", WWT_ISOLATE_PROBES: "advanced" },
    pendingBusy: s("pending.busy"), applying: s("pending.applying"),
    namesHint: s("names.hint"), addName: s("names.add"), newNamePh: s("names.newPh"), noName: s("names.none"), change: s("names.change"), remove: s("names.remove"), removeHint: s("names.removeHint"),
    app: s(MAC ? "about.app.menubar" : "about.app.tray"), daemonV: s("about.engine"), chrome: "Chrome", cliV: "CLI", data: s("about.data"),
    check: s("update.check"), update: s("update.update"), checking: s("update.checking"), updating: s("update.updating"), noSource: s("update.noSource"),
    busy: (n) => sp("restart.busy", { n }), forceRestart: s("restart.force"),
    startFailed: s("err.startFailed"), daemonMissing: s("err.daemonMissing"), timeout: s("err.timeout"), stopFailed: s("err.stopFailed"), cliMissing: s("err.cliMissing"),
    errorHint: s("err.engine"), restart: s("menu.restart"), actionFailed: s("err.action"),
    rows: { chrome: s("usage.browser"), daemon: s("usage.engine"), app: s("usage.app") }, cols: [s("usage.memory"), "CPU"],
    usageOff: s("usage.off"), usageLabel: s("usage.label"), myWindow: s("panel.myWindow"), giveShort: s("bar.give"), warnMemory: s("warn.memory"), warnCpu: s("warn.cpu"),
  };
}

let T = makeT("en");
const $ = (id) => document.getElementById(id);
const el = (tag, attrs = {}, ...kids) => {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "on") for (const [ev, fn] of Object.entries(v)) n.addEventListener(ev, fn);
    else if (v !== undefined && v !== null && v !== false) n.setAttribute(k, v === true ? "" : String(v));
  }
  for (const kid of kids.flat()) if (kid !== null && kid !== undefined) n.append(kid);
  return n;
};
const svg = (d) => {
  const s = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  s.setAttribute("viewBox", "0 0 16 16");
  s.setAttribute("aria-hidden", "true");
  s.innerHTML = d;
  return s;
};
// Hand (take over, on hover or focus), play (give back), window (no picture), × (close).
const ICON_HAND = '<path d="M5.5 8.5V4.25a1 1 0 0 1 2 0V7.5m0-4a1 1 0 0 1 2 0v4m0-3a1 1 0 0 1 2 0v4.5m0-2.5a1 1 0 0 1 2 0v3.25A4.75 4.75 0 0 1 8.75 14.5h-.6a4 4 0 0 1-3.06-1.43L2.9 10.4a1.05 1.05 0 0 1 1.5-1.45l1.1 1" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/>';
const ICON_X = '<path d="M4.5 4.5l7 7m0-7l-7 7" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>';
const ICON_WIN = '<rect x="1.5" y="2.5" width="13" height="11" rx="2" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M1.5 5.5h13" stroke="currentColor" stroke-width="1.3"/>';
const ICON_PLAY = '<path d="M5 3.4v9.2a.6.6 0 0 0 .9.5l7.3-4.6a.6.6 0 0 0 0-1L5.9 2.9a.6.6 0 0 0-.9.5z" fill="currentColor"/>';

const ui = {
  daemon: { state: "stopped" },
  settings: null,
  prewarm: false,
  autostart: false,
  pending: false,
  applying: false,
  busyRestart: null,
  error: null,
  view: "main",
  usage: null,
  usageOpen: false,
  editing: null, // spaceId whose name field is open
  onb: 0, // first-run step (1..3), 0 = done
  pictures: "show", // window pictures: show / blur / off
  dismissed: new Set(), // notes closed with ×
  pendingKeys: new Set(), // options waiting for the engine restart
  setErr: new Set(), // options whose save failed
  advancedOpen: false,
};
/** Last picture per Space (window previews, preview.rs): { url (data: URL), at (ms), tall }. */
const shots = new Map();
/** Profiles = names (`profiles.list`: id, role, isDefault). */
let profiles = [];
let spaces = null;
let info = {};

function host(url) {
  try {
    const u = new URL(url);
    return u.protocol.startsWith("http") ? u.host : u.protocol.replace(":", "");
  } catch {
    return "";
  }
}

// ---------------------------------------------------------------- names

const roleOf = (profileId) => profiles.find((p) => p.id === profileId)?.role || "";

/**
 * Card names: the person's name for the window → the profile's name → the agent's task name. Repeats get a
 * number in list order ("Operator", "Operator 2").
 */
function cardNames(list) {
  const seen = new Map();
  const out = new Map();
  for (const sp of list) {
    // a window the person opened shows "My window", not its internal name ("user")
    const base = sp.label || roleOf(sp.profileId) || (sp.createdBy === "user" ? T.myWindow : sp.name) || `#${sp.id}`;
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    out.set(sp.id, n === 1 ? base : `${base} ${n}`);
  }
  return out;
}

// ---------------------------------------------------------------- list (v2: one column, the person's turn on top)

/** running = agent in control; turn = the agent handed its window to the person and waits; manual = the person; idle = neither. */
function stateOf(sp) {
  if (sp.ownership === "agent" && sp.createdBy === "agent") return "running";
  // the agent handed its window to the person and waits: the person's turn
  if (sp.ownership === "agentDelegatedToUser" && sp.createdBy === "agent") return "turn";
  if (sp.ownership === "agentDelegatedToUser" || sp.createdBy === "user") return "manual";
  return "idle";
}
const ORDER = { turn: 0, running: 1, manual: 2, idle: 3 };
const STATE_WORD = { running: "state.running", turn: "state.turn", manual: "state.manual", idle: "state.done" };

function frontTab(sp) {
  return sp.tabs?.find((t) => t.targetId === (sp.realActiveTargetId ?? sp.activeTargetId)) ?? sp.tabs?.[0];
}

/** Header: the engine as one dot; words only when something is wrong (off, starting, stopping, error). */
function renderStatus() {
  const st = ui.daemon.state;
  const n = st === "running" ? (spaces ?? []).length : 0;
  const box = $("status");
  box.dataset.state = st;
  $("status-word").textContent = st === "running" ? "" : T.s(`tray.${st}`);
  box.title = st === "running" ? T.countHint(n) : T.s(`tray.${st}`);
  box.setAttribute("aria-label", box.title);
}

/** Tooltip of a row: name, task, app, what it does, page (site first). */
function tooltip(sp, name) {
  const tab = frontTab(sp);
  const lines = [name];
  if (tab) lines.push(`${T.tip.page}: ${host(tab.url) || tab.title}${tab.title && host(tab.url) ? ` · ${tab.title}` : ""}`);
  if (sp.name && sp.name !== name) lines.push(`${T.tip.task}: ${sp.name}`);
  if (sp.caller) lines.push(`${T.tip.app}: ${sp.caller}`);
  if (sp.stateText) lines.push(`${T.tip.doing}: ${sp.stateText}`);
  return lines.join("\n");
}

/** Pictures: "show" (default), "blur" (clear on hover) or "off" (none taken; preview.rs opens no stream). */
const pictures = () => ui.pictures || "show";
/** A JS dialog the engine reported (`dialog.opened`), until a newer picture shows the page moved on. */
const dialogs = new Map();
/** When a running window was first seen without a picture (20 s without one = "couldn't get the screen"). */
const firstSeen = new Map();
const STALE_MS = 15_000;
const FAIL_MS = 20_000;

/** The small word on a picture: minimized / dialog / "n min ago"; empty when the picture is fresh. */
function tagOf(sp) {
  if (stateOf(sp) !== "running") return "";
  if (sp.minimized) return T.s("pv.minimized");
  if (dialogs.has(sp.id)) return T.s("pv.dialog");
  const shot = shots.get(sp.id);
  if (shot && Date.now() - shot.at > STALE_MS) return T.sp("pv.ago", { n: Math.max(1, Math.round((Date.now() - shot.at) / 60_000)) });
  return "";
}

function picture(sp, name) {
  const st = stateOf(sp);
  const mine = sp.createdBy === "user";
  const live = st === "running";
  const shot = pictures() === "off" ? null : shots.get(sp.id);
  const tab = frontTab(sp);
  const pv = el("button", {
    class: "pv",
    "data-private": (!live && shot) || undefined,
    "data-fit": shot?.tall ? "contain" : undefined,
    "aria-label": [name, host(tab?.url || ""), T.s(STATE_WORD[st])].filter(Boolean).join(", "),
    on: { click: () => invoke("show_space", { spaceId: sp.id }).catch(fail) },
  });
  if (shot && !mine) pv.append(el("img", { src: shot.url, alt: "" }));
  else if (mine || !live || pictures() === "off") pv.append(el("span", { class: "ph" }, svg(ICON_WIN)));
  else if (Date.now() - (firstSeen.get(sp.id) ?? Date.now()) > FAIL_MS) pv.append(el("span", { class: "ph" }, T.s("pv.failed")));
  else pv.dataset.loading = "";
  const tag = tagOf(sp);
  if (tag) pv.append(el("span", { class: "tag" }, tag));
  return pv;
}

function rowOf(sp, name) {
  const st = stateOf(sp);
  const mine = sp.createdBy === "user";
  const giveBtn = (kind, short) => el("button", { class: "k-btn", "data-kind": kind, "data-size": "sm", title: T.give, on: { click: (e) => (e.stopPropagation(), control("give_back", sp.id)) } }, svg(ICON_PLAY), short);
  const nameEl = ui.editing === sp.id ? field(name, (v) => invoke("rename_space", { spaceId: sp.id, label: v })) : el("span", { class: "nm", on: { dblclick: () => edit(sp.id) } }, name);
  if (st === "turn") {
    return el("div", { class: "turn", "data-space": sp.id, "data-state": st, title: tooltip(sp, name), on: { contextmenu: (e) => openCtx(e, sp) } },
      picture(sp, name),
      el("div", { class: "tx" },
        el("div", { class: "top" }, el("span", { class: "chip" }, T.s("state.turn")), nameEl),
        el("span", { class: "ask" }, sp.stateText || T.s("card.turnAsk")),
        el("div", { class: "btns" },
          giveBtn("primary", T.s("card.give")),
          el("button", { class: "k-btn", "data-kind": "soft", "data-size": "sm", on: { click: () => invoke("show_space", { spaceId: sp.id }).catch(fail) } }, T.s("card.openShort")))));
  }
  let act = null;
  if (st === "running") act = el("button", { class: "take", title: T.s("card.takeShort"), "aria-label": `${T.s("card.takeShort")}: ${name}`, on: { click: (e) => (e.stopPropagation(), control("take_over", sp.id)) } }, svg(ICON_HAND));
  else if (sp.ownership === "agentDelegatedToUser") act = el("button", { class: "take", title: T.give, "aria-label": `${T.give}: ${name}`, on: { click: (e) => (e.stopPropagation(), control("give_back", sp.id)) } }, svg(ICON_PLAY));
  const doing = !mine && sp.stateText ? el("span", {}, `· ${sp.stateText}`) : null;
  const row = el("div", { class: "row", "data-space": sp.id, "data-state": st, title: tooltip(sp, name), on: { contextmenu: (e) => openCtx(e, sp), mouseenter: () => peekLater(sp), mouseleave: hidePeek } },
    picture(sp, name),
    el("div", { class: "tx" }, nameEl, el("span", { class: "st" }, el("i", { class: "dot" }), el("b", {}, T.s(STATE_WORD[st])), doing)),
    act);
  return row;
}

/** The bigger picture after 0.5 s on a row (only for windows the agent works in: no private pictures). */
let peekTimer = 0;
function peekLater(sp) {
  hidePeek();
  if (stateOf(sp) !== "running" || pictures() === "off") return;
  peekTimer = setTimeout(() => {
    const shot = shots.get(sp.id);
    const r = $("grid").querySelector(`[data-space="${sp.id}"] .pv`)?.getBoundingClientRect();
    if (!shot || !r) return;
    const p = el("div", { class: "peek", id: "peek", "data-fit": shot.tall ? "contain" : undefined }, el("img", { src: shot.url, alt: "" }));
    $("app").append(p);
    const top = r.bottom + 4 + 188 > innerHeight - 8 ? r.top - 4 - 188 : r.bottom + 4;
    p.style.left = `${Math.max(8, Math.min(r.left, innerWidth - 308))}px`;
    p.style.top = `${Math.max(8, top)}px`;
  }, 500);
}
function hidePeek() {
  clearTimeout(peekTimer);
  $("peek")?.remove();
}

/** Inline text field for a window name; Enter or leaving saves, Escape cancels. An empty name goes back to the default. */
function field(value, save) {
  const input = el("input", { class: "edit", value, placeholder: T.namePh, maxlength: 60, spellcheck: "false", "aria-label": T.rename });
  let done = false;
  const finish = async (keep) => {
    if (done) return;
    done = true;
    ui.editing = null;
    if (keep && input.value.trim() !== value) await save(input.value.trim()).catch(fail);
    await loadSpaces();
  };
  input.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Enter") finish(true);
    if (e.key === "Escape") finish(false);
  });
  input.addEventListener("blur", () => finish(true));
  input.addEventListener("click", (e) => e.stopPropagation());
  requestAnimationFrame(() => (input.focus(), input.select()));
  return input;
}

function edit(spaceId) {
  ui.editing = spaceId;
  closeMenus();
  renderGrid();
}

/** No task window yet: what to say to the agent, and the sign-in helper. */
function emptyGuide() {
  const g = T.emptyGuide;
  return el("div", { class: "state" },
    el("span", { class: "s-title" }, g.title),
    el("span", { class: "s-text" }, g.ask),
    el("span", { class: "s-quote" }, `“${g.example}”`),
    el("button", { class: "k-btn", "data-kind": "ghost", "data-size": "sm", on: { click: () => show("login") } }, g.loginBtn));
}

/** First run (Q6): what it is → how to ask the agent → signing in is optional. Replaces opening the sign-in helper by itself. */
function onboarding() {
  const n = ui.onb;
  const btn = (kind, label, fn) => el("button", { class: "k-btn", "data-kind": kind, "data-size": "sm", on: { click: fn } }, label);
  const next = () => ((ui.onb += 1), renderGrid());
  const bar = el("div", { class: "bar", role: "img", "aria-label": T.s("onb.step", { i: n, n: 3 }) }, ...[1, 2, 3].map((i) => el("i", { "data-on": i <= n || undefined })));
  const body = {
    1: [el("h2", {}, T.s("onb.1.title")), el("p", {}, T.s("onb.1.body")),
      el("div", { class: "s-act" }, btn("ghost", T.s("onb.skip"), finishOnboarding), el("span", { class: "spacer" }), btn("primary", T.s("onb.next"), next))],
    2: [el("h2", {}, T.s("onb.2.title")), el("p", {}, T.s("onb.2.body")), el("span", { class: "quote" }, `“${T.s("onb.2.example")}”`),
      el("details", { class: "why" }, el("summary", {}, T.s("onb.2.more")), el("span", {}, T.s("onb.2.other")), el("br"), el("span", { class: "raw" }, T.s("onb.2.check")), el("span", {}, T.s("onb.2.checkMore"))),
      el("div", { class: "s-act" }, btn("ghost", T.s("onb.skip"), finishOnboarding), el("span", { class: "spacer" }), btn("primary", T.s("onb.next"), next))],
    3: [el("h2", {}, T.s("onb.3.title")), el("p", {}, T.s("onb.3.body")), el("p", { class: "s-text" }, T.s("onb.3.rules")),
      el("div", { class: "s-act" }, btn("soft", T.s("onb.openLogin"), () => (finishOnboarding(), show("login"))), el("span", { class: "spacer" }), btn("primary", T.s("onb.done"), finishOnboarding))],
  }[n];
  return el("div", { class: "steps", "aria-label": T.s("onb.title") }, bar, ...body);
}

async function finishOnboarding() {
  ui.onb = 0;
  renderGrid();
  await invoke("set_app_setting", { key: "firstRunSeen", value: true }).catch(() => {});
}

const skeleton = () => [0, 1, 2].map(() => el("div", { class: "row" }, el("span", { class: "skel", style: "width:112px;height:70px" }), el("div", { class: "tx" }, el("span", { class: "skel", style: "height:12px;width:70%" }), el("span", { class: "skel", style: "height:10px;width:40%;margin-top:4px" }))));

function renderGrid() {
  renderStatus();
  hidePeek();
  const grid = $("grid");
  const st = ui.daemon.state;
  if (st !== "running") {
    spaces = null;
    shots.clear();
    if (st === "starting" || st === "stopping") return grid.replaceChildren(...skeleton());
    if (st === "error") return grid.replaceChildren();
    if (ui.onb) return grid.replaceChildren(onboarding());
    return grid.replaceChildren(el("div", { class: "state" },
      el("span", { class: "s-title" }, T.s("engine.offTitle")),
      el("span", { class: "s-text" }, T.s("engine.offAuto")),
      el("button", { class: "k-btn", "data-kind": "soft", "data-size": "sm", on: { click: startEngine } }, T.s("engine.start"))));
  }
  if (!spaces) return grid.replaceChildren(...skeleton());
  if (!spaces.length) return grid.replaceChildren(ui.onb ? onboarding() : emptyGuide());
  const names = cardNames(spaces);
  const now = Date.now();
  for (const sp of spaces) if (stateOf(sp) === "running" && !firstSeen.has(sp.id)) firstSeen.set(sp.id, now);
  // While a name is being typed, leave that row alone (the 4 s list refresh would drop the text).
  const open = ui.editing ? grid.querySelector(`[data-space="${ui.editing}"]`) : null;
  const keep = open?.querySelector("input.edit") ? open : null;
  // Keep keyboard focus on the same control across a redraw.
  const focused = document.activeElement?.closest?.("[data-space]");
  const focusId = focused?.dataset.space;
  const focusSel = focused && document.activeElement.classList.contains("take") ? ".take" : focused && document.activeElement.classList.contains("pv") ? ".pv" : null;
  const sorted = [...spaces].sort((x, y) => ORDER[stateOf(x)] - ORDER[stateOf(y)]);
  grid.replaceChildren(...sorted.map((sp) => (keep && sp.id === ui.editing ? keep : rowOf(sp, names.get(sp.id)))));
  if (focusId && focusSel) grid.querySelector(`[data-space="${focusId}"] ${focusSel}`)?.focus();
}

async function startEngine() {
  try {
    await invoke("daemon_start");
  } catch (e) {
    ui.error = messageOf(e);
    renderNote();
  }
}

async function loadSpaces() {
  if (ui.daemon.state !== "running") return renderGrid();
  try {
    spaces = await invoke("list_spaces");
  } catch {
    $("grid").replaceChildren(el("div", { class: "state" }, el("span", { class: "s-text" }, T.listError), el("button", { class: "k-btn", "data-kind": "soft", "data-size": "sm", on: { click: loadSpaces } }, T.retry)));
    return;
  }
  renderGrid();
}

function onSpaces(list) {
  spaces = list;
  for (const id of [...shots.keys()]) if (!list.some((sp) => sp.id === id)) shots.delete(id);
  for (const id of [...firstSeen.keys()]) if (!list.some((sp) => sp.id === id && stateOf(sp) === "running")) firstSeen.delete(id);
  if (list.some((sp) => !profiles.some((p) => p.id === sp.profileId))) loadProfiles();
  if (ui.editing || document.activeElement?.matches?.("input.edit")) return renderStatus();
  renderGrid();
}

/**
 * A new picture: only that row's image changes (decoded first), so the list does not flash and keyboard focus
 * stays (preview audit ④). A row without an image yet is redrawn once.
 */
function onPreview({ spaceId, jpeg, tall }) {
  const url = `data:image/jpeg;base64,${jpeg}`;
  shots.set(spaceId, { url, at: Date.now(), tall: !!tall });
  const at = dialogs.get(spaceId);
  if (at && Date.now() - at > 5000) dialogs.delete(spaceId);
  const sp = spaces?.find((s) => s.id === spaceId);
  const box = $("grid").querySelector(`[data-space="${spaceId}"]`);
  if (!sp || !box || ui.editing === spaceId) return;
  const img = box.querySelector(".pv img");
  if (!img) return box.replaceWith(rowOf(sp, cardNames(spaces).get(spaceId)));
  const next = new Image();
  next.src = url;
  next.decode().then(() => { img.src = url; }, () => { img.src = url; }).finally(() => refreshTags());
}

/** Picture words ("1 min ago", minimized, dialog) change with time: update them in place. */
function refreshTags() {
  for (const sp of spaces ?? []) {
    const pv = $("grid").querySelector(`[data-space="${sp.id}"] .pv`);
    if (!pv) continue;
    const want = tagOf(sp);
    let tag = pv.querySelector(".tag");
    if (!want) { tag?.remove(); continue; }
    if (!tag) pv.append((tag = el("span", { class: "tag" })));
    tag.textContent = want;
  }
}

async function loadProfiles() {
  try {
    profiles = await invoke("list_profiles");
  } catch {
    profiles = [];
  }
  renderGrid();
  if (ui.view === "names") renderNames();
}

async function control(cmd, spaceId) {
  try {
    await invoke(cmd, { spaceId });
    await loadSpaces();
  } catch (e) {
    fail(e);
  }
}

/** An action failed: say it in words (no internal codes), closable, gone after 8 s (P4). */
function fail(e) {
  const raw = String(e);
  ui.errorRaw = raw;
  ui.errorAt = Date.now();
  ui.error = /window-gone|space.*(not found|closed)|-32004/i.test(raw) ? T.s("err.windowGone") : T.actionFailed;
  clearTimeout(ui.errorTimer);
  ui.errorTimer = setTimeout(() => { ui.error = null; renderNote(); }, 8000);
  renderNote();
}

// ---------------------------------------------------------------- menus

function closeMenus() {
  $("menu").hidden = true;
  $("ctx").hidden = true;
  $("btn-more").setAttribute("aria-expanded", "false");
  delete $("app").dataset.menu;
}

function place(menu, x, y) {
  menu.hidden = false;
  const r = menu.getBoundingClientRect();
  menu.style.left = `${Math.max(4, Math.min(x, innerWidth - r.width - 4))}px`;
  menu.style.top = `${Math.max(4, Math.min(y, innerHeight - r.height - 4))}px`;
}

function openMenu() {
  closeMenus();
  hidePeek();
  const r = $("btn-more").getBoundingClientRect();
  $("btn-more").setAttribute("aria-expanded", "true");
  $("app").dataset.menu = ""; // the list behind fades while the menu is open
  $("menu").hidden = false;
  place($("menu"), r.right - $("menu").getBoundingClientRect().width, r.bottom + 4);
}

function openCtx(e, sp) {
  e.preventDefault();
  closeMenus();
  hidePeek();
  const item = (label, fn) => el("button", { role: "menuitem", on: { click: () => (closeMenus(), fn()) } }, label);
  const st = stateOf(sp);
  $("ctx").replaceChildren(...[
    item(T.openWindow, () => invoke("show_space", { spaceId: sp.id }).catch(fail)),
    item(T.rename, () => edit(sp.id)),
    st === "running" ? item(T.s("card.takeShort"), () => control("take_over", sp.id)) : null,
    sp.ownership === "agentDelegatedToUser" ? item(T.give, () => control("give_back", sp.id)) : null,
  ].filter(Boolean));
  place($("ctx"), e.clientX, e.clientY);
}

/** Help and problem reports open listed addresses through the app (`open_url` keys, main.rs `LINKS`). */
const LINKS = { help: "repo", report: "newIssue", chrome: "chrome" };
const openLink = (what) => invoke("open_url", { key: LINKS[what] }).catch(fail);

const SHEETS = ["settings", "names", "login", "trust", "log", "about"];
/** Where ← goes from each sheet (names opens from Settings → Advanced). */
const BACK = { names: "settings" };

function show(view) {
  ui.view = view;
  closeMenus();
  hidePeek();
  const sheet = view !== "main";
  $("view-main").hidden = sheet;
  $("view-sheet").hidden = !sheet;
  for (const v of SHEETS) $(`sheet-${v}`).hidden = view !== v;
  // One header line: on a sheet the app header becomes "← title" (P8)
  if (sheet) $("head").dataset.sheet = "";
  else delete $("head").dataset.sheet;
  const titles = { settings: T.settings, names: T.names, login: T.login.title, trust: T.trust.title, log: T.trust.log, about: T.about };
  $("sheet-title").textContent = titles[view] || "";
  $("btn-back").setAttribute("aria-label", T.s("note.close"));
  $("view-sheet").scrollTop = 0;
  if (view === "about") renderFacts();
  if (view === "names") loadProfiles();
  if (view === "settings") loadSettings();
  if (view === "login") loadLogin();
  if (view === "trust" || view === "log") loadTrust();
  if (sheet) requestAnimationFrame(() => $("btn-back").focus());
}

// ---------------------------------------------------------------- notes, restart

const ICON_BAD = '<circle cx="8" cy="8" r="6.3" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M8 4.8v3.6" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/><circle cx="8" cy="11" r=".9" fill="currentColor"/>';
const ICON_WARN = '<path d="M8 2.2L14.5 13.5h-13z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/><path d="M8 6.5v3" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/><circle cx="8" cy="11.4" r=".85" fill="currentColor"/>';
const ICON_EXT = '<path d="M9 3h4v4M13 3L7.5 8.5M11.5 9.5v3a1 1 0 0 1-1 1h-7a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1h3" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>';

/** The engine could not find Chrome (find.ts `CHROME_NOT_FOUND`), seen in the engine's or an action's error text. */
const chromeMissing = (text) => /CHROME_NOT_FOUND|(Google Chrome|Microsoft Edge) not found/i.test(String(text || ""));

/**
 * Notes above the list (P4, v2): one line + one action + ×, the cause folded under "Details". Internal codes
 * are never the title; the engine's own words appear only inside Details (selectable, for a problem report).
 */
function renderNote() {
  const d = ui.daemon;
  const items = [];
  const btn = (kind, label, fn, icon) => el("button", { class: "k-btn", "data-kind": kind, "data-size": "sm", on: { click: fn } }, icon ? svg(icon) : null, label);
  const add = (id, tone, icon, title, action, why, raw, onClose) => {
    if (ui.dismissed.has(id)) return;
    const close = el("button", { class: "icon-btn", title: T.s("note.close"), "aria-label": T.s("note.close"), on: { click: () => { ui.dismissed.add(id); onClose?.(); renderNote(); } } }, svg(ICON_X));
    const details = why || raw ? el("details", { class: "why" }, el("summary", {}, T.s("note.details")), why ? el("span", {}, why) : null, raw ? el("span", { class: "raw" }, raw) : null) : null;
    items.push(el("div", { "data-note": id }, el("div", { class: "alert", "data-tone": tone, role: tone === "bad" ? "alert" : "status" }, svg(icon), el("span", { class: "a-title" }, title), action, close), details));
  };
  if (ui.busyRestart) add(`busy`, "warn", ICON_WARN, T.busy(ui.busyRestart), btn("danger", T.forceRestart, () => doRestart(true)), "", "", () => { ui.busyRestart = null; ui.dismissed.delete("busy"); });
  const chrome = chromeMissing(d.detail) || chromeMissing(ui.errorRaw);
  if (chrome) add("chrome", "bad", ICON_BAD, T.s("chrome.missing"), btn("primary", T.s("chrome.get"), () => openLink("chrome"), ICON_EXT), T.s("chrome.why"), "");
  else if (d.state === "error") add(`engine:${d.detail || ""}`, "bad", ICON_BAD, T.s("engine.error"), btn("primary", T.s("engine.restartShort"), () => doRestart(false)), "", d.detail || "");
  if (ui.error && !chrome) add(`error:${ui.error}:${ui.errorAt || 0}`, "bad", ICON_BAD, ui.error, null, "", "", () => { ui.error = null; });
  const warn = new Set(d.state === "running" ? ui.usage?.warnings ?? [] : []);
  if (warn.size) {
    const key = `usage:${[...warn].sort().join(",")}`;
    const why = [warn.has("memory") ? T.warnMemory : null, warn.has("cpu") ? T.warnCpu : null].filter(Boolean).join(" ");
    add(key, "warn", ICON_WARN, T.s(warn.has("memory") ? "warn.memoryShort" : "warn.cpuShort"), null, why, "");
  }
  // keep a Details box open across a redraw
  const opened = new Set([...$("alerts").querySelectorAll("[data-note] details[open]")].map((x) => x.closest("[data-note]").dataset.note));
  for (const it of items) if (opened.has(it.dataset.note)) it.querySelector("details")?.setAttribute("open", "");
  $("alerts").replaceChildren(...items);
}

function messageOf(e) {
  const m = String(e);
  ui.errorRaw = m;
  if (m.includes("daemon-missing")) return T.daemonMissing;
  if (m.includes("start-timeout")) return T.timeout;
  if (m.includes("cli-missing")) return T.cliMissing;
  return T.startFailed;
}

/** Engine restart from the menu (asks again when tasks are open), or to apply options when none are (said in the header). */
async function doRestart(force, quiet = false) {
  ui.error = null;
  ui.busyRestart = null;
  ui.dismissed.delete("busy");
  if (!quiet) show("main");
  try {
    const r = await invoke("daemon_restart", { force });
    if (r.stop?.busy) ui.busyRestart = quiet ? null : r.stop.busy;
    else if (!r.stop?.stopped) { ui.errorRaw = String(r.stop?.message || ""); ui.error = T.stopFailed; }
    else { ui.pending = false; ui.pendingKeys.clear(); }
  } catch (e) {
    ui.error = messageOf(e);
  }
  ui.errorAt = Date.now();
  ui.applying = false;
  renderNote();
  renderPending();
  loadSpaces();
}

// ---------------------------------------------------------------- usage (⋯ menu, first line; G1)

function fmtBytes(b) {
  if (b >= 1024 ** 3) return `${(b / 1024 ** 3).toFixed(1)} GB`;
  return `${Math.round(b / 1024 ** 2)} MB`;
}
const fmtCpu = (p) => (p == null ? "–" : `${p.toFixed(p < 10 ? 1 : 0)}%`);

/** Browser (our Chrome and its children) + engine + this app; the person's usual Chrome is never counted. */
function renderUsage() {
  const b = $("usage");
  const u = ui.usage;
  const table = $("usage-table");
  b.removeAttribute("data-warn");
  if (ui.daemon.state !== "running" || !u) {
    $("usage-sum").textContent = `${T.usageLabel} –`;
    b.title = ui.daemon.state === "running" ? "" : T.usageOff;
    b.disabled = true;
    table.hidden = true;
    b.setAttribute("aria-expanded", "false");
    renderNote();
    return;
  }
  b.disabled = false;
  const groups = [["chrome", u.chrome], ["daemon", u.daemon], ["app", u.app ?? { memoryBytes: 0, cpuPercent: 0 }]];
  const mem = groups.reduce((a, [, g]) => a + g.memoryBytes, 0);
  const cpu = groups.some(([, g]) => g.cpuPercent == null) ? null : groups.reduce((a, [, g]) => a + g.cpuPercent, 0);
  $("usage-sum").textContent = `${T.usageLabel} ${fmtBytes(mem)} · CPU ${fmtCpu(cpu)}`;
  const warn = new Set(u.warnings);
  const msgs = [warn.has("memory") ? T.warnMemory : null, warn.has("cpu") ? T.warnCpu : null].filter(Boolean);
  if (msgs.length) b.dataset.warn = "";
  b.title = msgs.join("\n");
  table.hidden = !ui.usageOpen;
  b.setAttribute("aria-expanded", String(ui.usageOpen));
  table.replaceChildren(
    el("tr", {}, el("th"), el("th", {}, T.cols[0]), el("th", {}, T.cols[1])),
    ...groups.map(([k, g]) => el("tr", {}, el("td", {}, T.rows[k]), el("td", {}, fmtBytes(g.memoryBytes)), el("td", {}, fmtCpu(g.cpuPercent)))),
  );
  // a new or ended warning shows (or clears) its note
  const key = [...warn].sort().join(",");
  if (key !== ui.usageWarnKey) {
    ui.usageWarnKey = key;
    renderNote();
  }
}

// ---------------------------------------------------------------- settings settings

async function loadSettings() {
  try {
    ui.settings = await invoke("get_settings");
    const app = await invoke("get_app_settings").catch(() => ({}));
    ui.prewarm = app.prewarm === true;
    ui.pictures = app.picturesOff === true ? "off" : app.picturesBlur === true ? "blur" : "show";
    ui.autostart = await invoke("get_autostart").catch(() => false);
    ui.barChat = await invoke("bar_chat").catch(() => null);
  } catch (e) {
    ui.settings = ui.settings || { keys: [], saved: {} };
    ui.setErr.add("*");
  }
  renderSettings();
  renderPending();
}

/** Keys fixed by an environment variable (main.rs `get_settings` → `locked`): the switch would do nothing. */
const lockedKeys = () => new Set(ui.settings?.locked || []);

/**
 * A changed engine option applies when the engine next starts. With no task window open the engine restarts
 * right away and the header says so ("Applying…"); with windows open the sheet says it waits, and the changed
 * rows carry a dot. A failed save is said on the row and the control goes back.
 */
async function setOption(key, value) {
  const def = ui.settings.keys.find((k) => k.key === key).default;
  try {
    ui.settings.saved = await invoke("set_setting", { key, value: value === def ? null : value });
    ui.setErr.delete(key);
    ui.pendingKeys.add(key);
  } catch {
    ui.setErr.add(key);
  }
  renderSettings();
  if (!ui.setErr.has(key)) await scheduleApply();
}

async function scheduleApply() {
  if (ui.daemon.state !== "running") return;
  ui.pending = true;
  renderPending();
  await applyIfIdle();
}

async function applyIfIdle() {
  const open = ui.daemon.status?.spaces ?? spaces?.length ?? 0;
  if (!ui.pending || ui.applying || ui.daemon.state !== "running" || open > 0) return;
  ui.applying = true;
  renderPending();
  await doRestart(false, true);
}

function renderPending() {
  const pend = $("pending-note");
  pend.hidden = !(ui.pending && ui.daemon.state === "running");
  pend.textContent = ui.applying ? T.applying : T.pendingBusy;
  if (ui.view === "settings" && ui.settings) for (const r of $("settings").querySelectorAll(".set-row[data-key]")) r.querySelector(".pend")?.toggleAttribute("hidden", !(ui.pending && ui.pendingKeys.has(r.dataset.key)));
}

/** A plain row (other sheets). */
function row(label, hint, control) {
  return el("div", { class: "k-row" }, el("span", { class: "grow" }, el("span", { class: "title" }, label), hint ? el("span", { class: "sub" }, hint) : null), control);
}

/**
 * A settings row: the whole row toggles a switch (S-Q1), one hint line at most, "?" shows one more paragraph
 * (`<key>.more`), a tag for experimental / developer options, a dot while it waits for the engine restart.
 */
function setRow({ key, label, hint, more, tag, control, toggle, locked }) {
  const err = ui.setErr.has(key);
  const moreId = more ? `more-${key}` : undefined;
  const q = more ? el("button", { class: "qbtn", "aria-expanded": "false", "aria-controls": moreId, title: T.s("note.details"), "aria-label": `${T.s("note.details")}: ${label}`, on: { click: (e) => {
    e.stopPropagation();
    const box = $(moreId);
    box.hidden = !box.hidden;
    e.currentTarget.setAttribute("aria-expanded", String(!box.hidden));
  } } }, "?") : null;
  const sub = locked ? T.s("set.locked") : err ? T.s("set.saveFailed") : hint;
  const r = el("div", { class: "k-row set-row", "data-key": key, "data-press": toggle && !locked ? "" : undefined, "data-locked": locked || undefined, on: toggle && !locked ? { click: (e) => { if (!e.target.closest("button, select")) toggle(); } } : {} },
    el("span", { class: "grow" },
      el("span", { class: "title" }, label, tag ? el("span", { class: "tag" }, tag) : null, q, el("i", { class: "pend", hidden: !(ui.pending && ui.pendingKeys.has(key)) })),
      sub ? el("span", { class: `sub${err ? " err" : ""}`, id: `sub-${key}` }, sub) : null,
      more ? el("span", { class: "set-more", id: moreId, hidden: true }, more) : null),
    control);
  control?.setAttribute?.("aria-describedby", sub ? `sub-${key}` : "");
  return r;
}

function sw(on, label, click) {
  return el("button", { class: "k-switch", role: "switch", "aria-checked": String(on), "aria-label": label, on: { click: (e) => (e.stopPropagation(), click()) } }, el("span"));
}

/** Choice of a few values as a radio group (arrow keys move, S10). */
function seg(label, values, names, cur, pick) {
  const group = el("span", { class: "seg", role: "radiogroup", "aria-label": label });
  const buttons = values.map((v) => el("button", { role: "radio", "aria-checked": String(cur === v), "aria-pressed": String(cur === v), tabindex: cur === v ? "0" : "-1", on: { click: (e) => (e.stopPropagation(), pick(v)) } }, names[v]));
  group.addEventListener("keydown", (e) => {
    const i = values.indexOf(cur);
    const d = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
    if (!d) return;
    e.preventDefault();
    pick(values[(i + d + values.length) % values.length]);
  });
  group.append(...buttons);
  return group;
}

/** Language menu: "System" and each language by its own name. Kept by "Restore defaults". */
function langPicker(cur) {
  const sel = el("select", { class: "pick", "aria-label": T.lang[0], on: { change: async (e) => {
    const v = e.target.value;
    try {
      ui.settings.saved = await invoke("set_setting", { key: "WWT_UI_LANG", value: v === "auto" ? null : v });
      ui.setErr.delete("WWT_UI_LANG");
    } catch {
      ui.setErr.add("WWT_UI_LANG");
      return renderSettings();
    }
    await applyLang();
    ui.pendingKeys.add("WWT_UI_LANG");
    renderSettings();
    renderGrid();
    renderUsage();
    renderNote();
    await scheduleApply();
  } } });
  sel.append(el("option", { value: "auto" }, T.lang[2]));
  for (const l of I18N.langs) sel.append(el("option", { value: l }, (I18N.strings[l] || {})._name || l));
  sel.value = cur || "auto";
  return sel;
}

/** Window pictures: show / blur / off (app settings `picturesBlur`, `picturesOff`; preview.rs reads `picturesOff`). */
async function setPictures(v) {
  try {
    await invoke("set_app_setting", { key: "picturesOff", value: v === "off" });
    await invoke("set_app_setting", { key: "picturesBlur", value: v === "blur" });
    ui.pictures = v;
    ui.setErr.delete("pictures");
  } catch {
    ui.setErr.add("pictures");
  }
  applyPictures();
  renderSettings();
  renderGrid();
}
function applyPictures() {
  $("app").dataset.pictures = pictures();
}

const more = (k) => { const v = T.s(`${k}.more`); return v === `${k}.more` ? "" : v; };

function renderSettings() {
  const { keys, saved } = ui.settings;
  const locked = lockedKeys();
  const byKey = new Map(keys.map((k) => [k.key, k]));
  const opt = (key, extra = {}) => {
    const k = byKey.get(key);
    if (!k) return null;
    const [label, hint, names] = T.opts[key];
    const cur = saved[key] ?? k.default;
    const flip = () => setOption(key, cur === "1" ? "0" : "1");
    const control = names ? seg(label, k.values, names, cur, (v) => setOption(key, v)) : sw(cur === "1", label, flip);
    return setRow({ key, label, hint, more: more(`set.${T.optKey[key]}`), control, toggle: names ? null : flip, locked: locked.has(key), ...extra });
  };
  const section = (label) => el("div", { class: "k-section" }, el("span", { class: "label" }, label));
  const picNames = { show: T.s("set.pictures.show"), blur: T.s("set.pictures.blur"), off: T.s("set.pictures.off") };
  const advanced = [
    opt("WWT_STALL_HANDOFF"),
    opt("WWT_USER_TABS"),
    opt("WWT_WHEEL_MODE"),
    opt("WWT_COWORK", { tag: T.s("tag.experimental") }),
    opt("WWT_ISOLATE_PROBES", { tag: T.s("tag.developer") }),
    el("button", { class: "k-row set-row", "data-press": "", on: { click: () => show("names") } }, el("span", { class: "grow" }, el("span", { class: "title" }, T.s("set.names"))), el("span", { "aria-hidden": "true" }, "›")),
  ].filter(Boolean);
  const fold = el("details", { class: "fold", id: "settings-advanced" }, el("summary", {}, svg('<path d="M6 4l4 4-4 4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>'), T.s("sec.experimental")), ...advanced);
  if (ui.advancedOpen) fold.open = true;
  fold.addEventListener("toggle", () => (ui.advancedOpen = fold.open));
  $("settings").replaceChildren(
    ...(ui.setErr.has("*") ? [el("div", { class: "alert-line" }, T.s("set.loadFailed"))] : []),
    section(T.sections.general),
    setRow({ key: "WWT_UI_LANG", label: T.lang[0], hint: "", control: langPicker(saved.WWT_UI_LANG), locked: locked.has("WWT_UI_LANG") }),
    setRow({ key: "autostart", label: T.autostart[0], hint: T.autostart[1], control: sw(ui.autostart, T.autostart[0], toggleAutostart), toggle: toggleAutostart }),
    setRow({ key: "prewarm", label: T.prewarm[0], hint: T.prewarm[1], control: sw(ui.prewarm, T.prewarm[0], togglePrewarm), toggle: togglePrewarm }),
    section(T.s("sec.windows")),
    opt("WWT_SHOW_WINDOW"),
    opt("WWT_TAB_GROUPS"),
    opt("WWT_UI_GRID"),
    setRow({ key: "pictures", label: T.s("set.pictures"), hint: T.s("set.pictures.hint"), control: seg(T.s("set.pictures"), ["show", "blur", "off"], picNames, pictures(), setPictures) }),
    ...barChatRows(),
    fold,
  );
  renderDefaults();
}

/**
 * How the floating bar shows the agent's talk (apps/menubar/src/bar/chat.rs): the message card or the vanishing
 * chat (an option for now), and for the vanishing chat its ground, how fast lines go and the pointer making it darker.
 * The bar's own ground slider saves the same value (`bar:chat` tells the panel).
 */
function barChatRows() {
  const c = ui.barChat;
  if (!c) return [];
  const locked = new Set(c.locked || []);
  const set = async (key, value) => {
    try {
      ui.barChat = await invoke("set_bar_chat", { key, value });
      ui.setErr.delete(key);
    } catch {
      ui.setErr.add(key);
    }
    renderSettings();
  };
  const names = (k, vs) => Object.fromEntries(vs.map((v) => [v, T.s(`set.${k}.${v}`)]));
  const rows = [setRow({ key: "barChat", label: T.s("set.barChat"), hint: T.s("set.barChat.hint"), locked: locked.has("barChat"),
    control: seg(T.s("set.barChat"), ["card", "overlay", "off"], names("barChat", ["card", "overlay", "off"]), c.style, (v) => set("barChat", v)) })];
  // approval options, off until chosen; they work with either message area
  for (const [key, on] of [["barConfirm", c.confirm], ["barPopups", c.popups], ["barWaiting", c.waiting]]) {
    const flip = () => set(key, on ? "0" : "1");
    rows.push(setRow({ key, label: T.s(`set.${key}`), hint: T.s(`set.${key}.hint`), locked: locked.has(key), control: sw(!!on, T.s(`set.${key}`), flip), toggle: flip }));
  }
  if (c.style !== "overlay") return rows;
  const range = el("span", { class: "range" },
    el("input", { type: "range", min: "0", max: "100", step: "10", value: String(c.ground), "aria-label": T.s("set.barChatGround"), on: {
      input: (e) => (e.currentTarget.nextSibling.textContent = `${e.currentTarget.value} %`),
      change: (e) => set("barChatGround", Number(e.currentTarget.value)),
      click: (e) => e.stopPropagation(),
    } }),
    el("span", { class: "range-v" }, `${c.ground} %`));
  const flip = () => set("barChatHover", c.hover ? "0" : "1");
  rows.push(
    setRow({ key: "barChatGround", label: T.s("set.barChatGround"), hint: T.s("set.barChatGround.hint"), locked: locked.has("barChatGround"), control: range }),
    setRow({ key: "barChatFade", label: T.s("set.barChatFade"), hint: T.s("set.barChatFade.hint"), locked: locked.has("barChatFade"),
      control: seg(T.s("set.barChatFade"), ["off", "short", "normal", "long"], names("barChatFade", ["off", "short", "normal", "long"]), c.fade, (v) => set("barChatFade", v)) }),
    setRow({ key: "barChatHover", label: T.s("set.barChatHover"), hint: T.s("set.barChatHover.hint"), locked: locked.has("barChatHover"), control: sw(c.hover, T.s("set.barChatHover"), flip), toggle: flip }),
  );
  return rows;
}

async function toggleAutostart() {
  try {
    ui.autostart = await invoke("set_autostart", { on: !ui.autostart });
    ui.setErr.delete("autostart");
  } catch {
    ui.setErr.add("autostart");
  }
  renderSettings();
}

async function togglePrewarm() {
  try {
    await invoke("set_app_setting", { key: "prewarm", value: !ui.prewarm });
    ui.prewarm = !ui.prewarm;
    ui.setErr.delete("prewarm");
  } catch {
    ui.setErr.add("prewarm");
  }
  renderSettings();
}

/**
 * "Restore defaults…" (S-Q4): a link at the bottom; shows what changes and asks; the language stays; for 5 s
 * "Undo" puts the previous values back.
 */
function renderDefaults() {
  const box = $("defaults");
  const saved = ui.settings?.saved || {};
  const changed = Object.keys(saved).filter((k) => k !== "WWT_UI_LANG" && T.opts[k]);
  if (ui.undo) {
    box.replaceChildren(el("span", {}, T.s("defaults.done")), " ", el("button", { class: "link", on: { click: undoDefaults } }, T.s("defaults.undo")));
    return;
  }
  if (!changed.length) return box.replaceChildren();
  if (!ui.defaultsAsk) {
    box.replaceChildren(el("button", { class: "link", on: { click: () => ((ui.defaultsAsk = true), renderDefaults()) } }, T.s("defaults.link")));
    return;
  }
  box.replaceChildren(
    el("span", {}, T.s("defaults.ask")),
    el("ul", {}, ...changed.map((k) => el("li", {}, T.opts[k][0]))),
    el("div", { class: "actions" },
      el("button", { class: "k-btn", "data-kind": "primary", "data-size": "sm", on: { click: () => restoreDefaults(changed) } }, T.s("defaults.apply")),
      el("button", { class: "k-btn", "data-kind": "ghost", "data-size": "sm", on: { click: () => ((ui.defaultsAsk = false), renderDefaults()) } }, T.s("defaults.cancel"))));
}

async function restoreDefaults(keys) {
  const before = Object.fromEntries(keys.map((k) => [k, ui.settings.saved[k]]));
  ui.defaultsAsk = false;
  try {
    for (const k of keys) {
      ui.settings.saved = await invoke("set_setting", { key: k, value: null });
      ui.pendingKeys.add(k);
    }
  } catch {
    ui.setErr.add(keys[0]);
  }
  clearTimeout(ui.undoTimer);
  ui.undo = before;
  ui.undoTimer = setTimeout(async () => {
    ui.undo = null;
    if (ui.view === "settings") renderSettings();
    await scheduleApply();
  }, 5000);
  renderSettings();
}

async function undoDefaults() {
  const back = ui.undo;
  clearTimeout(ui.undoTimer);
  ui.undo = null;
  try {
    for (const [k, v] of Object.entries(back || {})) ui.settings.saved = await invoke("set_setting", { key: k, value: v });
  } catch {
    ui.setErr.add("*");
  }
  renderSettings();
}

// ---------------------------------------------------------------- names (profiles)

function renderNames() {
  $("names").replaceChildren(
    ...profiles.map((p) => {
      const name = p.role || "";
      const label = el("span", { class: "grow" }, el("span", { class: "title" }, name || T.noName));
      const rename = el("button", { class: "k-btn", "data-kind": "ghost", "data-size": "sm", on: { click: () => {
        const input = el("input", { class: "edit", value: name, maxlength: 24, spellcheck: "false" });
        let done = false;
        const save = async (keep) => {
          if (done) return;
          done = true;
          if (keep && input.value.trim() !== name) await invoke("set_role", { id: p.id, role: input.value.trim() }).catch(fail);
          loadProfiles();
        };
        input.addEventListener("keydown", (e) => { e.stopPropagation(); if (e.key === "Enter") save(true); if (e.key === "Escape") save(false); });
        input.addEventListener("blur", () => save(true));
        label.replaceChildren(input);
        input.focus();
      } } }, T.change);
      const remove = name ? el("button", { class: "k-btn", "data-kind": "ghost", "data-size": "sm", title: T.removeHint, on: { click: async () => { await invoke("set_role", { id: p.id, role: "" }).catch(fail); loadProfiles(); } } }, T.remove) : null;
      return el("div", { class: "k-row" }, label, rename, remove);
    }),
  );
}

/** A hint with "?" that shows `<key>.more` (bundle 3 copy: short line first, the rest on request). */
function hintMore(box, text, moreText) {
  box.replaceChildren(text);
  if (!moreText) return;
  const extra = el("span", { class: "set-more", hidden: true }, moreText);
  box.append(" ", el("button", { class: "qbtn", "aria-expanded": "false", title: T.s("note.details"), "aria-label": T.s("note.details"), on: { click: (e) => {
    extra.hidden = !extra.hidden;
    e.currentTarget.setAttribute("aria-expanded", String(!extra.hidden));
  } } }, "?"), extra);
}

// ---------------------------------------------------------------- sign-in helper

/**
 * Sign-in helper (same steps as `btwin setup`): name (only when there are several) →
 * "Sign in to Chrome with Google" (optional) → the person's own sites (only those they added, with their
 * dates; "check again" after a long time; × removes one) and "Add another address" → "Open" opens their
 * pages as tabs of one window the person controls → the person signs in there if they want and marks the
 * sites they signed in to → "Done" dates those marks. No list of named sites is offered. A mark is only the
 * person's word and shows as "Marked": nothing is checked in the browser; no cookies, passwords or tokens
 * are read, kept or typed; nothing is fetched (closed networks work the same).
 */
const login = { phase: "pick", profileId: "", picked: new Set(), custom: [], opened: [], finished: new Set(), entries: {}, marks: {}, recheckDays: 30, error: "" };

async function loadLogin() {
  login.error = "";
  try {
    const r = await invoke("login_sites");
    login.entries = r.entries || {};
    login.marks = r.marks || {};
    login.recheckDays = r.recheckDays || 30;
  } catch (e) {
    login.error = `${T.actionFailed} (${String(e)})`;
  }
  if (!login.profileId || !profiles.some((p) => p.id === login.profileId)) login.profileId = (profiles.find((p) => p.isDefault) || profiles[0] || {}).id || "";
  renderLogin();
}

const hostOf = (u) => { if (String(u).startsWith("chrome://")) return u; try { return new URL(u).host; } catch { return u; } };
const keyOf = (u) => { try { return new URL(u).origin; } catch { return u; } };
const ACCOUNT = "chrome";
const loginName = (key) => T.login.site(key) || hostOf(key);
const lt = (k, vars) => T.s(`login.${k}`, vars);
const isAddress = (key) => /^https?:\/\//.test(key);
/** A date as the person reads it, in the panel's language (no time). */
const loginDate = (iso) => { const d = new Date(iso || ""); if (Number.isNaN(d.getTime())) return ""; try { return d.toLocaleDateString(ui.lang || undefined, { year: "numeric", month: "numeric", day: "numeric" }); } catch { return d.toISOString().slice(0, 10); } };
/** What "Open" sends for a site: its page for an address, else its key (`chrome`). */
const openItem = (s) => (isAddress(s.key) ? s.url : s.key);

function loginSub(e) {
  const parts = [];
  if (isAddress(e.key) && hostOf(e.url) !== loginName(e.key)) parts.push(hostOf(e.url));
  parts.push(e.openedAt ? lt("lastOpened", { date: loginDate(e.openedAt) }) : lt("neverOpened"));
  if (e.doneAt) parts.push(lt("lastDone", { date: loginDate(e.doneAt) }));
  return parts.join(" · ");
}

function renderLogin() {
  const pick = login.phase === "pick";
  const saved = (login.entries[login.profileId] || []).filter((e) => e.key !== ACCOUNT);
  const accountEntry = (login.entries[login.profileId] || []).find((e) => e.key === ACCOUNT);
  if (pick) hintMore($("login-hint"), `${T.login.intro} ${T.login.privacy}`, [more("login.intro"), more("login.privacy")].filter(Boolean).join(" "));
  else $("login-hint").textContent = T.login.opened;
  const note = $("login-note");
  note.hidden = !login.error;
  note.dataset.tone = "bad";
  note.textContent = login.error;
  // name: only when there is more than one
  const named = profiles.length > 1 && pick;
  $("login-name").replaceChildren(...(named ? [row(T.login.name, "", (() => {
    const sel = el("select", { class: "pick", "aria-label": T.login.name, on: { change: (e) => { login.profileId = e.target.value; login.picked = new Set(); renderLogin(); } } });
    for (const p of profiles) sel.append(el("option", { value: p.id }, p.role || T.noName));
    sel.value = login.profileId;
    return sel;
  })())] : []));
  // "Marked": the person's own word (nothing checks the browser), so it never says "signed in"
  const badges = (e) => [
    e?.doneAt ? el("span", { class: "badge", "data-tone": "manual", title: lt("markedTip") }, T.login.marked) : null,
    e?.recheck ? el("span", { class: "badge", "data-tone": "warn", title: lt("recheckTip", { n: login.recheckDays }) }, lt("recheck")) : null,
  ];
  // the Chrome profile's Google account: optional first step, off by default; turning it on shows the warning
  const acc = login.picked.has(ACCOUNT);
  $("login-account").replaceChildren(...(pick ? [
    el("div", { class: "k-row" }, el("span", { class: "grow" }, el("span", { class: "title" }, T.login.account.sw, ...badges(accountEntry)), (() => { const b = el("span", { class: "sub" }); hintMore(b, T.login.account.info, more("login.account.info")); return b; })()), sw(acc, T.login.account.sw, () => { acc ? login.picked.delete(ACCOUNT) : login.picked.add(ACCOUNT); renderLogin(); })),
    ...(acc ? [el("div", { class: "note", "data-tone": "warn", id: "login-account-warn" }, T.login.account.warn)] : []),
  ] : []));
  const toggle = (set, key) => () => { set.has(key) ? set.delete(key) : set.add(key); renderLogin(); };
  if (pick) {
    // only the sites the person added (kept, then added now), each with its dates; none listed before that
    const pending = login.custom.filter((c) => !saved.some((e) => e.key === c.key));
    const all = [...pending.map((c) => ({ ...c, recheck: false })), ...saved];
    $("login-sites-head").hidden = !all.length;
    $("login-sites-label").textContent = lt("yours");
    $("login-sites-count").textContent = all.length ? String(all.length) : "";
    const forget = (e) => el("button", { class: "icon-btn", title: lt("forget"), "aria-label": `${lt("forget")}: ${loginName(e.key)}`, on: { click: () => forgetLogin(e) } }, svg(ICON_X));
    $("login-sites").replaceChildren(...(all.length ? all.map((e) =>
      el("div", { class: "k-row", "data-key": e.key },
        el("span", { class: "grow" }, el("span", { class: "title" }, loginName(e.key), ...badges(e)), el("span", { class: "sub" }, loginSub(e))),
        forget(e), sw(login.picked.has(e.key), loginName(e.key), toggle(login.picked, e.key))))
      : []));
    $("login-add-label").textContent = lt("addLabel");
    $("new-site").placeholder = T.login.addPh;
    $("login-offline").textContent = lt("offline");
  } else {
    $("login-sites-head").hidden = false;
    $("login-sites-label").textContent = lt("markLabel");
    $("login-sites-count").textContent = "";
    $("login-sites").replaceChildren(...login.opened.map((s) =>
      el("div", { class: "k-row" }, el("span", { class: "grow" }, el("span", { class: "title" }, loginName(s.key)), el("span", { class: "sub" }, hostOf(s.url))),
        sw(login.finished.has(s.key), loginName(s.key), toggle(login.finished, s.key)))));
  }
  $("login-add").hidden = !pick;
  const n = login.picked.size;
  $("btn-login-go").textContent = pick ? (n ? `${T.login.open} (${n})` : T.login.open) : T.login.done;
  $("btn-login-go").disabled = pick && n === 0;
  $("btn-login-later").textContent = T.login.later;
}

function addLoginSite(e) {
  e.preventDefault();
  const v = $("new-site").value.trim();
  if (!v) return;
  let u;
  try {
    // no scheme → https:// ("intranet:8080" is a host and port, "javascript:" is a scheme)
    u = new URL(/^[a-z][a-z0-9+.-]*:(?!\d)/i.test(v) ? v : `https://${v}`);
  } catch {
    u = null;
  }
  if (!u || !/^https?:$/.test(u.protocol) || u.username || u.password || !u.hostname) {
    login.error = T.login.badUrl;
    return renderLogin();
  }
  login.error = "";
  const key = u.origin;
  const at = login.custom.findIndex((c) => c.key === key);
  if (at >= 0) login.custom.splice(at, 1);
  login.custom.unshift({ key, url: u.href });
  // a site kept before: use the new page for this open
  const kept = (login.entries[login.profileId] || []).find((x) => x.key === key);
  if (kept) kept.url = u.href;
  login.picked.add(key);
  $("new-site").value = "";
  renderLogin();
}

async function forgetLogin(e) {
  login.picked.delete(e.key);
  login.custom = login.custom.filter((c) => c.key !== e.key);
  if (!(login.entries[login.profileId] || []).some((x) => x.key === e.key)) return renderLogin();
  try {
    const r = await invoke("login_forget", { profileId: login.profileId || null, keys: [e.key] });
    login.entries[login.profileId] = r.entries || [];
  } catch (err) {
    login.error = `${T.actionFailed} (${String(err)})`;
  }
  renderLogin();
}

async function loginGo() {
  login.error = "";
  if (login.phase === "pick") {
    if (!login.picked.size) return;
    const known = [...login.custom, ...(login.entries[login.profileId] || [])];
    const sites = [...login.picked].map((k) => { const s = known.find((x) => x.key === k); return s ? openItem(s) : k; });
    try {
      const r = await invoke("login_open", { profileId: login.profileId || null, sites });
      login.profileId = r.profileId;
      login.opened = r.opened;
      login.finished = new Set();
      login.phase = "mark";
    } catch (e) {
      login.error = `${T.actionFailed} (${String(e)})`;
    }
    return renderLogin();
  }
  // "Done": only the sites the person marked now get a new date; the others keep theirs.
  if (login.finished.size) {
    try {
      await invoke("login_mark", { profileId: login.profileId || null, keys: [...login.finished], done: true });
    } catch (e) {
      login.error = `${T.actionFailed} (${String(e)})`;
      return renderLogin();
    }
  }
  await finishLogin();
}

async function finishLogin() {
  Object.assign(login, { phase: "pick", picked: new Set(), custom: [], opened: [], finished: new Set() });
  await invoke("set_app_setting", { key: "loginHelperSeen", value: true }).catch(() => {});
  show("main");
}

// ---------------------------------------------------------------- about

function renderFacts() {
  const s = ui.daemon.status;
  const chrome = s?.chrome?.length ? [...new Set(s.chrome.map((c) => c.version))].join(", ") : "—";
  const rows = [
    [T.app, info.appVersion ?? ""],
    [T.cliV, info.cliVersion ?? "—"],
    [T.daemonV, s?.version ?? "—"],
    [T.chrome, chrome],
    [T.data, info.dataRoot ?? ""],
  ];
  $("facts").replaceChildren(...rows.flatMap(([k, v]) => [el("dt", {}, k), el("dd", { title: v, "data-selectable": true }, v)]));
}

async function doUpdate(checkOnly) {
  const note = $("update-note");
  note.hidden = false;
  note.dataset.tone = "";
  $("update-out").textContent = checkOnly ? T.checking : T.updating;
  try {
    const r = await invoke("update", { checkOnly });
    note.dataset.tone = r.code === 0 ? "ok" : "warn";
    // No update source on this PC: say what to do, not the engine's words (they name an environment variable).
    $("update-out").textContent = /no update source/i.test(r.output) ? [T.noSource, more("update.noSource")].filter(Boolean).join("\n") : r.output || String(r.code);
    $("btn-update").hidden = !(checkOnly && r.code === 0 && /Update available/i.test(r.output));
  } catch (e) {
    note.dataset.tone = "bad";
    $("update-out").textContent = String(e).includes("cli-missing") ? T.cliMissing : String(e);
  }
}

// ---------------------------------------------------------------- start

function labels() {
  $("btn-more").title = T.more;
  $("btn-more").setAttribute("aria-label", T.more);
  for (const k of ["settings", "logs", "about", "restart"]) $(`m-${k}`).textContent = T.menu[k];
  $("m-log").textContent = T.s("menu.log");
  $("m-help").textContent = T.s("menu.help");
  $("m-report").textContent = T.s("menu.report");
  $("m-update-label").textContent = T.menu.update;
  $("m-quit-label").textContent = T.menu.quit;
  $("m-quit-key").textContent = MAC ? "⌘Q" : "Ctrl+Q";
  $("btn-check").textContent = T.check;
  $("btn-update").textContent = T.update;
  $("names-hint").textContent = T.namesHint;
  $("new-name").placeholder = T.newNamePh;
  $("btn-add-name").textContent = T.addName;
  $("m-login").textContent = T.login.menu;
  $("m-trust").textContent = T.trust.menu;
  $("btn-add-site").textContent = T.login.add;
  if (ui.view === "login") renderLogin();
}

/**
 * Picks the language (Settings → General → Language, else the system's, else English), relabels the panel and
 * tells the tray. The engine (control bar, tab group titles) reads the same setting when it next starts.
 */
async function applyLang() {
  let saved;
  try {
    saved = (await invoke("get_settings")).saved?.WWT_UI_LANG;
  } catch {
    saved = undefined;
  }
  const lang = matchLang(saved) || matchLang(navigator.language) || (navigator.languages || []).map(matchLang).find(Boolean) || "en";
  T = makeT(lang);
  ui.lang = lang;
  document.documentElement.lang = lang;
  labels();
  invoke("set_ui_lang", { lang }).catch(() => {});
}

// ---------------------------------------------------------------- site rules + action log
/*
 * The person's per-site rules (allow, ask first, read only, block) and what agents did. Rules change only here or
 * with `btwin rules`; a change that loosens anything waits for Approve in the BrowserTwin Chrome window.
 */
const trust = { state: null, entries: [], note: "", tone: "", busy: false };
const MODES = ["allow", "confirm", "read-only", "block"];

async function loadTrust() {
  try {
    trust.state = await invoke("rules_get");
    trust.entries = (await invoke("actions_recent", { limit: 100 })).entries || [];
    if (!trust.busy) trust.note = "";
  } catch (e) {
    trust.note = `${T.actionFailed} (${String(e)})`;
    trust.tone = "bad";
  }
  renderTrust();
}

async function saveRules(next) {
  trust.busy = true;
  trust.note = T.trust.approveNote;
  trust.tone = "warn";
  renderTrust();
  try {
    const r = await invoke("rules_set", { rules: next });
    trust.state = r.state;
    trust.note = r.applied ? "" : T.trust.denied(r.error || "");
    trust.tone = r.applied ? "" : "bad";
  } catch (e) {
    trust.note = `${T.actionFailed} (${String(e)})`;
    trust.tone = "bad";
  }
  trust.busy = false;
  await loadTrust();
}

function modePicker(cur, label, change, isDefault = false) {
  const sel = el("select", { class: "pick", "aria-label": label, on: { change: (e) => change(e.target.value) } });
  for (const m of MODES) sel.append(el("option", { value: m }, isDefault && m === "block" ? T.trust.defBlock : T.trust.mode(m)));
  sel.value = cur;
  return sel;
}

function renderTrust() {
  const st = trust.state;
  hintMore($("trust-hint"), T.trust.hint, more("trust.hint"));
  const warn = st && st.invalid ? T.trust.invalid : st && st.heldBack && st.heldBack.length ? T.trust.outside(st.heldBack.join("; ")) : "";
  const note = $("trust-note");
  note.hidden = !(trust.note || warn);
  note.dataset.tone = trust.note ? trust.tone || "warn" : "warn";
  note.textContent = trust.note || warn;
  if (!st) return;
  const r = st.rules;
  const copy = () => ({ default: r.default, sites: { ...r.sites }, confirmWords: [...r.confirmWords], maskNumbers: r.maskNumbers !== false, strictSubrequests: r.strictSubrequests === true });
  // S-Q7: with no rule for a site the agent goes on without asking; say so at the top, with a one-click change.
  const open = $("trust-open");
  open.hidden = r.default !== "allow";
  open.replaceChildren(el("span", {}, T.s("trust.noRules")), el("span", { class: "spacer" }), el("button", { class: "link", on: { click: () => saveRules({ ...copy(), default: "confirm" }) } }, T.s("trust.toConfirm")));
  $("trust-default").replaceChildren(
    row(T.trust.def, T.trust.defHint, modePicker(r.default, T.trust.def, (m) => saveRules({ ...copy(), default: m }), true)),
    row(T.trust.mask, T.trust.maskHint, sw(r.maskNumbers !== false, T.trust.mask, () => saveRules({ ...copy(), maskNumbers: r.maskNumbers === false }))),
  );
  // S-Q6: strict and the ask-first words are folded
  $("trust-more-label").textContent = T.sections.advanced;
  $("trust-strict").replaceChildren(row(T.trust.strict, T.trust.strictHint, sw(r.strictSubrequests === true, T.trust.strict, () => saveRules({ ...copy(), strictSubrequests: r.strictSubrequests !== true }))));
  hintMore($("trust-limits"), T.trust.limits, more("trust.limits"));
  $("trust-sites-label").textContent = T.trust.sites;
  const keys = Object.keys(r.sites).sort();
  $("trust-sites").replaceChildren(
    ...(keys.length
      ? keys.map((k) =>
          el("div", { class: "k-row" }, el("span", { class: "grow" }, el("span", { class: "title" }, k)),
            modePicker(r.sites[k], k, (m) => { const n = copy(); n.sites[k] = m; saveRules(n); }),
            el("button", { class: "k-btn", "data-kind": "ghost", "data-size": "sm", on: { click: () => { const n = copy(); delete n.sites[k]; saveRules(n); } } }, T.remove)))
      : [el("p", { class: "hint" }, T.trust.none)]),
  );
  $("new-rule").placeholder = T.trust.addPh;
  $("btn-add-rule").textContent = T.trust.add;
  $("trust-words-label").textContent = T.trust.words;
  $("trust-words-hint").textContent = T.trust.wordsHint;
  if (document.activeElement !== $("trust-words")) $("trust-words").value = r.confirmWords.join(", ");
  $("btn-trust-words").textContent = T.trust.save;
  $("btn-trust-refresh").textContent = T.trust.refresh;
  const time = (t) => new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  const entries = [...trust.entries].reverse();
  $("trust-log").replaceChildren(
    ...(entries.length
      ? entries.map((e) =>
          el("div", { class: "trust-entry", "data-result": e.result },
            el("span", { class: "t" }, time(e.t)),
            el("span", { class: "what" }, [e.site, e.action, e.target, e.text !== undefined ? `“${e.text}”` : ""].filter(Boolean).join(" · ")),
            el("span", { class: "badge", "data-tone": e.result === "ok" || e.result === "confirmed" ? "manual" : "running" }, T.trust.result(e.result))))
      : [el("p", { class: "hint" }, T.trust.logEmpty)]),
  );
}

function siteKey(v) {
  const t = v.trim();
  if (!t) return "";
  if (t.includes("://")) { try { const u = new URL(t); return /^https?:$/.test(u.protocol) ? u.origin.toLowerCase() : ""; } catch { return ""; } }
  const h = t.replace(/^\*\./, "").replace(/\.$/, "").toLowerCase();
  return /^[a-z0-9_-]+(\.[a-z0-9_-]+)*(:\d{1,5})?$/.test(h) ? h : "";
}

function addRule(e) {
  e.preventDefault();
  const key = siteKey($("new-rule").value);
  if (!key || !trust.state) { trust.note = T.trust.badSite; trust.tone = "bad"; return renderTrust(); }
  const r = trust.state.rules;
  $("new-rule").value = "";
  saveRules({ default: r.default, sites: { ...r.sites, [key]: r.sites[key] || "confirm" }, confirmWords: [...r.confirmWords], maskNumbers: r.maskNumbers !== false, strictSubrequests: r.strictSubrequests === true });
}

function saveWords(e) {
  e.preventDefault();
  if (!trust.state) return;
  const r = trust.state.rules;
  const words = $("trust-words").value.split(",").map((w) => w.trim()).filter(Boolean);
  $("trust-words").blur();
  saveRules({ default: r.default, sites: { ...r.sites }, confirmWords: words, maskNumbers: r.maskNumbers !== false, strictSubrequests: r.strictSubrequests === true });
}

async function main() {
  await applyLang();
  const state = await invoke("get_state");
  info = { appVersion: state.appVersion, dataRoot: state.dataRoot };
  $("m-version").textContent = `v${state.appVersion}`;
  ui.daemon = state.daemon;
  ui.usage = state.usage;
  const app = await invoke("get_app_settings").catch(() => ({}));
  ui.pictures = app.picturesOff === true ? "off" : app.picturesBlur === true ? "blur" : "show";
  // First run (Q6): three short steps instead of opening the sign-in helper by itself. Someone who already went
  // through the old helper (loginHelperSeen) does not see them.
  if (!state.shot && app.firstRunSeen !== true && app.loginHelperSeen !== true) ui.onb = 1;
  applyPictures();
  renderNote();
  renderUsage();
  show("main");
  loadSpaces();
  loadProfiles();
  invoke("cli_version").then((v) => { info.cliVersion = v.split("\n")[0].trim().split(/\s+/).pop() || v; renderFacts(); }).catch(() => {});

  $("btn-more").addEventListener("click", (e) => {
    e.stopPropagation();
    if ($("menu").hidden) openMenu();
    else closeMenus();
  });
  document.addEventListener("click", (e) => { if (!e.target.closest(".menu") && !e.target.closest("#btn-more")) closeMenus(); });
  $("m-settings").addEventListener("click", () => show("settings"));
  $("m-login").addEventListener("click", () => show("login"));
  $("add-site").addEventListener("submit", addLoginSite);
  $("m-trust").addEventListener("click", () => show("trust"));
  $("m-log").addEventListener("click", () => show("log"));
  $("m-help").addEventListener("click", () => (closeMenus(), openLink("help")));
  $("m-report").addEventListener("click", () => (closeMenus(), openLink("report")));
  $("add-rule").addEventListener("submit", addRule);
  $("trust-words-form").addEventListener("submit", saveWords);
  $("btn-trust-refresh").addEventListener("click", loadTrust);
  $("btn-login-go").addEventListener("click", loginGo);
  $("btn-login-later").addEventListener("click", finishLogin);
  $("m-about").addEventListener("click", () => show("about"));
  $("m-update").addEventListener("click", () => { show("about"); doUpdate(true); });
  $("m-logs").addEventListener("click", () => { closeMenus(); invoke("open_logs").catch(() => {}); });
  $("m-restart").addEventListener("click", () => doRestart(false));
  $("m-quit").addEventListener("click", () => invoke("quit_app"));
  $("btn-back").addEventListener("click", () => show(BACK[ui.view] || "main"));
  $("add-name").addEventListener("submit", async (e) => {
    e.preventDefault();
    const role = $("new-name").value.trim();
    if (!role) return;
    await invoke("create_name", { role }).catch(fail);
    $("new-name").value = "";
    loadProfiles();
  });
  $("btn-check").addEventListener("click", () => doUpdate(true));
  $("btn-update").addEventListener("click", () => doUpdate(false));
  $("usage").addEventListener("click", (e) => { e.stopPropagation(); ui.usageOpen = !ui.usageOpen; renderUsage(); });
  document.addEventListener("keydown", (e) => {
    if ((MAC ? e.metaKey : e.ctrlKey) && e.key.toLowerCase() === "q") return invoke("quit_app");
    if (e.key !== "Escape") return;
    if (!$("menu").hidden || !$("ctx").hidden) return closeMenus();
    if (ui.view !== "main") return show(BACK[ui.view] || "main");
    invoke("hide_panel");
  });

  await listen("daemon-state", (e) => {
    const was = ui.daemon.state;
    ui.daemon = e.payload;
    if (was !== ui.daemon.state) {
      ui.error = null;
      ui.dismissed.clear();
      if (ui.daemon.state === "running") loadSpaces();
      else renderGrid();
    }
    renderNote();
    renderUsage();
    renderPending();
    if (ui.view === "about") renderFacts();
    applyIfIdle();
  });
  await listen("usage", (e) => { ui.usage = e.payload; renderUsage(); });
  // the bar's own ground slider changed the vanishing chat's ground (or another panel did)
  await listen("bar:chat", (e) => { ui.barChat = e.payload; renderSettings(); });
  await listen("preview", (e) => onPreview(e.payload));
  // A JS dialog waits in a window the agent works in (preview.rs relays `dialog.opened`).
  await listen("preview-dialog", (e) => { dialogs.set(e.payload.spaceId, Date.now()); refreshTags(); });
  // "1 min ago" words age while the window is open.
  setInterval(() => { if (!document.hidden) refreshTags(); }, 10_000);
  await listen("spaces", (e) => { onSpaces(e.payload); applyIfIdle(); });
  await listen("panel-shown", () => { invoke("refresh").catch(() => {}); loadSpaces(); loadProfiles(); });
  if (state.shot) setTimeout(() => demo(state.shot), 6000);
}

/**
 * Layout audit for the language captures: every one-line text (menu items, badges, buttons, names, footer,
 * sheet titles, section heads, segmented choices, setting titles and hints) must neither wrap nor be cut.
 * Reports on stderr via debug_log.
 *
 * Lines are counted per text node: a menu item with a label and a smaller value on the right
 * is two text nodes on one line, while a hint whose last letter drops below is one text node on two lines.
 * "tight" marks a one-line text using more than 90% of its room, which a wider font (Malgun Gothic, Segoe UI on
 * Windows) may push onto a second line. Each setting hint is also logged as "room <px> <text>" so its width can
 * be measured with other fonts.
 */
function linesOf(n) {
  let most = n.textContent.trim() ? 1 : 0;
  const walk = document.createTreeWalker(n, NodeFilter.SHOW_TEXT);
  for (let t = walk.nextNode(); t; t = walk.nextNode()) {
    if (!t.textContent.trim()) continue;
    const r = document.createRange();
    r.selectNodeContents(t);
    const rects = [...r.getClientRects()].filter((x) => x.width > 0);
    const lh = Math.max(1, ...rects.map((x) => x.height));
    const tops = [];
    for (const x of rects) if (!tops.some((y) => Math.abs(y - x.top) < lh / 2)) tops.push(x.top);
    most = Math.max(most, tops.length);
  }
  return most;
}

function textWidth(n) {
  const r = document.createRange();
  r.selectNodeContents(n);
  return r.getBoundingClientRect().width;
}

function audit(what) {
  // Names and progress lines end with … on purpose (full text in the tooltip); everything else must fit.
  const one = [".menu button", ".badge", ".k-btn", ".seg button", ".row .st b", ".turn .chip", ".head .status", "#usage-sum", ".usage-table td", ".usage-table th", ".sheet-title", ".k-section .label", ".fold > summary", ".head .name", ".alert .a-title", ".pv .tag", "select.pick", "#login-sites .title", "#login-sites .sub", ".add-name .edit", ".k-row .title", ".k-row .sub", ".state .s-title", ".state .s-text", ".state .s-quote", ".state .k-btn", ".steps h2"];
  const roomy = new Set([".k-row .title", ".k-row .sub"]); // block boxes (a name is as wide as its text)
  const wraps = new Set([".state .s-title", ".state .s-text", ".state .s-quote", ".steps h2", ".alert .a-title"]); // may take two lines, never cut
  const bad = [];
  const rooms = [];
  for (const sel of one) {
    for (const n of document.querySelectorAll(sel)) {
      if (!n.offsetParent) continue;
      const text = n.tagName === "SELECT" ? n.options[n.selectedIndex]?.text ?? "" : n.textContent.trim();
      const lines = n.tagName === "SELECT" ? 1 : linesOf(n);
      const cut = n.scrollWidth > n.clientWidth + 1;
      if (lines > 1 && !wraps.has(sel) && !(sel === ".k-row .sub" && n.closest("#sheet-trust, #sheet-login"))) bad.push(`wrap ${sel} "${text}"`);
      if (cut) bad.push(`cut ${sel} "${text}"`);
      if (roomy.has(sel) && lines === 1 && !cut && n.clientWidth > 0) {
        const used = textWidth(n) / n.clientWidth;
        if (used > 0.9) bad.push(`tight ${sel} ${Math.round(used * 100)}% "${text}"`);
        if (sel === ".k-row .sub") rooms.push(`room ${n.clientWidth} ${text}`);
      }
    }
  }
  // The panel itself must not scroll sideways.
  if (document.documentElement.scrollWidth > innerWidth + 1) bad.push("panel scrolls sideways");
  invoke("debug_log", { msg: `audit ${ui.lang} ${what}: ${bad.length ? bad.join(" | ") : "ok"}` }).catch(() => {});
  for (const r of rooms) invoke("debug_log", { msg: `audit ${ui.lang} ${what} ${r}` }).catch(() => {});
}

/** WWT_MENUBAR_SHOT: show a state without clicking, for screenshots. */
function demo(what) {
  setTimeout(() => audit(what), 1200);
  const first = spaces?.find((s) => stateOf(s) === "running");
  if (what === "menu") openMenu();
  if (what === "usage") { openMenu(); ui.usageOpen = true; renderUsage(); }
  if (what === "advanced") { ui.advancedOpen = true; show("settings"); }
  if (what === "trust") show("trust");
  if (what === "log") show("log");
  if (what === "about") show("about");
  if (what === "onboarding") { ui.onb = 1; renderGrid(); }
  if (what === "onboarding2") { ui.onb = 2; renderGrid(); }
  if (what === "onboarding3") { ui.onb = 3; renderGrid(); }
  if (what === "settings") show("settings");
  if (what === "names") show("names");
  // sign-in helper states: kept sites (one to check again), a new site added; the tick step
  const loginScene = () => {
    if (!(login.entries[login.profileId] || []).length) {
      const d = (days) => new Date(Date.now() - days * 86400000).toISOString();
      login.entries[login.profileId] = [
        { key: "https://shop.example.com", url: "https://shop.example.com/", openedAt: d(2), doneAt: d(2), recheck: false },
        { key: "http://intranet.corp.example", url: "http://intranet.corp.example/portal", openedAt: d(45), doneAt: d(45), recheck: true },
      ];
    }
    login.custom = [{ key: "https://bank.example.com", url: "https://bank.example.com/" }];
    login.picked = new Set(["https://bank.example.com", "http://intranet.corp.example"]);
    renderLogin();
  };
  if (what === "login") { show("login"); setTimeout(loginScene, 400); }
  if (what === "login-account") { show("login"); setTimeout(() => { loginScene(); login.picked.add(ACCOUNT); renderLogin(); }, 400); }
  if (what === "login-mark") { show("login"); setTimeout(() => { login.phase = "mark"; login.opened = [{ key: ACCOUNT, url: "chrome://settings/people" }, { key: "https://bank.example.com", url: "https://bank.example.com/" }, { key: "http://intranet.corp.example", url: "http://intranet.corp.example/portal" }]; login.finished = new Set([login.opened[1].key]); renderLogin(); }, 400); }
  if (what === "edit" && first) edit(first.id);
  if (what === "hover") document.body.dataset.demoHover = "";
}

main().catch((e) => {
  document.body.textContent = String(e);
});
