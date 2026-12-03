/**
 * Blocked actions fail fast with what blocks them (seen on a public procurement site: six notice
 * popups over the page, a top menu whose links have no box of their own, custom check boxes and buttons without roles,
 * an alert modal; every blocked `page.click` waited its whole time-out and said only "<div> intercepts pointer
 * events" or "element has a zero-sized bounding box").
 *
 * The SDK (`packages/sdk`) resolves a target, and when no match can receive input it asks why with
 * one `Runtime.evaluate` (`firstActionabilityBlocker`, {@link isBlockerProbe}) and retries every 50 ms until the
 * action's deadline. This module:
 * - answers that probe with a fuller reason read in the daemon's isolated world ({@link DIAG}): the popup's title and
 *   the selector of its close button (and how many popups share it), the modal behind a backdrop, the hover menu an
 *   element is hidden in and the parent to hover, the label of a hidden check box, where a box-less element's text is
 *   drawn;
 * - when that reason names a concrete next step and stays the same for {@link FAST_BLOCK_MS}, fails the next attempt
 *   of the same resolution at once (a CDP error on its first `Runtime.evaluate`, marked {@link BLOCKED_MARK}; the
 *   worker turns it into "`page.click` failed after N ms: … cannot receive input; <reason>"). A reason without a next
 *   step (a loading overlay, an element that is still rendering) keeps the SDK's retries.
 * `WWT_BLOCKED_FAST=0` keeps the texts and turns the early failure off; `WWT_BLOCKED=0` (or `WWT_OBSTRUCTION_HINTS=0`)
 * turns both off.
 *
 * @module
 */

import type { InterceptContext, InterceptDecision } from "@wwt/protocol";

import { COVER_NEXT_STEP, isBlockerProbe } from "./obstruction.js";
import type { ProbeWorlds } from "./probe-world.js";

/** Same reason this long within one action → fail now (ms). */
export const FAST_BLOCK_MS = 600;
/** Probes further apart than this belong to different actions (the SDK retries every 50 ms). */
const ACTION_GAP_MS = 400;
/** An armed early failure is used by the next attempt or dropped. */
const ARM_MS = 200;
/** Marker of the early failure in the CDP error text (the worker rewrites the message). */
export const BLOCKED_MARK = "[wwt-blocked]";

/** `WWT_BLOCKED=0` turns this module off (texts and early failure; A/B against the SDK's behaviour). */
export function blockedEnabled(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  return env.WWT_BLOCKED !== "0";
}

/** `WWT_BLOCKED_FAST=0` turns the early failure off. */
export function blockedFastEnabled(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  return env.WWT_BLOCKED_FAST !== "0";
}

/** The SDK's element list expression inside its blocker probe. */
export function blockerElements(expression: string): string | undefined {
  const m = /for \(const element of Array\.from\(([\s\S]*?) \|\| \[\]\)\) \{\s*if \(!element\?\.isConnected\) return "element is detached from the DOM";/.exec(expression);
  return m?.[1];
}

/** The SDK's per-match actionability call of role locators (`roleMatchActionability`). */
export function isRoleProbe(params: Record<string, unknown> | undefined): boolean {
  const f = params?.functionDeclaration;
  return typeof f === "string" && typeof params?.objectId === "string" && f.includes('blocker: "element has a zero-sized bounding box" }') && f.includes("return { actionable: true };");
}

/** The SDK's diagnostics for a strict match that matched several elements (`buildMatchDiagnosticsJs`). */
export function matchDiagnosticsElements(params: Record<string, unknown> | undefined): string | undefined {
  const e = params?.expression;
  if (typeof e !== "string" || !e.includes("const __btwinDescribeMatches = (values) =>")) return undefined;
  return /return __btwinDescribeMatches\(([\s\S]*)\);\s*\}\)\(\)\s*$/.exec(e)?.[1];
}

/**
 * Page-text helpers of the isolated-world probes (JS source). Everything quoted from a page goes through `q`: a JSON
 * string literal with DEL, C1 control characters and U+2028/U+2029 escaped too, so an id, a title or a button text holding a newline, a
 * quote or an ANSI sequence cannot add lines or forge a message. `esc` does the same without the quotes.
 */
