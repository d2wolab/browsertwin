/**
 * Clearer "covered" errors (seen in real use: six notice popups covered a form field and `page.fill`
 * failed with "element is not visible in the viewport" although the field was inside the viewport at top 418 of 813).
 *
 * The SDK (`packages/sdk`) finds an action point with one `Runtime.callFunctionOn` on the element
 * ({@link isPointCall}), repeated while it answers `{ scroll }`: the SDK wheels there (or once calls
 * `DOM.scrollIntoViewIfNeeded`) and gives up with "… is not visible in the viewport" when the request does not change.
 * A popup over the element or over its scroll box swallows those wheels, so the give-up names the wrong cause. When it
 * answers `{ error: "<x> intercepts pointer events" }` the cause is right but the next step is missing.
 *
 * This interceptor sends those calls itself and passes their answers through unchanged, except:
 * - the answer the SDK will give up on (its own retry rule is mirrored per element: {@link PointLoop}) is replaced by
 *   `{ error }` naming what covers the element (dialog name, role, id or class, how many layers) or where the element
 *   is (above / below the viewport, a scroll box that did not move), and what to do next;
 * - an "intercepts pointer events" error gets the next step appended.
 * The SDK then fails exactly as before (same error class, retry and code), only with this text after
 * "`page.<action>` failed: ". What covers the element is read in the daemon's isolated world (nothing the page can
 * hook). Anything unexpected: the SDK's own answer.
 *
 * @module
 */

import type { InterceptContext, InterceptDecision } from "@wwt/protocol";

import type { BlockedActions } from "./blocked.js";
import type { HoverAway } from "./cover-relay.js";
import type { ForegroundRescue } from "./foreground-tab.js";
import type { ProbeWorlds } from "./probe-world.js";

/** The SDK's point call (`resolveElementPoint`) and its viewport click-point form (`clickPointForElement`). */
export function isPointCall(params: Record<string, unknown> | undefined): boolean {
  const f = params?.functionDeclaration;
  if (typeof f !== "string" || typeof params?.objectId !== "string") return false;
  return f.includes("const scroll = scrollRequestForPoint(this, point);") || f.includes("return clickPointForElement(this, offset);");
}

/** The SDK's actionability blocker probe (`firstActionabilityBlocker`, a by-value string or null). */
export function isBlockerProbe(params: Record<string, unknown> | undefined): boolean {
  const e = params?.expression;
  return typeof e === "string" && e.includes('return describeHitTarget(interceptor) + " intercepts pointer events";') && e.includes("for (const element of Array.from(");
}

/** Appends the next step to a blocker probe's "… intercepts pointer events" answer (reply of `Runtime.evaluate`). */
export function withNextStep(reply: Record<string, unknown>): Record<string, unknown> {
  const r = reply?.result as { type?: string; value?: unknown } | undefined;
  if (!r || typeof r.value !== "string" || !r.value.endsWith(" intercepts pointer events")) return reply;
  return { ...reply, result: { ...r, value: `${r.value}; ${COVER_NEXT_STEP}` } };
}

/** The SDK's `AUTO_SCROLL_ATTEMPTS` (page-actions.ts): its last evaluate is attempt index 6. */
export const SDK_AUTO_SCROLL_ATTEMPTS = 6;

/** Next step appended to the SDK's "intercepts pointer events" text and to ours. */
export const COVER_NEXT_STEP = "close that window or popup first (or scroll it out of the way), then retry";

interface Wheel {
  x: number;
  y: number;
  deltaX: number;
  deltaY: number;
}

const same = (a: Wheel, b: Wheel) => Math.abs(a.x - b.x) < 1 && Math.abs(a.y - b.y) < 1 && Math.abs(a.deltaX - b.deltaX) < 1 && Math.abs(a.deltaY - b.deltaY) < 1;
const finite = (w: Wheel) => [w.x, w.y, w.deltaX, w.deltaY].every((n) => typeof n === "number" && Number.isFinite(n));

