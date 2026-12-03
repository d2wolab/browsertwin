/**
 * What the agent is doing on a tab when it does not move the mouse ("the agent's mouse is not
 * visible"): most work is `goto`, `fill`, `evaluate`, `snapshot`, so the rich layer shows a short word next to
 * the cursor and on the control bar ("moving" while it navigates, "reading the page" while it reads it).
 *
 * Observe-only CDP interceptors on SDK clients (never the daemon's own sessions) feed {@link ActivityTracker},
 * which turns bursts of commands into few changes (one "on", one "off" per burst;
 * extension calls are slow on Windows, so nothing is sent while the word stays the same).
 *
 * - `nav`: `Page.navigate`, `Page.reload`, `Page.navigateToHistoryEntry` — shown at once, held {@link ACTIVITY.navHoldMs}
 *   after the last one (a `goto` waits for the load with reads; those do not replace the word meanwhile).
 * - `read`: `Runtime.evaluate`, `Runtime.callFunctionOn`, `Accessibility.getFullAXTree`, `DOMSnapshot.captureSnapshot`,
 *   `DOM.getDocument`, `Page.getAnnotatedPageContent`, `Page.snapshot`, `Page.captureScreenshot` — shown only when
 *   reading goes on for {@link ACTIVITY.readShowMs} without mouse or keys (a click's own element lookups stay
 *   silent), hidden {@link ACTIVITY.readHoldMs} after the last read.
 * - `Input.*`: the agent acts with mouse or keys (its cursor shows that): the word goes away, `nav` included.
 *
 * @module
 */

import type { CdpMux, Unsubscribe } from "@wwt/protocol";

/** Word kinds (layer `activity`; i18n `bar.nav`, `bar.read`). */
export type ActivityKind = "nav" | "read";

/** Timing (ms). */
export const ACTIVITY = {
  readShowMs: 450,
  readHoldMs: 1200,
  navHoldMs: 1800,
} as const;

const NAV = ["Page.navigate", "Page.reload", "Page.navigateToHistoryEntry"];
const READ = [
  "Runtime.evaluate",
  "Runtime.callFunctionOn",
  "Accessibility.getFullAXTree",
  "DOMSnapshot.captureSnapshot",
  "DOM.getDocument",
  "Page.getAnnotatedPageContent",
  "Page.snapshot",
  "Page.captureScreenshot",
];

interface TabActivity {
  shown: ActivityKind | undefined;
  navUntil: number;
  readSince: number;
  readLast: number;
  inputAt: number;
  timer?: ReturnType<typeof setTimeout>;
}

/** Turns command bursts into "shown word changed" events per tab. */
export class ActivityTracker {
  private readonly tabs = new Map<string, TabActivity>();
  private readonly listeners = new Set<(targetId: string, kind: ActivityKind | undefined) => void>();

  constructor(private readonly now: () => number = Date.now) {}

  /** Called on every change of a tab's word (`undefined` = none). */
  onChange(listener: (targetId: string, kind: ActivityKind | undefined) => void): Unsubscribe {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Current word of a tab. */
  of(targetId: string): ActivityKind | undefined {
    return this.tabs.get(targetId)?.shown;
  }

  /** The agent sent a command of this kind on the tab. */
  note(targetId: string, kind: ActivityKind | "input"): void {
    const t = this.tabs.get(targetId) ?? { shown: undefined, navUntil: 0, readSince: 0, readLast: 0, inputAt: 0 };
    this.tabs.set(targetId, t);
    const now = this.now();
    if (kind === "nav") t.navUntil = now + ACTIVITY.navHoldMs;
    else if (kind === "input") {
      // The agent acts with mouse or keys: its cursor shows that; the page it went to has loaded.
      t.inputAt = now;
      t.readSince = 0;
      t.navUntil = 0;
    } else {
      if (!t.readSince || now - t.readLast > ACTIVITY.readHoldMs) t.readSince = now;
      t.readLast = now;
    }
    this.settle(targetId, t);
  }

  /** Drops a tab (closed). */
  forget(targetId: string): void {
    const t = this.tabs.get(targetId);
    if (t?.timer) clearTimeout(t.timer);
    this.tabs.delete(targetId);
  }

  dispose(): void {
    for (const t of this.tabs.values()) if (t.timer) clearTimeout(t.timer);
    this.tabs.clear();
    this.listeners.clear();
  }

  private settle(targetId: string, t: TabActivity): void {
    const now = this.now();
    let want: ActivityKind | undefined;
    let next = Infinity;
    if (t.navUntil > now) {
      want = "nav";
      next = t.navUntil;
    } else if (t.readSince && now - t.readLast <= ACTIVITY.readHoldMs) {
      const showAt = t.readSince + ACTIVITY.readShowMs;
      if (t.inputAt < t.readSince && now >= showAt) want = "read";
      next = Math.min(now >= showAt ? Infinity : showAt, t.readLast + ACTIVITY.readHoldMs + 1);
    }
    if (t.timer) clearTimeout(t.timer);
    t.timer = undefined;
    if (Number.isFinite(next)) {
      t.timer = setTimeout(() => this.settle(targetId, t), Math.max(1, next - now));
      (t.timer as { unref?: () => void }).unref?.();
    }
    if (want !== t.shown) {
      t.shown = want;
      for (const l of this.listeners) l(targetId, want);
    }
  }
}

/** One agent pointer report: where an SDK mouse command points on a tab (viewport CSS px), and whether it presses. */
export interface AgentPointerEvent {
  x: number;
  y: number;
  press: boolean;
}

/**
 * Observe-only interceptor (always passes): reports where the agent's SDK mouse commands point. The rich layer
 * draws the agent's cursor from these reports only. It used to follow the page's `mousemove` events, which the
 * person's own mouse produces too (indistinguishable in the page), so the cursor followed the person's mouse.
 */
export function observeAgentPointer(mux: Pick<CdpMux, "registerInterceptor">, report: (targetId: string, e: AgentPointerEvent) => void): Unsubscribe {
  return mux.registerInterceptor("Input.dispatchMouseEvent", (ctx) => {
    const p = ctx.command.params ?? {};
    const type = p.type;
    if (ctx.targetId && typeof p.x === "number" && typeof p.y === "number" && (type === "mouseMoved" || type === "mousePressed" || type === "mouseWheel")) {
      try {
        report(ctx.targetId, { x: p.x, y: p.y, press: type === "mousePressed" });
      } catch {
        // drawing only
      }
    }
    return undefined;
  });
}

/** Observe-only interceptors (always pass) feeding `tracker` from SDK commands. */
export function observeAgentActivity(mux: Pick<CdpMux, "registerInterceptor">, tracker: ActivityTracker): Unsubscribe {
  const on = (method: string, kind: ActivityKind | "input") =>
    mux.registerInterceptor(method, (ctx) => {
      if (ctx.targetId) tracker.note(ctx.targetId, kind);
      return undefined;
    });
  const offs = [...NAV.map((m) => on(m, "nav")), ...READ.map((m) => on(m, "read")), on("Input.*", "input")];
  return () => offs.forEach((f) => f());
}