export const PAGE_TEXT_LIB = `
  const esc = (s) => String(s ?? "").replace(/[\\u0000-\\u001f\\u007f-\\u009f\\u2028\\u2029]/g, (c) => "\\\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
  const q = (s) => JSON.stringify(String(s ?? "")).replace(/[\\u007f-\\u009f\\u2028\\u2029]/g, (c) => "\\\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
  const ws = (s) => String(s ?? "").replace(/\\s+/g, " ").trim();
  const short = (s, n) => (s.length > (n || 40) ? s.slice(0, (n || 40) - 1) + "…" : s);
  const css = (s) => /^[A-Za-z_][\\w-]*$/.test(s);
  const tag = (e) => {
    const cls = Array.from(e.classList || []).filter(css).slice(0, 2).map((c) => "." + c).join("");
    return "<" + String(e.nodeName).toLowerCase() + (e.id ? " id=" + q(short(String(e.id))) : "") + (!e.id && cls ? ' class="' + cls.slice(1).replace(/\\./g, " ") + '"' : "") + ">";
  };
  // A control's visible text (what the user sees) and its aria-label/title, when that says something else.
  const names = (e) => {
    const shown = ws(e.innerText || ("string" === typeof e.value ? e.value : ""));
    const aria = ws(e.getAttribute("aria-label") || e.getAttribute("title") || e.getAttribute("alt") || "");
    const same = !aria || !shown || shown.toLowerCase() === aria.toLowerCase();
    return { text: shown || aria, other: same ? "" : aria };
  };
`;

/**
 * The same shape as the SDK's diagnostics (`{ visible, hidden, candidates }`), but the candidates are the visible
 * matches first, each with a selector that finds only it (in `tag`, which the SDK prints as is), so "Search matched 25
 * elements (1 visible, 24 hidden)" names the one to use. Read-only, isolated world.
 */
export const MATCHES = (elements: string): string => `(() => {
  const els = Array.from(${elements} || []).filter(Boolean);${PAGE_TEXT_LIB}
  const one = (s) => { try { return document.querySelectorAll(s).length === 1; } catch { return false; } };
  const visible = (e) => { const st = getComputedStyle(e), r = e.getBoundingClientRect(); return !e.closest("[hidden], [inert]") && st.display !== "none" && st.visibility !== "hidden" && st.opacity !== "0" && r.width > 0 && r.height > 0; };
  const sel = (e) => {
    if (e.id && css(e.id) && one("#" + e.id)) return "#" + e.id;
    const parts = [];
    for (let n = e; n && n.nodeType === 1 && n !== document.documentElement; n = n.parentElement) {
      if (n !== e && n.id && css(n.id) && one("#" + n.id)) { parts.unshift("#" + n.id); break; }
      let p = n.nodeName.toLowerCase();
      const cls = Array.from(n.classList).filter(css).slice(0, 2);
      if (cls.length) p += "." + cls.join(".");
      const par = n.parentElement;
      if (par && Array.from(par.children).filter((c) => c !== n && c.matches(p)).length) p += ":nth-of-type(" + (Array.from(par.children).filter((c) => c.nodeName === n.nodeName).indexOf(n) + 1) + ")";
      parts.unshift(p);
      if (one(parts.join(" > "))) return parts.join(" > ");
      if (n === document.body) break;
    }
    const s = parts.join(" > ");
    return one(s) ? s : null;
  };
  const shown = els.filter(visible);
  const order = shown.concat(els.filter((e) => !shown.includes(e)));
  const candidates = order.slice(0, 3).map((e) => {
    const v = shown.includes(e);
    const s = v ? sel(e) : null;
    const name = esc(ws(e.getAttribute("aria-label") || e.getAttribute("alt") || e.getAttribute("title") || e.value || e.innerText || e.textContent).slice(0, 80));
    // 305: a match inside a control says which control (a tab title, a button) — usually the one meant.
    const ctl = e.closest("button,a[href],summary,label,[role=button],[role=tab],[role=link],[role=menuitem],[role=option],[role=checkbox],[role=radio]");
    const inside = ctl && ctl !== e ? " inside <" + ctl.nodeName.toLowerCase() + (ctl.getAttribute("role") ? " role=" + q(ctl.getAttribute("role")) : "") + ">" : "";
    return {
      tag: e.nodeName.toLowerCase() + inside + (s ? " [page.click(" + JSON.stringify(s) + ")]" : ""),
      role: e.getAttribute("role") || undefined,
      name: name || undefined,
      visible: v,
      disabled: !!(e.disabled || e.getAttribute("aria-disabled") === "true"),
    };
  });
  return { visible: shown.length, hidden: els.length - shown.length, candidates };
})()`;

/** What {@link DIAG} returns. */
export interface Diagnosis {
  /** Reason text (after "none can receive input; "). */
  text: string;
  /** It names a next step the agent can take (close button, label, parent to hover, …). */
  step: boolean;
  /** What the worker may do instead (`WWT_FALLBACK_*`), when it is safe to do. */
  fallback?: Fallback;
}

