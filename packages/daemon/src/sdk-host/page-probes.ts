/**
 * The fixed, read-only page probes of the action change report.
 * A script asks for one by name (`pageProbe` IPC); the daemon runs only these sources, in its own isolated world of
 * the tab. A script never sends code here: the daemon's internal session does not pass the CDP guard (site rules), so
 * an arbitrary expression would be a way around it (isolated worlds can still click and submit).
 * @module
 */

import { readProbeExpression, type PageProbeKind } from "@wwt/protocol";
import { LAYER_LIB, PAGE_TEXT_LIB } from "./blocked.js";

/** Read-only probe source (runs in an isolated world; shares the DOM, not the page's JS). */
export const STATE_PROBE = `(() => {
  const ws = (s) => (s || "").replace(/\\s+/g, " ").trim();
  const cut = (s, n) => (s.length > n ? s.slice(0, n - 1) + "…" : s);
  const shown = (e) => {
    if (!e || !e.getBoundingClientRect) return false;
    const r = e.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    const st = getComputedStyle(e);
    return st.visibility !== "hidden" && st.display !== "none" && Number(st.opacity) > 0.05;
  };
  const desc = (e) => {
    if (!e || !e.nodeName) return "";
    let s = e.nodeName.toLowerCase();
    if (e.id) s += "#" + e.id.slice(0, 40);
    else {
      const c = Array.from(e.classList || []).filter((x) => /^[A-Za-z_][\\w-]*$/.test(x)).slice(0, 2);
      if (c.length) s += "." + c.join(".");
      const n = e.getAttribute && (e.getAttribute("name") || e.getAttribute("aria-label"));
      if (n) s += '[' + (e.getAttribute("name") ? "name" : "aria-label") + '="' + cut(n, 30) + '"]';
    }
    return s;
  };
  const name = (e) => cut(ws(e.getAttribute("aria-label") || e.getAttribute("title") || e.innerText || e.value || ""), 30);
  const modals = [];
  const seen = new Set();
  const addModal = (e) => {
    if (!e || seen.has(e) || modals.length >= 3 || !shown(e)) return;
    for (const m of seen) if (m.contains(e) || e.contains(m)) return;
    const text = cut(ws(e.innerText), 160);
    if (!text) return;
    seen.add(e);
    const close = [];
    for (const b of e.querySelectorAll('button, [role="button"], input[type="button"], input[type="submit"], a[href], [onclick], [tabindex], [aria-label*="close" i], [class*="close" i], [class*="btn" i], [class*="button" i]')) {
      if (close.length >= 3) break;
      if (!shown(b)) continue;
      const n = name(b) || (/close/i.test(b.className || "") ? "(close icon " + desc(b) + ")" : "");
      if (n && !close.includes(n)) close.push(n);
    }
    modals.push({ key: desc(e) + "|" + text.slice(0, 40), text, close });
  };
  for (const e of document.querySelectorAll('dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"]')) addModal(e);
  // A page-drawn window without a role: the fixed / high z-index layer under the viewport centre.
  if (modals.length < 3) {
    const vw = innerWidth, vh = innerHeight;
    for (const [x, y] of [[vw / 2, vh / 2], [vw / 2, vh / 3]]) {
      let e = document.elementFromPoint(x, y);
      let layer = null;
      for (let n = 0; e && e !== document.body && e !== document.documentElement && n < 25; n++, e = e.parentElement) {
        const st = getComputedStyle(e);
        if (st.position === "fixed" || ((st.position === "absolute") && Number(st.zIndex) >= 100)) layer = e;
      }
      if (layer) {
        const r = layer.getBoundingClientRect();
        if (r.width < vw * 0.98 || r.height < vh * 0.98 || ws(layer.innerText).length < 400) addModal(layer);
      }
    }
  }
  const lists = {};
  let n = 0;
  for (const t of document.querySelectorAll('table, ul, ol, [role="grid"], [role="table"], [role="listbox"], [role="list"], [role="tree"]')) {
    if (++n > 200) break;
    if (!shown(t)) continue;
    let count;
    const tag = t.nodeName;
    if (tag === "TABLE") count = (t.tBodies.length ? Array.from(t.tBodies).reduce((a, b) => a + b.rows.length, 0) : t.rows.length);
    else if (tag === "UL" || tag === "OL") count = Array.from(t.children).filter((c) => c.nodeName === "LI").length;
    else count = t.querySelectorAll('[role="row"], [role="option"], [role="listitem"], [role="treeitem"]').length;
    const key = desc(t);
    if (key in lists) continue;
    lists[key] = count;
  }
  const errors = [];
  const errSeen = new Set();
  const addErr = (s) => {
    s = cut(ws(s), 120);
    if (s && !errSeen.has(s) && errors.length < 8) { errSeen.add(s); errors.push(s); }
  };
  let k = 0;
  for (const e of document.querySelectorAll('[role="alert"], [aria-live="assertive"], [aria-invalid="true"], [class*="err" i], [class*="invalid" i], [class*="warning" i]')) {
    if (++k > 300) break;
    if (!shown(e)) continue;
    if (e.getAttribute("aria-invalid") === "true") { addErr("invalid field " + desc(e)); continue; }
    const t = ws(e.innerText);
    if (t && t.length <= 200) addErr(t);
  }
  for (const f of document.querySelectorAll("input, select, textarea")) {
    if (++k > 600) break;
    let bad = false;
    try { bad = !!f.validationMessage && f.matches(":user-invalid"); } catch { bad = false; }
    if (bad && shown(f)) addErr(desc(f) + ": " + f.validationMessage);
  }
  const a = document.activeElement;
  return { url: location.href, modals, lists, errors, focus: a && a !== document.body ? desc(a) : "" };
})()`;