/** The SDK's `bringIntoView` retry rule, fed with its answers for one element. */
export class PointLoop {
  private attempt = -1;
  private previous: Wheel | undefined;
  private fellBack = false;

  /** Feeds one `{ scroll }` answer; `true` when the SDK gives up on it ("not visible in the viewport"). */
  scroll(w: Wheel): boolean {
    this.attempt++;
    if (this.attempt >= SDK_AUTO_SCROLL_ATTEMPTS || !finite(w)) return true;
    if (this.previous && same(this.previous, w)) {
      if (this.fellBack) return true;
      this.fellBack = true; // the SDK now tries DOM.scrollIntoViewIfNeeded and forgets the previous request
      this.previous = undefined;
      return false;
    }
    this.previous = w;
    return false;
  }
}

/** Runs on the element in the isolated world (`wheel`: the SDK's wheel point or null). Read-only. */
export const COVER_FN = `function (wheel) {
  if (!this.isConnected) return null;
  const vw = innerWidth, vh = innerHeight;
  const r = this.getBoundingClientRect();
  const where = r.bottom <= 0 ? "above" : r.top >= vh ? "below" : r.right <= 0 ? "left of" : r.left >= vw ? "right of" : "inside";
  const name = (e) => {
    const l = e.getAttribute && (e.getAttribute("aria-label") || e.getAttribute("title"));
    if (l) return l;
    const by = e.getAttribute && e.getAttribute("aria-labelledby");
    if (by) { const t = by.split(/\\s+/).map((id) => document.getElementById(id)?.textContent || "").join(" ").trim(); if (t) return t; }
    const h = e.querySelector && e.querySelector("h1,h2,h3,h4,[role=heading],strong,b");
    return (h?.textContent || "").trim();
  };
  const describe = (e) => {
    let m = e;
    for (; m; m = m.parentElement) if (m.getAttribute && (m.getAttribute("role") === "dialog" || m.getAttribute("role") === "alertdialog" || m.getAttribute("aria-modal") === "true" || m.nodeName === "DIALOG")) break;
    const t = m || e;
    const n = name(t).replace(/\\s+/g, " ").slice(0, 60);
    if (m) return 'dialog' + (n ? ' "' + n + '"' : "") + (t.id ? " (#" + t.id.slice(0, 60) + ")" : "");
    const tag = t.nodeName.toLowerCase();
    const role = t.getAttribute && t.getAttribute("role");
    const cls = typeof t.className === "string" ? t.className.trim().split(/\\s+/).filter(Boolean).slice(0, 2).map((c) => "." + c.slice(0, 40)).join("") : "";
    return "<" + tag + (t.id ? ' id="' + t.id.slice(0, 60) + '"' : "") + (role ? ' role="' + role.slice(0, 40) + '"' : "") + ">" + (!t.id && cls ? " " + cls : "") + (n ? ' "' + n + '"' : "");
  };
  // The layer that covers: the highest ancestor of the hit element that is not an ancestor of the target.
  const layerOf = (e) => { let top = e; for (let p = e.parentElement; p && !p.contains(this); p = p.parentElement) top = p; return top; };
  const layersAt = (x, y, until) => {
    const out = [];
    for (const e of document.elementsFromPoint(x, y)) {
      if (e === until || until.contains(e) || e.contains(until)) break;
      const l = layerOf(e);
      if (!out.includes(l)) out.push(l);
    }
    return out;
  };
  let layers = [];
  if (where === "inside") {
    const l = Math.max(0, r.left), t = Math.max(0, r.top), R = Math.min(vw, r.right), B = Math.min(vh, r.bottom);
    layers = layersAt((l + R) / 2, (t + B) / 2, this);
  }
  let wheelBy = null;
  if (!layers.length && wheel && Number.isFinite(wheel.x) && Number.isFinite(wheel.y)) {
    let box = this.parentElement;
    for (; box && box !== document.body && box !== document.documentElement; box = box.parentElement) {
      const s = getComputedStyle(box);
      if (/^(auto|scroll|overlay)$/.test(s.overflowY + "") && box.scrollHeight > box.clientHeight + 1) break;
      if (/^(auto|scroll|overlay)$/.test(s.overflowX + "") && box.scrollWidth > box.clientWidth + 1) break;
    }
    const target = box && box !== document.body && box !== document.documentElement ? box : document.documentElement;
    const hit = document.elementFromPoint(wheel.x, wheel.y);
    if (hit && !target.contains(hit) && hit !== target) wheelBy = describe(layerOf(hit));
  }
  return { where, top: Math.round(r.top), vh: Math.round(vh), layers: layers.length, by: layers.length ? describe(layers[0]) : null, wheelBy };
}`;