/** An action the worker may take instead of the blocked one. */
export type Fallback =
  /** A hidden check box / radio: click its label (linked to it, visible, hit-testable, no link or button inside). */
  | { kind: "label"; label: string; labelText: string; input: string; type: "checkbox" | "radio"; checked: boolean }
  /** An element in a closed hover menu: hover the item that opens it, then the action again. */
  | { kind: "hover"; owner?: string; x?: number; y?: number; ownerText: string };

/** Marker of the fallback data in an early failure (`[wwt-fallback]{json}[/wwt-fallback]`). */
export const FALLBACK_MARK = "[wwt-fallback]";
const FALLBACK_END = "[/wwt-fallback]";

/** The early failure's text: marker, time, fallback data, reason. */
export function earlyFailure(ms: number, text: string, fallback?: Fallback): string {
  return `${BLOCKED_MARK} ${Math.round(ms)} ${fallback ? `${FALLBACK_MARK}${JSON.stringify(fallback)}${FALLBACK_END} ` : ""}${text}`;
}

/**
 * Runs in the isolated world over the SDK's element list (read-only). Mirrors the SDK's order: the first element with
 * a reason is described.
 */
/**
 * Shared helpers of the isolated-world probes that look at layers over the page (this file's {@link DIAG} and the
 * `layers` page probe): visibility, labels, unique selectors, close buttons (`closers`), the button to press
 * first (`pick`), the layer an element belongs to and its z-index. Read only (the page probe test checks the source).
 * Needs `PAGE_TEXT_LIB` before it. Plain source text, so both probes use the same rules.
 */
export const LAYER_LIB = `
  const st = (e) => getComputedStyle(e);
  const box = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 ? r : null; };
  const shown = (e) => { if (!box(e)) return false; const s = st(e); return s.visibility !== "hidden" && Number(s.opacity) > 0; };
  const label = (e) => ws(e.getAttribute("aria-label") || e.getAttribute("title") || e.innerText || e.value || e.textContent);
  const one = (s) => { try { return document.querySelectorAll(s).length === 1; } catch { return false; } };
  const sel = (e) => {
    if (e.id && css(e.id) && one("#" + e.id)) return "#" + e.id;
    if (e.nodeName === "LABEL" && e.htmlFor && css(e.htmlFor) && one('label[for="' + e.htmlFor + '"]')) return 'label[for="' + e.htmlFor + '"]';
    const own = Array.from(e.classList).filter(css);
    if (own.length) {
      for (let a = e.parentElement; a && a !== document.body; a = a.parentElement) {
        if (a.id && css(a.id) && one("#" + a.id)) { for (const c of own) { const s = "#" + a.id + " ." + c; if (one(s)) return s; } break; }
      }
      for (const c of own) if (one("." + c)) return "." + c;
    }
    const parts = [];
    for (let n = e; n && n.nodeType === 1 && n !== document.documentElement && n !== document.body; n = n.parentElement) {
      if (n !== e && n.id && css(n.id) && one("#" + n.id)) { parts.unshift("#" + n.id); const s = parts.join(" "); if (one(s)) return s; break; }
      let p = n.nodeName.toLowerCase();
      const cls = Array.from(n.classList).filter(css).slice(0, 2);
      if (cls.length) p += "." + cls.join(".");
      if (n.nodeName === "LABEL" && n.htmlFor && css(n.htmlFor)) p = 'label[for="' + n.htmlFor + '"]';
      const par = n.parentElement;
      if (par && Array.from(par.children).filter((c) => c !== n && c.matches(p)).length) p += ":nth-of-type(" + (Array.from(par.children).filter((c) => c.nodeName === n.nodeName).indexOf(n) + 1) + ")";
      parts.unshift(p);
      const s = parts.join(" > ");
      if (one(s)) return s;
    }
    return null;
  };
  const CLOSE = /^(닫기|창\\s*닫기|close|x|×|✕|✖|확인|ok|취소|cancel|dismiss)$/i;
  const closers = (layer) => {
    const out = [];
    for (const c of layer.querySelectorAll("button,a,[role=button],input[type=button],input[type=submit],span,div,i,img")) {
      if (out.length >= 3 && !out.some((o) => o.el.contains(c))) continue;
      if (!shown(c)) continue;
      // Matched on the text the user sees; an aria-label saying "close" on a button showing "Pay" is no close button.
      const nm = names(c);
      const l = short(nm.text, 20);
      const byText = c.children.length <= 1 && CLOSE.test(l);
      const byClass = /(^|[-_\\s])(close|btn_?close|close_?btn|cls)([-_\\s]|$)/i.test(typeof c.className === "string" ? c.className : "") && l.length <= 8;
      if (!byText && !byClass) continue;
      if (out.some((o) => c.contains(o.el))) continue;
      const inner = out.findIndex((o) => o.el.contains(c));
      if (inner >= 0) out.splice(inner, 1);
      const s = sel(c);
      if (s) out.push({ el: c, sel: s, label: l, other: short(nm.other, 20), rank: /^(닫기|창\\s*닫기|close|x|×|✕|✖)$/i.test(l) || byClass ? 0 : 1 });
    }
    return out.sort((a, b) => a.rank - b.rank);
  };
  const isDialog = (e) => e.getAttribute("role") === "dialog" || e.getAttribute("role") === "alertdialog" || e.getAttribute("aria-modal") === "true" || e.nodeName === "DIALOG";
  const layerOf = (e, target) => { let top = e; for (let p = e.parentElement; p && p !== document.body && !p.contains(target); p = p.parentElement) top = p; return top; };
  const zi = (e) => { for (let n = e; n && n !== document.body; n = n.parentElement) { const z = parseInt(st(n).zIndex, 10); if (Number.isFinite(z)) return z; } return 0; };
  // An alert or confirm (few buttons, one says OK): its OK button first; otherwise the close button.
  const pick = (layer) => {
    const cs = closers(layer);
    const buttons = layer.querySelectorAll("button,a,[role=button],input[type=button],input[type=submit]").length;
    const ok = cs.filter((c) => /^(확인|ok)$/i.test(c.label));
    return ok.length && buttons <= 4 ? ok.concat(cs.filter((c) => !ok.includes(c))) : cs;
  };
`;

