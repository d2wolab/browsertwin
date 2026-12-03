/**
 * The agent's pointer goes to the element before an element-targeted keyboard action (requested for
 * after a demo: "I can't see the agent's mouse move"). `page.fill`, `page.press(selector)`, `page.focus`,
 * `page.selectOption` and `page.setInputFiles` focus or set the element from script and never move the mouse, so
 * the cursor (drawn from the agent's real pointer: the rich layer follows trusted `mousemove`s, the Overlay arrow
 * follows the agent input log) stayed where the last click left it.
 *
 * The SDK (`packages/sdk`) starts each of those actions with one `Runtime.callFunctionOn` on the
 * resolved element whose function has a fixed name ({@link KEYBOARD_TARGET_FUNCTIONS}). Before that call is
 * forwarded, this interceptor
 * 1. reads the element in the daemon's isolated world (`probe-world.ts`; no main-world script, nothing the page can
 *    hook): top frame only, already focused or not, visible rect in the viewport, a point inside it and whether that
 *    point hits the element (`elementFromPoint`), and whether it is a text field;
 * 2. skips when the element is already focused, outside the top frame, off screen or covered;
 * 3. otherwise moves the agent's pointer there through the input dispatcher (`CdpMux.agentInput`: the same humanized
 *    path, timing and agent-input log as the SDK's own clicks), and in `click` mode (opt-in, `WWT_KEYBOARD_POINTER=click`) clicks a text field that is not
 *    focused yet, as a person would before typing. Buttons, selects, file inputs and other controls only get the
 *    move (a click there would activate them, open a picker or a file dialog).
 *
 * A move that a person interrupts (co-work, take-over) fails the SDK action with the same `BTWIN_*` error its own input
 * would get; any other problem (no world, element gone, odd result) lets the action run exactly as before.
 *
 * @module
 */

import type { CdpMux, InterceptContext, InterceptDecision } from "@wwt/protocol";

import type { ProbeWorlds } from "./probe-world.js";

/** `click`: move, and click a text field that is not focused; `move`: move only; `off`: nothing (SDK behaviour). */
export type KeyboardPointerMode = "click" | "move" | "off";

/** Environment override of the composed daemon's choice (`click` | `move` | `off`). */
export const WWT_KEYBOARD_POINTER_ENV = "WWT_KEYBOARD_POINTER";

/** Parses {@link WWT_KEYBOARD_POINTER_ENV}; `undefined` when unset or not one of the modes. */
export function keyboardPointerFromEnv(env: Readonly<Record<string, string | undefined>> = process.env): KeyboardPointerMode | undefined {
  const v = env[WWT_KEYBOARD_POINTER_ENV]?.trim().toLowerCase();
  return v === "click" || v === "move" || v === "off" ? v : undefined;
}

/** Function-name prefixes of the SDK's first element call of each element-targeted keyboard action. */
export const KEYBOARD_TARGET_FUNCTIONS: readonly string[] = [
  "function fillPreparation(", // page.fill (after the SDK scrolled the field into view)
  "function focusElementForAction(", // page.focus, page.press(selector, …)
  "function selectOptionsForAction(", // page.selectOption
  "function resolveFileInputForUpload(", // page.setInputFiles
];

/** `true` for the SDK call this interceptor acts on. */
export function isKeyboardTargetCall(params: Record<string, unknown> | undefined): boolean {
  const f = params?.functionDeclaration;
  return typeof f === "string" && typeof params?.objectId === "string" && KEYBOARD_TARGET_FUNCTIONS.some((n) => f.startsWith(n));
}

/** Runs on the element in the isolated world. Read-only. */
export const TARGET_POINT_FN = `function () {
  if (!this.isConnected || this.ownerDocument !== document || window !== window.top) return { top: false };
  let a = document.activeElement;
  while (a && a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement;
  const focused = !!a && a !== document.body && (a === this || this.contains(a));
  const tag = this.nodeName.toLowerCase();
  const type = tag === "input" ? String(this.type || "").toLowerCase() : "";
  const text = tag === "textarea" || this.isContentEditable === true ||
    (tag === "input" && ["", "text", "email", "number", "password", "search", "tel", "url"].includes(type));
  const r = this.getBoundingClientRect();
  const l = Math.max(0, r.left), t = Math.max(0, r.top);
  const R = Math.min(innerWidth, r.right), B = Math.min(innerHeight, r.bottom);
  if (R - l < 4 || B - t < 4) return { top: true, focused, text, inView: false };
  const jx = Math.min(8, (R - l) / 4), jy = Math.min(4, (B - t) / 4);
  const x = (l + R) / 2 + (Math.random() * 2 - 1) * jx;
  const y = (t + B) / 2 + (Math.random() * 2 - 1) * jy;
  const root = this.getRootNode();
  const hitAt = (root && typeof root.elementFromPoint === "function" ? root : document).elementFromPoint(x, y);
  const hit = !!hitAt && (hitAt === this || this.contains(hitAt));
  return { top: true, focused, text, inView: true, hit, x, y };
}`;