/** What {@link COVER_FN} returns. */
export interface CoverInfo {
  where: "above" | "below" | "left of" | "right of" | "inside";
  top: number;
  vh: number;
  layers: number;
  by: string | null;
  wheelBy: string | null;
}

/** The error text for a give-up, or `undefined` to keep the SDK's own. */
export function coverMessage(c: CoverInfo | undefined): string | undefined {
  if (!c) return undefined;
  if (c.by) {
    const more = c.layers > 1 ? ` and ${c.layers - 1} more layer${c.layers > 2 ? "s" : ""}` : "";
    return `element is covered by ${c.by}${more} (it is inside the viewport, top ${c.top} of ${c.vh}); ${COVER_NEXT_STEP}`;
  }
  if (c.wheelBy) return `element is not visible: its scroll box did not scroll because ${c.wheelBy} covers it; ${COVER_NEXT_STEP}`;
  if (c.where !== "inside") return `element is not visible in the viewport (it is ${c.where} the viewport, top ${c.top} of ${c.vh}, and scrolling did not bring it in)`;
  return `element is not visible in the viewport (it is inside a scroll box that did not scroll it into view)`;
}

const MAX_LOOPS = 200;
/** Windows, first scroll request: how long the tab-strip question may take (ms). With the extension just switched off it
 * is not answered; 2.5 s of waiting used up the action's own 3 s. */
const PEEK_TIMEOUT_MS = 250;

/** Interceptor body for `Runtime.callFunctionOn`. */
export class ObstructionHints {
  private readonly loops = new Map<string, PointLoop>();
  /** The last wheel scroll each element asked for (see `scrollStuck`). */
  private readonly lastScroll = new Map<string, Wheel>();

  /** The element asks for the same scroll as the time before: the wheel did not move the page. */
  private scrollStuck(objectId: string, w: Wheel): boolean {
    const previous = this.lastScroll.get(objectId);
    if (!previous && this.lastScroll.size >= MAX_LOOPS) this.lastScroll.delete(this.lastScroll.keys().next().value as string);
    this.lastScroll.set(objectId, w);
    return !!previous && finite(w) && same(previous, w);
  }
  /** Last diagnosis per client while the SDK was scrolling to an element (see {@link ObstructionHints.hintFor}). */
  private readonly lastByClient = new Map<string, { text: string; at: number }>();

  /**
   * @param beforeSend called with the SDK's command right before this interceptor sends it to Chrome itself (the
   *   stall watcher, which otherwise only sees commands that pass every interceptor).
   */
  constructor(
    private readonly worlds: ProbeWorlds,
    private readonly beforeSend?: (ctx: InterceptContext) => void,
    /** "element is not visible" (no box) is explained by `blocked.ts` and may fail early there. */
    private readonly blocked?: BlockedActions,
    /** An action that fails as "not visible" on a tab that is behind another tab of its window. */
    private readonly foreground?: ForegroundRescue,
    /** On Windows every scroll request is checked of a tab that may be behind another one (see intercept). */
    private readonly platform: NodeJS.Platform = process.platform,
    /** 305: a menu open under the agent's pointer covers the element: move the pointer off it and ask once more. */
    private readonly hover?: HoverAway,
  ) {}