/** DIAG-only helpers (a layer's title and message read from a detached clone, the "close it first" step text). */
const DIAG_LIB = `
  const title = (layer) => {
    const by = layer.getAttribute("aria-labelledby");
    if (by) { const t = ws(by.split(/\\s+/).map((id) => document.getElementById(id)?.textContent || "").join(" ")); if (t) return short(t); }
    const a = layer.getAttribute("aria-label"); if (a) return short(ws(a));
    const strip = (e) => { const c = e.cloneNode(true); for (const x of c.querySelectorAll("button,[role=button],[class*=close],[class*=Close]")) x.remove(); return ws(c.textContent); };
    for (const s of ["h1,h2,h3,h4,[role=heading]", "[class*=title],[class*=Title],[class*=tit]", "[class*=header],[class*=head]", "strong"]) {
      const h = layer.querySelector(s);
      const t = h ? strip(h) : "";
      if (t) return short(t);
    }
    const first = layer.firstElementChild;
    const t = first && layer.children.length > 1 ? strip(first) : "";
    return short(t && t.length <= 40 ? t : strip(layer).split(" ").slice(0, 6).join(" "));
  };
  // The layer's own message (not its title, not its buttons), when it is short: what an alert says.
  const said = (layer, t) => {
    const c = layer.cloneNode(true);
    for (const x of c.querySelectorAll("button,a,[role=button],input,select,textarea,label,[class*=close],[class*=Close],[class*=title],[class*=Title],[class*=header],h1,h2,h3,h4,script,style")) x.remove();
    for (const x of Array.from(c.querySelectorAll("*"))) if (!x.children.length && CLOSE.test(ws(x.textContent))) x.remove();
    let m = ws(c.textContent);
    if (t && m.startsWith(t)) m = ws(m.slice(t.length));
    return m && m.length <= 160 ? short(m, 100) : "";
  };
  const closeStep = (layer, cs) => {
    let s = 'close it first: page.click(' + q(cs[0].sel) + ')' + (cs[0].label ? " (" + q(cs[0].label) + (cs[0].other ? "; aria-label " + q(cs[0].other) : "") + ")" : "");
    const cls = Array.from(cs[0].el.classList).filter(css);
    const lc = Array.from(layer.classList).filter(css);
    if (cls.length && lc.length) {
      const shared = "." + lc[0] + " ." + cls[0];
      const n = Array.from(document.querySelectorAll(shared)).filter(shown).length;
      if (n > 1) s += "; " + q(shared) + " matches " + n + " such buttons, one per popup";
    }
    return s + ", then retry";
  };
`;

