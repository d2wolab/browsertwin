/**
 * Tab-side co-work helper: one CDP isolated world per tab (never the page's main world,
 * never `Runtime.enable`).
 *
 * - Grey suggestion text: a zero-size host with a closed shadow root, attached only while a
 *   text preview is shown and removed at once afterwards (option "layer"). With `layer: false`
 *   nothing is added to the page.
 * - Keys: a passive capture `keydown` listener in the isolated world. It never calls
 *   `preventDefault`: → is taken only when the caret is at the end of the field (no default
 *   action), ← only at the start; Esc / printable keys / Backspace decline. During IME
 *   composition nothing is taken. Click previews take → only when nothing editable has focus and
 *   the page cannot scroll sideways (again: no default action).
 *
 * @module
 */

import type { InternalSession } from "@wwt/protocol";

import type { CoworkPage, PreviewKeys } from "./controller.js";

/** Isolated world name. */
export const COWORK_WORLD = "wwt-cowork";

/** Source evaluated once per world: installs `globalThis.__wwtCowork`. Exported for tests. */
export const COWORK_WORLD_SOURCE = String.raw`(() => {
  const g = globalThis;
  if (g.__wwtCowork) return true;
  const st = { mode: null, outcome: null, el: null, host: null, selAll: false };
  const editable = (el) => !!el && (el.isContentEditable ||
    (el.tagName === "TEXTAREA" && !el.readOnly && !el.disabled) ||
    (el.tagName === "INPUT" && !el.readOnly && !el.disabled && /^(text|search|email|url|tel|password|number|)$/i.test(el.getAttribute("type") || "")));
  const deep = () => { let a = document.activeElement; while (a && a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement; return a; };
  const caret = (el) => {
    if (el.isContentEditable) {
      const s = getSelection(); if (!s || !s.rangeCount || !s.isCollapsed) return { end: false, start: false };
      const r = document.createRange(); r.selectNodeContents(el); const a = r.cloneRange();
      a.setStart(s.focusNode, s.focusOffset); const b = r.cloneRange(); b.setEnd(s.focusNode, s.focusOffset);
      return { end: a.toString().length === 0, start: b.toString().length === 0 };
    }
    let ss, se; try { ss = el.selectionStart; se = el.selectionEnd; } catch { return { end: false, start: false }; }
    if (ss == null) return { end: true, start: false };
    const len = el.value.length;
    return { end: se === len && (ss === se || ss === 0), start: ss === 0 && se === 0, all: ss === 0 && se === len && len > 0 };
  };
  const hScroll = () => { const s = document.scrollingElement || document.documentElement; return s.scrollWidth > s.clientWidth + 1; };
  addEventListener("keydown", (e) => {
    if (!st.mode || st.outcome || !e.isTrusted) return;
    if (e.isComposing || e.keyCode === 229) return;
    if (e.ctrlKey || e.altKey || e.metaKey) return;
    const el = deep();
    if (st.mode === "text") {
      if (el !== st.el) return;
      if (e.key === "ArrowRight" && !e.shiftKey) { const c = caret(el); if (c.end) { st.selAll = !!c.all; st.outcome = "accept"; } }
      else if (e.key === "ArrowLeft" && !e.shiftKey) { if (caret(el).start) st.outcome = "back"; }
      else if (e.key === "Escape" || e.key === "Backspace" || e.key === "Delete" || e.key === "Enter" || e.key.length === 1) st.outcome = "decline";
    } else if (st.mode === "click") {
      if (e.key === "Escape") st.outcome = "decline";
      else if (e.key === "ArrowRight" && !e.shiftKey && !editable(el) && !hScroll()) st.outcome = "accept";
    }
  }, true);
  const clear = () => { if (st.host) { st.host.remove(); st.host = null; } };
  g.__wwtCowork = {
    editableAt(x, y) { let el = document.elementFromPoint(x, y); while (el && el.shadowRoot) { const i = el.shadowRoot.elementFromPoint(x, y); if (!i || i === el) break; el = i; } return editable(el) || !!(el && el.closest && el.closest("label") && editable(el.closest("label").control)); },
    beginText(text, layer) {
      clear(); st.outcome = null; st.mode = null; st.selAll = false;
      const el = deep(); if (!editable(el)) return false;
      st.el = el; st.mode = "text";
      if (layer) {
        const host = document.createElement("div"); host.setAttribute("aria-hidden", "true");
        host.style.cssText = "position:fixed;left:0;top:0;width:0;height:0;z-index:2147483647;pointer-events:none";
        const root = host.attachShadow({ mode: "closed" });
        const cs = getComputedStyle(el), r = el.getBoundingClientRect();
        const span = document.createElement("span"); span.textContent = text;
        let left, top, chip = true;
        if (el.tagName === "INPUT") {
          const c = document.createElement("canvas").getContext("2d"); c.font = cs.font;
          const w = c.measureText(el.value).width;
          const padL = parseFloat(cs.paddingLeft) + parseFloat(cs.borderLeftWidth);
          left = r.left + padL + w - el.scrollLeft; top = r.top + parseFloat(cs.paddingTop) + parseFloat(cs.borderTopWidth);
          chip = left > r.right - 8;
        }
        if (chip) { left = r.left; top = r.bottom + 2; }
        span.style.cssText = "position:fixed;white-space:pre;pointer-events:none;font:" + cs.font + ";left:" + left + "px;top:" + top + "px;" +
          (chip ? "background:rgba(37,99,235,.10);color:rgba(30,41,59,.70);border-radius:4px;padding:1px 6px" : "color:rgba(100,116,139,.75);line-height:" + cs.lineHeight + ";max-width:" + Math.max(0, r.right - left - 4) + "px;overflow:hidden");
        root.appendChild(span); document.documentElement.appendChild(host); st.host = host;
      }
      return true;
    },
    beginClick() { clear(); st.el = null; st.outcome = null; st.mode = "click"; return true; },
    keys() { return st.outcome; },
    end(commit) {
      const el = st.el, selAll = st.selAll; clear(); st.mode = null; st.outcome = null; st.el = null; st.selAll = false;
      // → collapsed a select-all (the SDK's fill selects the old value first): select it again so the insert replaces it.
      if (commit && selAll && el && typeof el.setSelectionRange === "function") try { el.setSelectionRange(0, el.value.length); } catch {}
      return true;
    },
  };
  return true;
})()`;