/** What {@link TARGET_POINT_FN} returns. */
export interface TargetPoint {
  top: boolean;
  focused?: boolean;
  text?: boolean;
  inView?: boolean;
  hit?: boolean;
  x?: number;
  y?: number;
}

/** What the pointer did before one action (tests, trace). */
export type KeyboardPointerOutcome = "clicked" | "moved" | "skip:focused" | "skip:frame" | "skip:offscreen" | "skip:covered" | "skip:error";

const SDK_CUT = /^BTWIN_/;

/** Interceptor body for `Runtime.callFunctionOn`. */
export class KeyboardPointer {
  /** Last outcome per session (diagnostics, unit tests). */
  readonly last = new Map<string, KeyboardPointerOutcome>();

  constructor(
    private readonly mux: Pick<CdpMux, "agentInput">,
    private readonly worlds: ProbeWorlds,
    private readonly mode: () => KeyboardPointerMode,
  ) {}

  async intercept(ctx: InterceptContext): Promise<InterceptDecision | undefined> {
    const mode = this.mode();
    const sid = ctx.command.sessionId;
    const params = ctx.command.params as Record<string, unknown> | undefined;
    if (mode === "off" || !sid || !ctx.targetId || !this.mux.agentInput || !isKeyboardTargetCall(params)) return undefined;
    const point = await this.read(ctx, sid, String(params!.objectId)).catch(() => undefined);
    const outcome = this.decide(point);
    if (outcome !== "moved") {
      this.last.set(sid, outcome);
      return undefined;
    }
    const click = mode === "click" && point!.text === true;
    const at = { x: point!.x as number, y: point!.y as number };
    const steps: Record<string, unknown>[] = [{ type: "mouseMoved", ...at, button: "none", buttons: 0 }];
    if (click) steps.push({ type: "mousePressed", ...at, button: "left", buttons: 1, clickCount: 1 }, { type: "mouseReleased", ...at, button: "left", buttons: 0, clickCount: 1 });
    for (const step of steps) {
      const reply = await this.mux.agentInput("Input.dispatchMouseEvent", step, sid).catch(() => undefined);
      const cut = reply?.transportError;
      if (cut && SDK_CUT.test(cut.error_code)) {
        this.last.set(sid, "skip:error");
        return { kind: "sendError", message: cut.message, error_code: cut.error_code };
      }
      if (!reply || reply.error) break; // the move did not land: the action runs as before
    }
    this.last.set(sid, click ? "clicked" : "moved");
    return undefined;
  }

  private decide(p: TargetPoint | undefined): KeyboardPointerOutcome {
    if (!p) return "skip:error";
    if (!p.top) return "skip:frame";
    if (p.focused) return "skip:focused";
    if (!p.inView) return "skip:offscreen";
    if (!p.hit || typeof p.x !== "number" || typeof p.y !== "number" || !Number.isFinite(p.x) || !Number.isFinite(p.y)) return "skip:covered";
    return "moved";
  }

  /** The element's point, read in the isolated world. */
  private async read(ctx: InterceptContext, sid: string, objectId: string): Promise<TargetPoint | undefined> {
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
      if (!iso) continue; // stale world after a navigation: make a new one once
      try {
        const r = (await ctx.forward("Runtime.callFunctionOn", { objectId: iso, functionDeclaration: TARGET_POINT_FN, returnByValue: true }, sid)) as
          | { result?: { value?: TargetPoint }; exceptionDetails?: unknown }
          | undefined;
        return r?.exceptionDetails ? undefined : r?.result?.value;
      } finally {
        void ctx.forward("Runtime.releaseObject", { objectId: iso }, sid).catch(() => undefined);
      }
    }
    return undefined;
  }
}