export const DIAG = (elements: string): string => `(() => {
  const els = Array.from(${elements} || []);
  if (!els.length) return null;
  const vw = innerWidth, vh = innerHeight;${PAGE_TEXT_LIB}
${LAYER_LIB}${DIAG_LIB}
  const covered = (el, r) => {
    const x = (Math.max(0, r.left) + Math.min(vw, r.right)) / 2, y = (Math.max(0, r.top) + Math.min(vh, r.bottom)) / 2;
    const layers = [];
    for (const e of document.elementsFromPoint(x, y)) {
      if (e === el || el.contains(e) || e.contains(el)) break;
      const l = layerOf(e, el);
      if (!layers.includes(l)) layers.push(l);
    }
    if (!layers.length) return null;
    const top = layers[0];
    const more = layers.length > 1 ? " and " + (layers.length - 1) + " more layer" + (layers.length > 2 ? "s" : "") : "";
    const cs = closers(top);
    const kind = isDialog(top) ? "dialog" : "popup";
    if (cs.length) {
      const t = title(top);
      const m = said(top, t);
      return { text: "element is covered by " + kind + (t ? " " + q(t) : "") + " " + tag(top) + (m ? " page says: " + q(m) : "") + more + " (at " + Math.round(x) + "," + Math.round(y) + "); " + closeStep(top, pick(top)), step: true };
    }
    // A backdrop: the modal's own box is elsewhere, above it. Found by hit-testing a grid (the page may be huge and
    // the modal appended last): whatever is hit above the backdrop belongs to the modal.
    const tb = box(top);
    if (tb && tb.width * tb.height >= 0.3 * vw * vh) {
      const above = [];
      for (let gy = 1; gy < 8; gy++) for (let gx = 1; gx < 8; gx++) {
        const stack = document.elementsFromPoint((vw * gx) / 8, (vh * gy) / 8);
        const i = stack.findIndex((e) => e === top || top.contains(e));
        if (i <= 0) continue;
        const l = layerOf(stack[0], top);
        if (l && l !== top && !l.contains(top) && !above.includes(l)) above.push(l);
      }
      let best = null;
      for (const l of above) { if (closers(l).length) { best = l; break; } }
      if (!best && above.length) {
        const f = above.find((l) => l.nodeName === "IFRAME");
        if (f) return { text: "a modal is open in " + tag(f) + " (a frame); its backdrop " + tag(top) + " covers the page; close it first (its button is inside the frame: take a snapshot to find it), then retry", step: true };
      }
      if (best) {
        const t = title(best);
        const m = said(best, t);
        return { text: "a modal is open: " + (t ? q(t) + " " : "") + tag(best) + (m ? " page says: " + q(m) : "") + "; its backdrop " + tag(top) + " covers the page; " + closeStep(best, pick(best)), step: true };
      }
    }
    const t = title(top);
    // 305: what exactly is on top (its selector, the element at the point) and whether it opened under the pointer.
    const at = document.elementFromPoint(x, y);
    const ts = sel(top);
    const inner = at && at !== top && top.contains(at) ? ", at its " + tag(at) + (label(at) ? " " + q(short(label(at), 30)) : "") : "";
    const hov = Array.from(document.querySelectorAll(":hover")).pop();
    const under = !!hov && hov !== document.body && hov !== document.documentElement && top.contains(hov);
    const step = under ? "it is open under the agent's pointer (a menu that opens on hover): move the pointer off it (page.mouse.move to an empty spot), then retry" : ${JSON.stringify(COVER_NEXT_STEP)};
    return { text: "element is covered by " + tag(top) + (t ? " " + q(t) : "") + (ts ? " (selector " + q(ts) + ")" : "") + inner + more + " (at " + Math.round(x) + "," + Math.round(y) + "); " + step, step: false };
  };

  const drawn = (n) => { const r = document.createRange(); r.selectNodeContents(n); const b = r.getBoundingClientRect(); return b.width > 0 && b.height > 0 ? { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2), w: b.width, h: b.height } : null; };
  const boxless = (el) => {
    // inside something hidden (a closed menu)
    for (let n = el.parentElement; n && n !== document.body; n = n.parentElement) {
      const s = st(n);
      if (s.display === "none" || s.visibility === "hidden") {
        const owner = n.parentElement;
        const hidden = "element is inside " + tag(n) + " that is not shown (" + (s.display === "none" ? "display: none" : "visibility: hidden") + ")";
        // A menu: a list or menu box under an item (li, nav entry) — not a whole hidden page section or dialog.
        const cn = typeof n.className === "string" ? n.className : "";
        const menuish =
          !!owner && owner !== document.body &&
          (/^(UL|OL|MENU|NAV)$/.test(n.nodeName) || /menu|listbox/.test(n.getAttribute("role") || "") || /(^|[-_\\s])(menu|sub|dep\\d?|depth\\d?|gnb|lnb|dropdown|drop)([-_\\s\\d]|$)/i.test(cn)) &&
          (/^(LI|NAV)$/.test(owner.nodeName) || /menuitem/.test(owner.getAttribute("role") || "")) &&
          n.querySelectorAll("*").length < 400;
        if (!menuish) return { text: hidden, step: false };
        const why = hidden + "; it is probably a menu that opens on hover";
        const head = Array.from(owner.childNodes).find((c) => c !== n && ws(c.textContent));
        const ol = head ? short(ws(head.textContent), 30) : "";
        const at = head ? (head.nodeType === 3 ? drawn(head) : box(head) ? drawn(head) || null : drawn(head)) : null;
        const os = box(owner) ? sel(owner) : null;
        const how = os ? "page.hover(" + q(os) + ")" : at ? "page.mouse.move(" + at.x + ", " + at.y + ")" : "";
        const fallback = os ? { kind: "hover", owner: os, ownerText: ol } : at ? { kind: "hover", x: at.x, y: at.y, ownerText: ol } : undefined;
        return { text: why + (how ? ": open it first with " + how + (ol ? " (over " + q(ol) + ")" : "") + ", then click" : ""), step: !!how, fallback };
      }
    }
    // a check box or radio the page draws itself
    if (el.nodeName === "INPUT" && /^(checkbox|radio)$/.test(el.type)) {
      const lab = Array.from(el.labels || []).find(shown);
      const kind = el.type === "radio" ? "radio button" : "check box";
      if (lab) {
        const s = sel(lab);
        if (s) {
          // Safe to click instead: the label is this input's own, has no link or other control inside, and a click at its
          // middle reaches it.
          const lr = lab.getBoundingClientRect();
          const hit = document.elementFromPoint(lr.left + lr.width / 2, lr.top + lr.height / 2);
          const own = Array.from(el.labels || []).includes(lab);
          const other = Array.from(lab.querySelectorAll("a,button,select,textarea,input,[role=button],[role=link]")).some((c) => c !== el);
          const input = sel(el);
          const fallback = own && !other && hit && (hit === lab || lab.contains(hit)) && input ? { kind: "label", label: s, labelText: short(label(lab), 30), input, type: el.type, checked: !!el.checked } : undefined;
          return { text: "element is a hidden " + kind + " (the page draws its own); click its label instead: page.click(" + q(s) + ") (" + q(short(label(lab), 30)) + ")", step: true, fallback };
        }
      }
      let w = el.parentElement;
      while (w && w !== document.body && !shown(w)) w = w.parentElement;
      if (w && w !== document.body) { const s = sel(w); if (s) return { text: "element is a hidden " + kind + " (the page draws its own); click the visible box around it: page.click(" + q(s) + ")", step: true }; }
    }
    // no box, but its text is drawn
    const at = drawn(el);
    if (at) {
      let menu = "";
      for (let p = el.parentElement, i = 0; p && p !== document.body && i < 3 && !menu; p = p.parentElement, i++) {
        const sub = Array.from(p.children).find((c) => c !== el && !c.contains(el) && st(c).display === "none" && c.querySelector("a,[role=menuitem],li"));
        if (sub) {
          const items = Array.from(sub.querySelectorAll("a,[role=menuitem]")).map((a) => short(ws(a.textContent), 20)).filter(Boolean).slice(0, 4).join(", ");
          menu = "; it has a hidden menu " + tag(sub) + (items ? " (" + items + ")" : "") + " that probably opens on hover: page.mouse.move(" + at.x + ", " + at.y + ") opens it";
        }
      }
      return { text: "element has a zero-sized box, but its text is drawn at (" + at.x + "," + at.y + "); page.mouse.click(" + at.x + ", " + at.y + ") reaches it" + menu, step: true };
    }
    return null;
  };

  for (const el of els) {
    if (!el || !el.isConnected) continue;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0 || el.nodeName === "INPUT" && /^(checkbox|radio)$/.test(el.type) && (Number(st(el).opacity) === 0 || st(el).visibility === "hidden")) {
      const d = boxless(el);
      if (d) return d;
      continue;
    }
    if (r.bottom <= 0 || r.top >= vh || r.right <= 0 || r.left >= vw) continue;
    const d = covered(el, r);
    if (d) return d;
  }
  return null;
})()`;