/** Sessions by tab. */
export type SessionOf = (targetId: string) => Promise<InternalSession>;

/** {@link CoworkPage} over daemon-internal CDP sessions. */
export class CdpCoworkPage implements CoworkPage {
  private readonly contexts = new Map<string, number>();

  constructor(private readonly sessionOf: SessionOf) {}

  editableAt(targetId: string, x: number, y: number): Promise<boolean> {
    return this.call(targetId, `__wwtCowork.editableAt(${num(x)}, ${num(y)})`).then((v) => v === true, () => false);
  }

  beginText(targetId: string, text: string, options: { layer: boolean }): Promise<boolean> {
    return this.call(targetId, `__wwtCowork.beginText(${JSON.stringify(text)}, ${options.layer ? "true" : "false"})`).then((v) => v === true, () => false);
  }

  beginClick(targetId: string): Promise<boolean> {
    return this.call(targetId, `__wwtCowork.beginClick()`).then((v) => v === true, () => false);
  }

  async keys(targetId: string): Promise<PreviewKeys> {
    const v = await this.call(targetId, `__wwtCowork.keys()`).catch(() => null);
    return v === "accept" || v === "decline" || v === "back" ? { outcome: v } : {};
  }

  async end(targetId: string, options: { commit?: boolean } = {}): Promise<void> {
    await this.call(targetId, `__wwtCowork.end(${options.commit ? "true" : "false"})`).catch(() => {});
  }

  /** Evaluates in the tab's co-work world, (re)creating it after a navigation. */
  private async call(targetId: string, expression: string): Promise<unknown> {
    const s = await this.sessionOf(targetId);
    for (let attempt = 0; attempt < 2; attempt++) {
      let ctx = this.contexts.get(targetId);
      if (ctx === undefined) {
        const w = await s.send("Page.createIsolatedWorld", { frameId: targetId, worldName: COWORK_WORLD, grantUniveralAccess: false });
        ctx = w.executionContextId as number;
        await s.send("Runtime.evaluate", { expression: COWORK_WORLD_SOURCE, contextId: ctx, returnByValue: true });
        this.contexts.set(targetId, ctx);
      }
      try {
        const r = await s.send("Runtime.evaluate", { expression: `(${COWORK_WORLD_SOURCE}, ${expression})`, contextId: ctx, returnByValue: true });
        if (r.exceptionDetails) throw new Error(r.exceptionDetails.text ?? "evaluate failed");
        return r.result?.value;
      } catch (e) {
        // Context gone (navigation): drop it and create a fresh world once.
        this.contexts.delete(targetId);
        if (attempt === 1) throw e;
      }
    }
    return undefined;
  }

  /** Forgets a tab. */
  forget(targetId: string): void {
    this.contexts.delete(targetId);
  }
}

function num(n: number): string {
  return Number.isFinite(n) ? String(n) : "0";
}
