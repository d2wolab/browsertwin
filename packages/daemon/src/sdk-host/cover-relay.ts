/**
 * Clicks that fail although the person would have no trouble (found on large Korean sites: four of twelve runs
 * lost one or two turns this way).
 *
 * 1. **Relay.** The SDK (`packages/sdk`) refuses a click when the element hit at the action point
 *    is neither the target, inside it, nor an interactive ancestor of it. Two common page patterns hit that rule
 *    although clicking the point does exactly what was asked:
 *    - a custom radio or checkbox: the real `<input>` sits under its own `<label>` (`label.control` is the target), so
 *      the label takes the click, which is how the browser activates the input;
 *    - a visible control over a text twin: a sort button drawn over a span with the same words, so `text=Most reviews`
 *      finds the span and the button, with the same name, takes the click.
 *    Every SDK script that hit-tests carries its `HIT_TARGET_HELPERS` source. {@link patchHitHelpers} wraps its
 *    `interceptingElementAtPoint` so these two cases count as "the target receives the click": a real pointer click at
 *    the same point, nothing removed, no DOM click. Never through a dialog or modal (those still fail and are
 *    explained). When several matches of a locator pass, those that passed only by relay are dropped first, so a
 *    locator that was unique before stays unique.
 * 2. **Hover menus.** A menu that opened under the agent's pointer (the last click left it on the site's top menu)
 *    covers the next target. When the cover is not a dialog or full-page backdrop and the pointer is over something
 *    outside the target, {@link HoverAway} moves the agent's pointer (the same humanized input as the SDK's clicks)
 *    to a free spot next to the target and lets the action try again once.
 *
 * `WWT_COVER_RELAY=0` turns both off (the SDK's own rules).
 *
 * @module
 */

import type { CdpMux, InterceptContext } from "@wwt/protocol";

import type { ProbeWorlds } from "./probe-world.js";

/** Environment switch: `0` keeps the SDK's own hit rules and never moves the pointer away from a hover menu. */
export function coverRelayEnabled(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  return env.WWT_COVER_RELAY !== "0";
}

