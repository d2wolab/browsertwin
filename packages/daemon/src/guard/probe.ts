/**
 * Reads the element an agent action targets, in the daemon's isolated world (nothing runs in the page's main world,
 * nothing the page can hook). Read-only: no writes, no events, no focus change.
 *
 * @module
 */

import type { InterceptContext } from "@wwt/protocol";

import type { ProbeWorlds } from "../sdk-host/probe-world.js";

/** What the guard knows about a target element. */
export interface TargetInfo {
  /** ARIA role (explicit or the usual implicit one), or the tag name. */
  role: string;
  /** Name: accessible name (aria-labelledby, aria-label) → visible text → label → placeholder → title → alt; cut to 80 characters. */
  name: string;
  /** A submit control of a form (button type=submit in a form, input type=submit/image). */
  submit?: boolean;
  /** Inside a `<form>`. */
  inForm?: boolean;
  /** A text field. */
  editable?: boolean;
  /** A field for secrets (passwords, one-time codes, card data …): typed text is masked in the log. */
  secret?: boolean;
  /** Labels of the options a select call picks (`page.selectOption`), cut to 80 characters. */
  option?: string;
  /** The point is inside a frame BrowserTwin cannot read (another site). */
  frame?: boolean;
  /** `host` of that frame, when known. */
  frameSite?: string;
}

/**
 * Shared helpers of the probe functions (inlined into each). The target of a point is the nearest actionable element
 * (button, link, ARIA widget role, form control, `[onclick]`, editable) or, for script-made buttons, the element a
 * pointer cursor starts at (at most 80 characters of text). Anything else has no name, so page text never matches.
 */