interface Track {
  fallback?: Fallback;
  sid: string;
  clientId: string;
  /** `Runtime.evaluate` containing this (selectors), or `Accessibility.getFullAXTree` (role locators). */
  elements?: string;
  text: string;
  firstAt: number;
  lastAt: number;
  step: boolean;
  /** Armed early failure (until). */
  armedUntil: number;
}

/** Blocker probe answers and the early failure (see the module comment). */
export class BlockedActions {
  private readonly tracks = new Map<string, Track>();
  private readonly now: () => number;

  constructor(
    private readonly worlds: ProbeWorlds,
    private readonly options: { fast?: boolean; fastMs?: number; now?: () => number } = {},
  ) {
    this.now = options.now ?? Date.now;
  }

  /**
   * The blocker probe's reply (after the SDK's own answer came back from Chrome): the reason is replaced with the
   * diagnosis when there is one, and the early failure is armed when it held long enough.
   */
  async probe(ctx: InterceptContext, reply: Record<string, unknown>): Promise<Record<string, unknown>> {
    const sid = ctx.command.sessionId;
    const params = ctx.command.params as Record<string, unknown> | undefined;
    const r = reply?.result as { type?: string; value?: unknown } | undefined;
    if (!sid || !r || typeof r.value !== "string" || typeof params?.expression !== "string") return reply;
    const elements = blockerElements(params.expression);
    if (!elements) return reply;
    const found = await this.run(ctx, sid, (contextId) => ({ method: "Runtime.evaluate", params: { expression: DIAG(elements), contextId, returnByValue: true, awaitPromise: false } }));
    // The SDK's own words stay first (callers match them), the diagnosis follows.
    const d = found && { ...found, text: `${r.value}; ${found.text}` };
    if (!this.track(ctx, `e\n${sid}\n${elements}`, sid, elements, d)) return reply;
    return { ...reply, result: { ...r, value: d!.text } };
  }