const SDK_HIT_FN = /function interceptingElementAtPoint\(target, point\) \{/;
const SDK_MATCHES_RETURN = /return __btwinActionableMatches;/;
/** Marks a patched script (and keeps a second pass from patching it again). */
export const RELAY_MARK = "__wwtRelays";

/**
 * Wrapper source put in front of the SDK's own `interceptingElementAtPoint` (renamed). Read only: it looks at labels,
 * names and boxes; it changes nothing on the page.
 */
export const RELAY_SRC = `
  var __wwtRelayed = new Set();
  function interceptingElementAtPoint(target, point) {
    const hit = __wwtSdkInterceptingElementAtPoint(target, point);
    if (hit && __wwtRelays(target, hit)) { __wwtRelayed.add(target); return null; }
    return hit;
  }
  function __wwtRelays(target, hit) {
    try {
      if (!hit || !target || hit.nodeType !== 1 || hit === document.documentElement || hit === document.body) return false;
      const up = (n) => n.parentElement || (n.getRootNode && n.getRootNode().host) || null;
      for (let n = hit; n; n = up(n)) {
        if (n === target || n.contains(target)) break;
        const role = n.getAttribute("role");
        if (role === "dialog" || role === "alertdialog" || n.getAttribute("aria-modal") === "true" || n.nodeName === "DIALOG") return false;
      }
      const label = hit.closest("label");
      if (label && label.control && (label.control === target || target.contains(label.control))) return true;
      if (target.nodeName === "LABEL" && target.control && (hit === target.control || target.control.contains(hit))) return true;
      const twin = hit.closest('button,a[href],summary,input[type=button],input[type=submit],[role=button],[role=link],[role=tab],[role=menuitem],[role=option]');
      if (!twin || twin.contains(target) || target.contains(twin)) return false;
      if (twin.disabled || twin.getAttribute("aria-disabled") === "true") return false;
      const name = (e) => String(e.getAttribute("aria-label") || e.innerText || e.textContent || e.value || "").replace(/\\s+/g, " ").trim();
      const a = name(twin);
      if (!a || a.length > 80 || a !== name(target)) return false;
      const r = twin.getBoundingClientRect(), t = target.getBoundingClientRect();
      return r.width * r.height <= 4 * Math.max(1, t.width * t.height) + 4000;
    } catch { return false; }
  }
  function __wwtSdkInterceptingElementAtPoint(target, point) {`;

const MATCHES_RETURN = `return (__btwinActionableMatches.length > 1 && typeof __wwtRelayed !== "undefined" && __btwinActionableMatches.some((e) => !__wwtRelayed.has(e)))
              ? __btwinActionableMatches.filter((e) => !__wwtRelayed.has(e))
              : __btwinActionableMatches;`;

/** The SDK script with the relay rules, or `undefined` when it does not hit-test (or is patched already). */
export function patchHitHelpers(source: string): string | undefined {
  if (!SDK_HIT_FN.test(source) || source.includes(RELAY_MARK)) return undefined;
  let out = source.replace(SDK_HIT_FN, () => RELAY_SRC);
  if (SDK_MATCHES_RETURN.test(out)) out = out.replace(SDK_MATCHES_RETURN, () => MATCHES_RETURN);
  return out;
}

/** Field of the command that holds the SDK's script. */
function scriptField(method: string): "expression" | "functionDeclaration" | undefined {
  return method === "Runtime.evaluate" ? "expression" : method === "Runtime.callFunctionOn" ? "functionDeclaration" : undefined;
}

/** Commands patched by {@link relayPatch} (they must reach Chrome as patched: see {@link relaySend}). */
const patched = new WeakSet<object>();

/**
 * First interceptor: puts the relay rules into an SDK hit-testing script, in place, so every later interceptor (the
 * isolated-world probes, the covered-element hints) sends the patched script.
 */
export function relayPatch(ctx: InterceptContext): undefined {
  const field = scriptField(ctx.command.method);
  const params = ctx.command.params as Record<string, unknown> | undefined;
  const src = field && params?.[field];
  if (typeof src !== "string") return undefined;
  const next = patchHitHelpers(src);
  if (next === undefined) return undefined;
  ctx.command.params = { ...params, [field!]: next };
  patched.add(ctx.command);
  return undefined;
}

/**
 * Last interceptor: a patched command that no interceptor answered is sent here (the mux would otherwise send the
 * client's original bytes).
 */
export async function relaySend(ctx: InterceptContext, sent?: (ctx: InterceptContext) => void): Promise<{ kind: "respond"; result: Record<string, unknown> } | undefined> {
  if (!patched.has(ctx.command) || !ctx.command.sessionId) return undefined;
  sent?.(ctx);
  try {
    const result = (await ctx.forward(ctx.command.method, (ctx.command.params ?? {}) as Record<string, unknown>, ctx.command.sessionId)) as Record<string, unknown>;
    return { kind: "respond", result: result ?? {} };
  } catch {
    return undefined; // Chrome refused it: the original goes and gets Chrome's own error
  }
}

/**
 * Runs on the target in the isolated world. When a non-dialog layer covers it and the pointer hovers something outside
 * the target: a free point next to the target, outside that layer. Read only.
 */
export const HOVER_FN = `function () {
  if (!this.isConnected) return null;
  const vw = innerWidth, vh = innerHeight;
  const r = this.getBoundingClientRect();
  const l = Math.max(0, r.left), t = Math.max(0, r.top), R = Math.min(vw, r.right), B = Math.min(vh, r.bottom);
  if (R <= l || B <= t) return null;
  const cx = (l + R) / 2, cy = (t + B) / 2;
  const hit = document.elementFromPoint(cx, cy);
  if (!hit || hit === this || this.contains(hit) || hit.contains(this)) return null;
  let layer = hit;
  for (let p = hit.parentElement; p && p !== document.body && !p.contains(this); p = p.parentElement) layer = p;
  for (let n = hit; n && n !== layer.parentElement; n = n.parentElement) {
    const role = n.getAttribute("role");
    if (role === "dialog" || role === "alertdialog" || n.getAttribute("aria-modal") === "true" || n.nodeName === "DIALOG") return { why: "dialog" };
  }
  const lb = layer.getBoundingClientRect();
  if (lb.width * lb.height >= 0.9 * vw * vh) return { why: "backdrop" };
  const hovered = Array.from(document.querySelectorAll(":hover")).pop();
  if (!hovered || hovered === document.documentElement || hovered === document.body || hovered === this || this.contains(hovered)) return { why: "pointer" };
  const free = (x, y) => {
    if (x < 1 || y < 1 || x > vw - 2 || y > vh - 2) return false;
    if (x >= lb.left && x <= lb.right && y >= lb.top && y <= lb.bottom) return false;
    const e = document.elementFromPoint(x, y);
    // the empty page (body, html) is a free spot too; the menu and what the pointer is on are not
    return !!e && !layer.contains(e) && !hovered.contains(e) && (e === document.body || e === document.documentElement || !e.contains(hovered));
  };
  for (const d of [8, 24, 60, 120, 240]) {
    for (const [x, y] of [[cx, B + d], [l - d, cy], [R + d, cy], [cx, t - d], [R + d, B + d], [l - d, B + d]]) {
      if (free(x, y)) return { x: Math.round(x), y: Math.round(y) };
    }
  }
  return { why: "room" };
}`;

/** What {@link HOVER_FN} answers. */
export interface HoverPoint {
  x?: number;
  y?: number;
  why?: string;
}

/** How long a menu gets to close after the pointer left it (ms). */
export const HOVER_SETTLE_MS = 300;
/** One move per session within this time (one action's retries). */
const ONCE_MS = 4_000;

/** Moves the agent's pointer off a hover menu that covers the target, once per action. */
export class HoverAway {
  private readonly lastMove = new Map<string, number>();
  /** Last outcome per session (diagnostics, tests). */
  readonly last = new Map<string, string>();

  constructor(
    private readonly mux: Pick<CdpMux, "agentInput">,
    private readonly worlds: ProbeWorlds,
    private readonly settleMs = HOVER_SETTLE_MS,
    private readonly now: () => number = Date.now,
  ) {}

  /** For the element `objectId` (main world): `true` when the pointer was moved (the caller asks again). */
  async fromElement(ctx: InterceptContext, sid: string, objectId: string): Promise<boolean> {
    if (!this.due(sid)) return false;
    const described = (await ctx.forward("DOM.describeNode", { objectId }, sid).catch(() => undefined)) as { node?: { backendNodeId?: number } } | undefined;
    const backendNodeId = described?.node?.backendNodeId;
    if (!Number.isInteger(backendNodeId)) return false;
    const p = await this.inWorld(ctx, sid, async (contextId) => {
      const resolved = (await ctx.forward("DOM.resolveNode", { backendNodeId, executionContextId: contextId }, sid).catch(() => undefined)) as { object?: { objectId?: string } } | undefined;
      const iso = resolved?.object?.objectId;
      if (!iso) return undefined;
      try {
        const r = (await ctx.forward("Runtime.callFunctionOn", { objectId: iso, functionDeclaration: HOVER_FN, returnByValue: true }, sid)) as { result?: { value?: HoverPoint }; exceptionDetails?: unknown };
        return r?.exceptionDetails ? null : (r?.result?.value ?? null);
      } finally {
        void ctx.forward("Runtime.releaseObject", { objectId: iso }, sid).catch(() => undefined);
      }
    });
    return this.move(sid, p);
  }

  /** For the first element of an SDK element-list expression (the blocker probe). */
  async fromElements(ctx: InterceptContext, sid: string, elements: string): Promise<boolean> {
    if (!this.due(sid)) return false;
    const expression = `(() => { const el = Array.from(${elements} || [])[0]; return el ? (${HOVER_FN}).call(el) : null; })()`;
    const p = await this.inWorld(ctx, sid, async (contextId) => {
      const r = (await ctx.forward("Runtime.evaluate", { expression, contextId, returnByValue: true, awaitPromise: false }, sid).catch(() => undefined)) as
        | { result?: { value?: HoverPoint }; exceptionDetails?: unknown }
        | undefined;
      return !r || r.exceptionDetails ? undefined : (r.result?.value ?? null);
    });
    return this.move(sid, p);
  }

  forget(sid: string): void {
    this.lastMove.delete(sid);
    this.last.delete(sid);
  }

  private due(sid: string): boolean {
    if (!this.mux.agentInput) return false;
    const at = this.lastMove.get(sid);
    return at === undefined || this.now() - at > ONCE_MS;
  }

  private async inWorld<T>(ctx: InterceptContext, sid: string, run: (contextId: number) => Promise<T | undefined>): Promise<T | undefined> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const contextId = await this.worlds.world(ctx, sid, attempt > 0);
      if (contextId === undefined) return undefined;
      const v = await run(contextId).catch(() => undefined);
      if (v !== undefined) return v;
    }
    return undefined;
  }

  private async move(sid: string, p: HoverPoint | null | undefined): Promise<boolean> {
    if (!p || typeof p.x !== "number" || typeof p.y !== "number") {
      this.last.set(sid, `skip:${p?.why ?? "none"}`);
      return false;
    }
    this.lastMove.set(sid, this.now());
    if (this.lastMove.size > 200) this.lastMove.delete(this.lastMove.keys().next().value as string);
    const reply = await this.mux.agentInput!("Input.dispatchMouseEvent", { type: "mouseMoved", x: p.x, y: p.y, button: "none", buttons: 0 }, sid).catch(() => undefined);
    if (!reply || reply.error || reply.transportError) {
      this.last.set(sid, "skip:input");
      return false;
    }
    this.last.set(sid, `moved:${p.x},${p.y}`);
    await new Promise((r) => setTimeout(r, this.settleMs));
    return true;
  }
}