  async intercept(ctx: InterceptContext): Promise<InterceptDecision | undefined> {
    const sid = ctx.command.sessionId;
    const params = ctx.command.params as Record<string, unknown> | undefined;
    if (!sid || !ctx.targetId || !isPointCall(params)) return undefined;
    const objectId = String(params!.objectId);
    let reply: { result?: { value?: unknown }; exceptionDetails?: unknown };
    this.beforeSend?.(ctx);
    try {
      reply = (await ctx.forward("Runtime.callFunctionOn", params, sid)) as typeof reply;
    } catch {
      return undefined; // Chrome refused: let the SDK's command go and get its own error
    }
    let value = reply?.result?.value as { error?: unknown; scroll?: Wheel } | undefined;
    // "Not visible" on a tab that is behind another tab of its window: bring the agent's tab forward (agent
    // tab in front) and ask again, or say at once that the person's tab is in front (never switched away from).
    // Windows: there a tab behind another tab does not answer "not visible". It asks for a wheel scroll,
    // and the wheel event sent to a tab that is not shown is never answered: the SDK waits until its time is up and
    // reports "element is not visible in the viewport" (measured: one scroll request, then nothing for 4 s). So on
    // Windows every scroll request is checked against the tab strip first (one short extension call) and fails at once
    // with the message when the person's tab is in front; the tab is brought forward only on "not visible" or on the
    // same request twice in a row, as elsewhere (a hidden tab is never switched just in case).
    const notVisible = value?.error === "element is not visible in the viewport" || value?.error === "element is not visible";
    const asksScroll = !notVisible && !!value?.scroll && typeof value.scroll === "object";
    const stuck = asksScroll && this.scrollStuck(objectId, value!.scroll!);
    // Windows, first scroll request: only tell when the person's tab is in front; an agent tab in front is left alone
    // (the SDK's own fallback got such a tab through, and switching tabs there made the next wheel event hang).
    const peek = asksScroll && !stuck && this.platform === "win32";
    if (!value?.scroll) this.lastScroll.delete(objectId);
    if (this.foreground && !reply?.exceptionDetails && (notVisible || stuck || peek)) {
      const fix = await this.foreground.rescue(ctx.targetId, peek ? { onlyTell: true, timeoutMs: PEEK_TIMEOUT_MS } : {}).catch(() => undefined);
      if (fix && "text" in fix) {
        this.lastScroll.delete(objectId);
        const exception = { type: "object", subtype: "error", className: "Error", description: fix.text };
        return { kind: "respond", result: { result: exception, exceptionDetails: { exceptionId: 1, text: "Uncaught", lineNumber: 0, columnNumber: 0, exception } } };
      }
      if (fix && "activated" in fix) {
        this.lastScroll.delete(objectId);
        this.loops.delete(objectId); // the tab is shown now: the SDK's scroll attempts start over
        try {
          reply = (await ctx.forward("Runtime.callFunctionOn", params, sid)) as typeof reply;
          value = reply?.result?.value as typeof value;
        } catch {
          return undefined;
        }
      }
    }
    if (this.hover && !reply?.exceptionDetails && typeof value?.error === "string" && value.error.endsWith(" intercepts pointer events")) {
      if (await this.hover.fromElement(ctx, sid, objectId).catch(() => false)) {
        try {
          reply = (await ctx.forward("Runtime.callFunctionOn", params, sid)) as typeof reply;
          value = reply?.result?.value as typeof value;
        } catch {
          return undefined;
        }
      }
    }
    if (!reply?.exceptionDetails && value && typeof value === "object") {
      try {
        // A ref or handle: "not visible" (no box) and "<x> intercepts pointer events" (covered) are explained and may
        // fail early there; the SDK's words stay first.
        if (this.blocked && (value.error === "element is not visible" || (typeof value.error === "string" && value.error.endsWith(" intercepts pointer events")))) {
          const b = await this.blocked.pointNotVisible(ctx, sid, objectId, value.error as string);
          if (b?.fail) {
            const exception = { type: "object", subtype: "error", className: "Error", description: b.fail };
            return { kind: "respond", result: { result: exception, exceptionDetails: { exceptionId: 1, text: "Uncaught", lineNumber: 0, columnNumber: 0, exception } } };
          }
          if (b) return { kind: "respond", result: { ...reply, result: { ...reply.result, value: { error: b.text } } } };
        }
        const text = await this.rewrite(ctx, sid, objectId, value);
        if (text) return { kind: "respond", result: { ...reply, result: { ...reply.result, value: { error: text } } } };
      } catch {
        /* the SDK's own answer */
      }
    }
    return { kind: "respond", result: reply as Record<string, unknown> };
  }