/** Isolated-world read of the main document's HTTP status, title and first visible text (navigation only). */
export const BLOCK_PROBE = `(() => {
  let status = 0;
  try { const n = performance.getEntriesByType("navigation")[0]; status = (n && n.responseStatus) || 0; } catch (e) { status = 0; }
  const all = document.body ? String(document.body.innerText || "") : "";
  const text = all.slice(0, 600);
  return { status, title: String(document.title || ""), head: text.replace(/\\s+/g, " ").trim().slice(0, 300), length: all.trim().length };
})()`;

/**
 * Layers over the page, read only: what covers the viewport, top first. A 3×3 grid of points plus the centre;
 * at each point the topmost element's outermost fixed / sticky / high z-index ancestor (below body) is a layer.
 * Site headers and navigation bars are left out. For each layer: kind (dialog, cookie, backdrop, popup), how much of
 * the viewport it covers, z-index, title, close buttons (the change report's `closers` / `pick` rules of
 * `blocked.ts`: selector, label, centre point) and whether it is protected (password, payment, login, confirm: never
 * to be closed without the person). Nothing is closed or clicked.
 */
export const LAYERS_PROBE = `(() => {
  const vw = innerWidth, vh = innerHeight;${PAGE_TEXT_LIB}${LAYER_LIB}
  const fixedish = (e) => { const s = st(e); return s.position === "fixed" || s.position === "sticky" || (s.position === "absolute" && zi(e) >= 100); };
  const outer = (e) => { let layer = null; for (let n = e, k = 0; n && n !== document.body && n !== document.documentElement && k < 40; n = n.parentElement, k++) if (fixedish(n)) layer = n; return layer; };
  const headerish = (e) => e.nodeName === "HEADER" || e.nodeName === "NAV" || e.getAttribute("role") === "banner" || e.getAttribute("role") === "navigation" || (st(e).position === "sticky" && !isDialog(e));
  const pts = [];
  for (const fx of [0.2, 0.5, 0.8]) for (const fy of [0.2, 0.5, 0.8]) pts.push([vw * fx, vh * fy]);
  pts.push([vw / 2, vh / 3], [vw / 2, vh - 20]);
  const found = [];
  const hits = new Map();
  for (const [x, y] of pts) {
    const top = document.elementFromPoint(x, y);
    const l = top && outer(top);
    if (!l || headerish(l) || !shown(l)) continue;
    if (!hits.has(l)) { hits.set(l, 0); found.push(l); }
    hits.set(l, hits.get(l) + 1);
  }
  for (const d of document.querySelectorAll('dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"]')) {
    if (found.length >= 8) break;
    if (!found.includes(d) && !found.some((f) => f.contains(d) || d.contains(f)) && shown(d)) { found.push(d); hits.set(d, 0); }
  }
  const area = vw * vh;
  const heading = (layer) => {
    const a = layer.getAttribute("aria-label"); if (a) return short(ws(a), 60);
    const by = layer.getAttribute("aria-labelledby");
    if (by) { const t = ws(by.split(/\\s+/).map((id) => (document.getElementById(id) || {}).textContent || "").join(" ")); if (t) return short(t, 60); }
    for (const s of ["h1,h2,h3,h4,[role=heading]", "[class*=title],[class*=Title],[class*=tit]", "strong"]) { const h = layer.querySelector(s); const t = h ? ws(h.innerText || h.textContent) : ""; if (t) return short(t, 60); }
    return short(ws(layer.innerText || ""), 60);
  };
  const guard = (layer, text) => {
    if (layer.querySelector('input[type="password"]')) return "password";
    if (layer.querySelector('[autocomplete^="cc-"]') || /결제|카드\\s*번호|payment|card number|cvc|cvv/i.test(text)) return "payment";
    if (layer.querySelector("input") && /로그인|log\\s*in|sign\\s*in|아이디/i.test(text)) return "login";
    if (layer.getAttribute("role") === "alertdialog") return "confirm";
    const buttons = Array.from(layer.querySelectorAll("button,[role=button],input[type=button],input[type=submit]")).filter(shown).map((b) => ws(b.innerText || b.value || ""));
    if (buttons.length >= 2 && buttons.length <= 4 && buttons.some((b) => /^(확인|ok|예|yes|삭제|delete|제출|submit|계속|continue)$/i.test(b)) && buttons.some((b) => /^(취소|cancel|아니오|no)$/i.test(b))) return "confirm";
    return null;
  };
  const out = [];
  for (const layer of found.slice(0, 8)) {
    const r = layer.getBoundingClientRect();
    const w = Math.max(0, Math.min(vw, r.right) - Math.max(0, r.left)), h = Math.max(0, Math.min(vh, r.bottom) - Math.max(0, r.top));
    const covers = area ? Math.round((w * h * 100) / area) : 0;
    const text = ws(layer.innerText || "");
    const controls = layer.querySelectorAll("button,a,input,select,textarea,[role=button]").length;
    const kind = isDialog(layer) ? "dialog" : /cookie|쿠키|consent|개인정보\\s*(수집|처리)|동의/i.test(text) && controls <= 8 ? "cookie" : covers >= 90 && text.length < 20 && controls === 0 ? "backdrop" : "popup";
    let picked = pick(layer);
    // A cookie bar without a close button: its reject button (never an agree / accept button).
    if (!picked.length && kind === "cookie") {
      for (const b of layer.querySelectorAll("button,a,[role=button],input[type=button]")) {
        const l = short(ws(b.innerText || b.value || ""), 20);
        if (shown(b) && /^(모두\\s*)?(거부|거절)(하기)?$|^(reject|decline)( all)?$|^(필수|necessary)\\s*(만|only)/i.test(l)) { const sl = sel(b); if (sl) picked.push({ el: b, sel: sl, label: l }); }
        if (picked.length >= 2) break;
      }
    }
    const cs = picked.slice(0, 2).map((c) => { const b = c.el.getBoundingClientRect(); return { sel: c.sel, label: c.label, x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) }; });
    const keep = Array.from(layer.querySelectorAll("label,a,button,span")).find((e) => /오늘\\s*(하루)?\\s*(보지|열지)\\s*않|다시\\s*보지\\s*않|don.?t show (this )?again/i.test(ws(e.innerText || "")) && shown(e));
    out.push({ kind, title: heading(layer), covers, z: zi(layer), tag: tag(layer), close: cs, protect: guard(layer, text), points: hits.get(layer) || 0, ...(keep ? { dontShow: { sel: sel(keep), label: short(ws(keep.innerText || ""), 30) } } : {}) });
  }
  out.sort((a, b) => b.z - a.z || b.covers - a.covers);
  return { url: location.href, viewport: vw + "x" + vh, layers: out };
})()`;

/** Probe kind → source. Frozen; only own keys count. */
export const PAGE_PROBES: Readonly<Record<PageProbeKind, string>> = Object.freeze({ state: STATE_PROBE, block: BLOCK_PROBE, layers: LAYERS_PROBE });

/**
 * The source of a probe kind, or `undefined` for anything else. The read probes (`tables`, `pairs`, `text`; sources
 * in `@wwt/protocol` read-probes.ts) take JSON arguments checked key by key; bad arguments throw.
 */
export function pageProbeSource(kind: unknown, args?: unknown): string | undefined {
  if (typeof kind !== "string") return undefined;
  if (Object.prototype.hasOwnProperty.call(PAGE_PROBES, kind)) return args === undefined ? PAGE_PROBES[kind as PageProbeKind] : undefined;
  if (kind !== "tables" && kind !== "pairs" && kind !== "text" && kind !== "ref") return undefined;
  const expr = readProbeExpression(kind, args);
  if (typeof expr !== "string") throw new Error(expr.error);
  return expr;
}