const DESCRIBE = `
  const SEL = 'button,a[href],[role=button],[role=link],[role=menuitem],[role=tab],[role=option],[role=checkbox],[role=radio],[role=switch],input,select,textarea,summary,label,[onclick],[contenteditable=""],[contenteditable=true]';
  const SECRET_AC = /^(current-password|new-password|one-time-code|cc-.*)$/i;
  const SECRET_NAME = /(pass|pwd|pin|otp|token|secret|card|cvc|cvv|ssn|비밀번호|인증번호|보안)/i;
  const implicitRole = (el) => {
    const tag = el.tagName.toLowerCase();
    const type = String(el.getAttribute('type') || '').toLowerCase();
    if (tag === 'a') return 'link';
    if (tag === 'button' || tag === 'summary') return 'button';
    if (tag === 'select') return 'combobox';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'input') {
      if (['submit', 'button', 'reset', 'image'].includes(type)) return 'button';
      if (type === 'checkbox') return 'checkbox';
      if (type === 'radio') return 'radio';
      return 'textbox';
    }
    if (el.isContentEditable === true) return 'textbox';
    if (el.hasAttribute('onclick') && tag !== 'label') return 'clickable';
    return tag;
  };
  const own = (el) => {
    // Text of an element without the text of controls inside it (a <label> around a <select> would list every option).
    const out = [];
    const w = el.ownerDocument.createTreeWalker(el, 4);
    for (let n = w.nextNode(); n; n = w.nextNode()) {
      const c = n.parentElement && n.parentElement.closest('select,textarea,button,script,style');
      if (c && c !== el && el.contains(c)) continue;
      out.push(n.nodeValue);
    }
    return out.join(' ');
  };
  const altOf = (el) => {
    const a = el.getAttribute('alt');
    if (a && a.trim()) return a;
    if (!el.querySelector) return '';
    const img = el.querySelector('img[alt]:not([alt=""])');
    if (img) return img.getAttribute('alt');
    const named = el.querySelector('[aria-label]:not([aria-label=""])');
    if (named) return named.getAttribute('aria-label');
    const st = el.querySelector('svg title');
    return st ? st.textContent || '' : '';
  };
  // Name order: accessible name (aria-labelledby, aria-label) → visible text (never what was typed into a
  // field) → label → placeholder → title → alt (own, or of an icon inside). The name attribute is not a name ("q").
  const textOf = (el) => {
    const by = el.getAttribute('aria-labelledby');
    if (by) {
      const t = by.split(/\\s+/).map((id) => { const n = el.ownerDocument.getElementById(id); return n ? n.textContent : ''; }).join(' ');
      if (t.trim()) return t;
    }
    const aria = el.getAttribute('aria-label');
    if (aria && aria.trim()) return aria;
    const tag = el.tagName.toLowerCase();
    const type = String(el.getAttribute('type') || '').toLowerCase();
    const field = tag === 'input' || tag === 'textarea' || tag === 'select' || el.isContentEditable === true;
    if (tag === 'input' && ['submit', 'button', 'reset'].includes(type) && String(el.value || '').trim()) return el.value;
    if (!field) {
      const t = el.innerText || el.textContent || '';
      if (t.trim()) return t;
    }
    if (field && el.labels) for (const l of el.labels) { const t = own(l); if (t.trim()) return t; }
    for (const k of ['placeholder', 'title']) { const v = el.getAttribute(k); if (v && v.trim()) return v; }
    const alt = altOf(el);
    if (alt.trim()) return alt;
    return tag === 'input' && (type === 'submit' || type === 'reset') ? type : '';
  };
  const optionsOf = (el, choices) => {
    // Labels of the options page.selectOption picks (its own matching: value or label, or {value, label, index}).
    let sel = el.tagName.toLowerCase() === 'select' ? el : (el.control && el.control.tagName.toLowerCase() === 'select' ? el.control : el.querySelector && el.querySelector('select'));
    if (!sel || !Array.isArray(choices)) return '';
    const opts = Array.from(sel.options);
    const out = [];
    for (const c of choices.slice(0, 3)) {
      const i = opts.findIndex((o, k) => typeof c === 'string' ? o.value === c || o.label === c : c && (c.value === undefined || o.value === c.value) && (c.label === undefined || o.label === c.label) && (c.index === undefined || k === c.index));
      if (i >= 0) out.push(String(opts[i].label || opts[i].text || ''));
    }
    return out.join(', ').replace(/\\s+/g, ' ').trim().slice(0, 80);
  };
  const pointerOrigin = (start) => {
    // The element a pointer cursor starts at (script-made buttons without a role): its parent has no pointer cursor.
    const view = start.ownerDocument.defaultView;
    for (let n = start, i = 0; n && n.nodeType === 1 && i < 8; n = n.parentElement, i++) {
      if (view.getComputedStyle(n).cursor !== 'pointer') continue;
      const p = n.parentElement;
      if (p && view.getComputedStyle(p).cursor === 'pointer') continue;
      return n;
    }
    return null;
  };
  const describe = (start) => {
    if (!start || start.nodeType !== 1) return { role: '', name: '' };
    let el = start.closest && start.closest(SEL);
    if (!el) {
      const p = pointerOrigin(start);
      if (p && String(p.innerText || '').trim().length <= 80) el = p;
    }
    if (!el) return { role: start.tagName.toLowerCase(), name: String(start.getAttribute('aria-label') || '').slice(0, 80) };
    // A click on a <label> acts on its control: role and name of the control (the label is its name).
    if (el.tagName.toLowerCase() === 'label' && el.control) el = el.control;
    const tag = el.tagName.toLowerCase();
    const type = String(el.getAttribute('type') || '').toLowerCase();
    const role = (el.getAttribute('role') || (el.matches(SEL) ? implicitRole(el) : 'clickable')).toLowerCase();
    const form = el.form || (el.closest && el.closest('form'));
    const submit = (tag === 'button' && (type === '' || type === 'submit') && !!form) || (tag === 'input' && (type === 'submit' || type === 'image'));
    const editable = tag === 'textarea' || el.isContentEditable === true || (tag === 'input' && !['submit', 'button', 'reset', 'image', 'checkbox', 'radio', 'file', 'range', 'color', 'hidden'].includes(type));
    const ac = String(el.getAttribute('autocomplete') || '');
    const ident = [el.getAttribute('name'), el.id, el.getAttribute('aria-label'), el.getAttribute('placeholder')].filter(Boolean).join(' ');
    const secret = editable && (type === 'password' || SECRET_AC.test(ac) || SECRET_NAME.test(ident));
    const name = String(textOf(el)).replace(/\\s+/g, ' ').trim().slice(0, 80);
    return { role, name, submit, inForm: !!form, editable, secret };
  };`;

/** Element at a CSS point of the top frame (descends into same-site frames). */
export const POINT_FN = `function (x, y) {${DESCRIBE}
  let doc = document, ox = 0, oy = 0, el = null;
  for (let i = 0; i < 6; i++) {
    el = doc.elementFromPoint(x - ox, y - oy);
    if (!el) break;
    if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') {
      let d = null;
      try { d = el.contentDocument; } catch (e) { d = null; }
      if (!d) { let s = ''; try { s = new URL(el.src, location.href).host; } catch (e) {} return { role: 'frame', name: '', frame: true, frameSite: s }; }
      const r = el.getBoundingClientRect();
      ox += r.left + el.clientLeft; oy += r.top + el.clientTop; doc = d;
      continue;
    }
    break;
  }
  return describe(el);
}`;