  private async rewrite(ctx: InterceptContext, sid: string, objectId: string, value: { error?: unknown; scroll?: Wheel }): Promise<string | undefined> {
    if (typeof value.error === "string") {
      this.loops.delete(objectId);
      if (value.error.endsWith(" intercepts pointer events")) return `${value.error}; ${COVER_NEXT_STEP}`;
      if (value.error === "element is not visible in the viewport") return coverMessage(await this.cover(ctx, sid, objectId, null));
      return undefined;
    }
    if (!value.scroll || typeof value.scroll !== "object") {
      this.loops.delete(objectId); // a point: done
      return undefined;
    }
    let loop = this.loops.get(objectId);
    if (!loop) {
      if (this.loops.size >= MAX_LOOPS) this.loops.delete(this.loops.keys().next().value as string);
      loop = new PointLoop();
      this.loops.set(objectId, loop);
    }
    if (!loop.scroll(value.scroll)) {
      // Not the give-up yet, but the SDK may still run out of time before it: keep what is known for the worker.
      void this.cover(ctx, sid, objectId, value.scroll)
        .then((c) => {
          const text = c && (c.by || c.wheelBy) ? coverMessage(c) : undefined;
          if (text) this.remember(ctx.clientId, text);
        })
        .catch(() => undefined);
      return undefined;
    }
    this.loops.delete(objectId);
    const text = coverMessage(await this.cover(ctx, sid, objectId, value.scroll));
    if (text) this.remember(ctx.clientId, text);
    return text;
  }

  private remember(clientId: string, text: string): void {
    this.lastByClient.delete(clientId);
    this.lastByClient.set(clientId, { text, at: Date.now() });
    if (this.lastByClient.size > MAX_LOOPS) this.lastByClient.delete(this.lastByClient.keys().next().value as string);
  }

  /**
   * What covers the element of this client's last scroll loop, when something does (a popup over the element or over
   * its scroll box). The worker asks after an action failed with the SDK's time-out text ("… is not visible in the
   * viewport"), which the SDK throws on its own deadline without another call this interceptor could answer.
   */
  hintFor(clientId: string): { text: string; at: number } | undefined {
    return this.lastByClient.get(clientId);
  }

  private async cover(ctx: InterceptContext, sid: string, objectId: string, wheel: Wheel | null): Promise<CoverInfo | undefined> {
    const described = (await ctx.forward("DOM.describeNode", { objectId }, sid)) as { node?: { backendNodeId?: number } } | undefined;
    const backendNodeId = described?.node?.backendNodeId;
    if (!Number.isInteger(backendNodeId)) return undefined;
    for (let attempt = 0; attempt < 2; attempt++) {
      const contextId = await this.worlds.world(ctx, sid, attempt > 0);
      if (contextId === undefined) return undefined;
      const resolved = (await ctx.forward("DOM.resolveNode", { backendNodeId, executionContextId: contextId }, sid).catch(() => undefined)) as
        | { object?: { objectId?: string } }
        | undefined;
      const iso = resolved?.object?.objectId;
      if (!iso) continue;
      try {
        const r = (await ctx.forward(
          "Runtime.callFunctionOn",
          { objectId: iso, functionDeclaration: COVER_FN, arguments: [{ value: wheel }], returnByValue: true },
          sid,
        )) as { result?: { value?: CoverInfo }; exceptionDetails?: unknown } | undefined;
        return r?.exceptionDetails ? undefined : r?.result?.value ?? undefined;
      } finally {
        void ctx.forward("Runtime.releaseObject", { objectId: iso }, sid).catch(() => undefined);
      }
    }
    return undefined;
  }
}