  /** The SDK's diagnostics of an ambiguous match (main frame only): visible matches first, with selectors. */
  async matchDiagnostics(ctx: InterceptContext): Promise<InterceptDecision | undefined> {
    const sid = ctx.command.sessionId;
    const params = ctx.command.params as Record<string, unknown> | undefined;
    const elements = matchDiagnosticsElements(params);
    if (!sid || !elements || params?.contextId !== undefined) return undefined;
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const contextId = await this.worlds.world(ctx, sid, attempt > 0);
        if (contextId === undefined) return undefined;
        const r = (await ctx.forward("Runtime.evaluate", { expression: MATCHES(elements), contextId, returnByValue: true, awaitPromise: false }, sid).catch(() => undefined)) as
          | { result?: { value?: { visible?: unknown; candidates?: unknown } }; exceptionDetails?: unknown }
          | undefined;
        if (!r || r.exceptionDetails) continue;
        const v = r.result?.value;
        if (typeof v?.visible !== "number" || !Array.isArray(v.candidates)) return undefined;
        return { kind: "respond", result: r as Record<string, unknown> };
      }
    } catch {
      /* the SDK's own */
    }
    return undefined;
  }

  /** A role locator's per-match call (`isRoleProbe`): its `blocker` gets the diagnosis. */
  async roleProbe(ctx: InterceptContext): Promise<InterceptDecision | undefined> {
    const sid = ctx.command.sessionId;
    const params = ctx.command.params as Record<string, unknown>;
    if (!sid) return undefined;
    let reply: { result?: { value?: { actionable?: boolean; blocker?: unknown } } };
    try {
      reply = (await ctx.forward("Runtime.callFunctionOn", params, sid)) as typeof reply;
    } catch {
      return undefined;
    }
    const v = reply?.result?.value;
    if (!v || typeof v !== "object" || v.actionable !== false || typeof v.blocker !== "string") return { kind: "respond", result: reply as Record<string, unknown> };
    const described = (await ctx.forward("DOM.describeNode", { objectId: params.objectId }, sid).catch(() => undefined)) as { node?: { backendNodeId?: number } } | undefined;
    const backendNodeId = described?.node?.backendNodeId;
    if (!Number.isInteger(backendNodeId)) return { kind: "respond", result: reply as Record<string, unknown> };
    const found = await this.run(ctx, sid, async (contextId) => {
      const resolved = (await ctx.forward("DOM.resolveNode", { backendNodeId, executionContextId: contextId }, sid).catch(() => undefined)) as { object?: { objectId?: string } } | undefined;
      const objectId = resolved?.object?.objectId;
      return objectId ? { method: "Runtime.callFunctionOn", params: { objectId, functionDeclaration: `function () { return ${DIAG("[this]")}; }`, returnByValue: true, awaitPromise: false }, release: objectId } : undefined;
    });
    const d = found && { ...found, text: `${v.blocker}; ${found.text}` };
    if (!this.track(ctx, `r\n${sid}\n${backendNodeId}`, sid, undefined, d)) return { kind: "respond", result: reply as Record<string, unknown> };
    return { kind: "respond", result: { ...reply, result: { ...reply.result, value: { ...v, blocker: d!.text } } } };
  }

  /**
   * The SDK's point call answered "element is not visible" (a ref or handle on an element without a box): the
   * diagnosis, and `fail` once it held long enough (the caller then answers this call with an exception, which the SDK
   * does not retry).
   */
  async pointNotVisible(ctx: InterceptContext, sid: string, objectId: string, sdk = "element is not visible"): Promise<{ text: string; fail: string | undefined } | undefined> {
    const described = (await ctx.forward("DOM.describeNode", { objectId }, sid).catch(() => undefined)) as { node?: { backendNodeId?: number } } | undefined;
    const backendNodeId = described?.node?.backendNodeId;
    if (!Number.isInteger(backendNodeId)) return undefined;
    const found = await this.run(ctx, sid, async (contextId) => {
      const resolved = (await ctx.forward("DOM.resolveNode", { backendNodeId, executionContextId: contextId }, sid).catch(() => undefined)) as { object?: { objectId?: string } } | undefined;
      const iso = resolved?.object?.objectId;
      return iso ? { method: "Runtime.callFunctionOn", params: { objectId: iso, functionDeclaration: `function () { return ${DIAG("[this]")}; }`, returnByValue: true, awaitPromise: false }, release: iso } : undefined;
    });
    const d = found && { ...found, text: `${sdk}; ${found.text}` };
    const key = `p\n${sid}\n${backendNodeId}`;
    if (!this.track(ctx, key, sid, undefined, d)) return undefined;
    const t = this.tracks.get(key)!;
    if (t.armedUntil < this.now()) return { text: d!.text, fail: undefined };
    this.tracks.delete(key);
    return { text: d!.text, fail: earlyFailure(t.lastAt - t.firstAt, d!.text, d!.fallback) };
  }

  /** Any other `Runtime.evaluate` or an `Accessibility.getFullAXTree`: the next attempt of an armed resolution fails at once. */
  next(ctx: InterceptContext): InterceptDecision | undefined {
    if (!this.tracks.size) return undefined;
    const sid = ctx.command.sessionId;
    if (!sid) return undefined;
    const ax = ctx.command.method === "Accessibility.getFullAXTree";
    const e = (ctx.command.params as Record<string, unknown> | undefined)?.expression;
    if (!ax && typeof e !== "string") return undefined;
    const now = this.now();
    for (const [key, t] of this.tracks) {
      if (t.sid !== sid || t.clientId !== ctx.clientId || t.armedUntil < now) continue;
      if (key.startsWith("p\n")) continue; // point calls fail on their own call
      if (ax ? t.elements !== undefined : t.elements === undefined || !(e as string).includes(t.elements)) continue;
      this.tracks.delete(key);
      return { kind: "error", code: -32000, message: earlyFailure(t.lastAt - t.firstAt, t.text, t.fallback) };
    }
    return undefined;
  }

  forget(sessionId: string): void {
    for (const [k, t] of this.tracks) if (t.sid === sessionId) this.tracks.delete(k);
  }

  /** Records a diagnosis; `false` when there is none. */
  private track(ctx: InterceptContext, key: string, sid: string, elements: string | undefined, d: Diagnosis | undefined): boolean {
    const now = this.now();
    if (!d) {
      this.tracks.delete(key);
      return false;
    }
    let t = this.tracks.get(key);
    if (!t || t.text !== d.text || now - t.lastAt > ACTION_GAP_MS) {
      t = { sid, clientId: ctx.clientId, elements, text: d.text, firstAt: now, lastAt: now, step: d.step, armedUntil: 0, ...(d.fallback ? { fallback: d.fallback } : {}) };
      this.tracks.set(key, t);
      if (this.tracks.size > 200) this.tracks.delete(this.tracks.keys().next().value as string);
    }
    t.lastAt = now;
    if (this.options.fast !== false && t.step && now - t.firstAt >= (this.options.fastMs ?? FAST_BLOCK_MS)) t.armedUntil = now + ARM_MS;
    return true;
  }

  /** Runs the diagnosis in the isolated world (once more in a fresh one when the context is gone). */
  private async run(
    ctx: InterceptContext,
    sid: string,
    call: (contextId: number) => { method: string; params: Record<string, unknown>; release?: string } | undefined | Promise<{ method: string; params: Record<string, unknown>; release?: string } | undefined>,
  ): Promise<Diagnosis | undefined> {
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const contextId = await this.worlds.world(ctx, sid, attempt > 0);
        if (contextId === undefined) return undefined;
        const c = await call(contextId);
        if (!c) continue;
        let r: { result?: { value?: unknown }; exceptionDetails?: { text?: string; exception?: { description?: string } } } | undefined;
        try {
          r = (await ctx.forward(c.method, c.params, sid).catch(() => undefined)) as typeof r;
        } finally {
          if (c.release) void ctx.forward("Runtime.releaseObject", { objectId: c.release }, sid).catch(() => undefined);
        }
        if (!r) continue;
        if (r.exceptionDetails) {
          if (/context|Cannot find/i.test(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text ?? "")) continue;
          return undefined;
        }
        const v = r.result?.value as Diagnosis | null | undefined;
        return v && typeof v.text === "string" ? { text: v.text, step: !!v.step, ...(v.fallback && typeof v.fallback === "object" ? { fallback: v.fallback } : {}) } : undefined;
      }
    } catch {
      /* nothing to say */
    }
    return undefined;
  }
}

export { isBlockerProbe };