/** The focused element (through shadow roots and same-site frames). */
export const FOCUS_FN = `function () {${DESCRIBE}
  let a = document.activeElement;
  for (let i = 0; i < 12 && a; i++) {
    if (a.shadowRoot && a.shadowRoot.activeElement) { a = a.shadowRoot.activeElement; continue; }
    if (a.tagName === 'IFRAME' || a.tagName === 'FRAME') {
      let d = null;
      try { d = a.contentDocument; } catch (e) { d = null; }
      if (!d) return { role: 'frame', name: '', frame: true };
      a = d.activeElement; continue;
    }
    break;
  }
  if (!a || a === document.body || a === document.documentElement) return { role: '', name: '' };
  return describe(a);
}`;

/** The element itself (`this`); with `choices` (page.selectOption's argument) also the labels of those options. */
export const THIS_FN = `function (choices) {${DESCRIBE}
  const d = describe(this);
  const o = optionsOf(this, choices);
  if (o) d.option = o;
  return d;
}`;

const asInfo = (v: unknown): TargetInfo | undefined => {
  if (!v || typeof v !== "object") return undefined;
  const o = v as Record<string, unknown>;
  const info: TargetInfo = { role: String(o.role ?? ""), name: String(o.name ?? "") };
  for (const k of ["submit", "inForm", "editable", "secret", "frame"] as const) if (o[k] === true) info[k] = true;
  if (typeof o.frameSite === "string" && o.frameSite) info.frameSite = o.frameSite;
  if (typeof o.option === "string" && o.option) info.option = o.option;
  return info;
};

/** Reads elements for the guard. Every failure answers `undefined` (the caller decides what that means). */
export class TargetProbe {
  constructor(private readonly worlds: ProbeWorlds) {}

  private async evalIn(ctx: InterceptContext, fn: string, args: unknown[]): Promise<TargetInfo | undefined> {
    const sid = ctx.command.sessionId;
    if (!sid || !ctx.targetId) return undefined;
    for (let attempt = 0; attempt < 2; attempt++) {
      const contextId = await this.worlds.world(ctx, sid, attempt > 0);
      if (contextId === undefined) return undefined;
      try {
        const r = (await ctx.forward(
          "Runtime.callFunctionOn",
          { functionDeclaration: fn, executionContextId: contextId, arguments: args.map((value) => ({ value })), returnByValue: true },
          sid,
        )) as { result?: { value?: unknown }; exceptionDetails?: unknown };
        if (r?.exceptionDetails) return undefined;
        return asInfo(r?.result?.value);
      } catch (error) {
        if (!/context|Cannot find/i.test(String((error as Error)?.message ?? error))) return undefined;
      }
    }
    return undefined;
  }

  /** Element under a CSS point of the tab. */
  atPoint(ctx: InterceptContext, x: number, y: number): Promise<TargetInfo | undefined> {
    return this.evalIn(ctx, POINT_FN, [x, y]);
  }

  /** Focused element of the tab. */
  focused(ctx: InterceptContext): Promise<TargetInfo | undefined> {
    return this.evalIn(ctx, FOCUS_FN, []);
  }

  /** Element of a main-world object id (moved to the isolated world through its backend node id); `choices`: see {@link THIS_FN}. */
  async ofObject(ctx: InterceptContext, objectId: string, choices?: unknown): Promise<TargetInfo | undefined> {
    const sid = ctx.command.sessionId;
    if (!sid) return undefined;
    try {
      const contextId = await this.worlds.world(ctx, sid, false);
      if (contextId === undefined) return undefined;
      const d = (await ctx.forward("DOM.describeNode", { objectId }, sid)) as { node?: { backendNodeId?: number } };
      const backendNodeId = d?.node?.backendNodeId;
      if (typeof backendNodeId !== "number") return undefined;
      const r = (await ctx.forward("DOM.resolveNode", { backendNodeId, executionContextId: contextId }, sid)) as { object?: { objectId?: string } };
      const iso = r?.object?.objectId;
      if (!iso) return undefined;
      try {
        const v = (await ctx.forward("Runtime.callFunctionOn", { functionDeclaration: THIS_FN, objectId: iso, arguments: [{ value: choices ?? null }], returnByValue: true }, sid)) as {
          result?: { value?: unknown };
        };
        return asInfo(v?.result?.value);
      } finally {
        void ctx.forward("Runtime.releaseObject", { objectId: iso }, sid).catch(() => undefined);
      }
    } catch {
      return undefined;
    }
  }
}
