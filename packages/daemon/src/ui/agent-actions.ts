/**
 * Log of tab-level actions done for the agent (navigate, create, close,
 * activate), used to tell browser-UI actions of the user from the agent's own.
 * Fed by observe-only CdpMux interceptors and
 * by the ExtensionBridge; the host can declare its internal actions with
 * {@link AgentActionLog.expect}.
 *
 * @module
 */

import type { CdpMux, Unsubscribe } from "@wwt/protocol";

/** Kind of agent tab action. */
/** `scriptHistory`: page script the agent ran calls a history traversal (`history.back()` …). */
export type AgentActionKind = "navigate" | "history" | "scriptHistory" | "reload" | "create" | "close" | "activate" | "move";

/** One expected action. */
export interface AgentAction {
  kind: AgentActionKind;
  /** Tab, when known at the time of the command. */
  targetId?: string;
  /** Chrome window, when known. */
  windowId?: number;
  /** Epoch ms. */
  at: number;
  /** Consumed by a matching browser event. */
  used?: boolean;
}

/** How long each kind stays expected. */
export const AGENT_ACTION_TTL_MS: Readonly<Record<AgentActionKind, number>> = {
  navigate: 30000,
  history: 30000,
  // Short: the traversal commits within a moment, or never (no history entry). A longer window would cover a
  // person's own Back press on that tab.
  scriptHistory: 5000,
  reload: 30000,
  create: 10000,
  close: 10000,
  activate: 3000,
  move: 3000,
};

/** Bounded log of agent tab actions. */
export class AgentActionLog {
  private readonly items: AgentAction[] = [];

  constructor(
    private readonly now: () => number = Date.now,
    private readonly capacity = 500,
  ) {}

  /** Declares an action the agent (or the daemon on its behalf) is doing. */
  expect(kind: AgentActionKind, targetId?: string, windowId?: number): AgentAction {
    const a: AgentAction = { kind, targetId, windowId, at: this.now() };
    this.items.push(a);
    if (this.items.length > this.capacity) this.items.shift();
    return a;
  }

  /**
   * Finds (and consumes) an unconsumed action of one of `kinds`. With
   * `targetId`, an action recorded for that tab or for no particular tab matches.
   */
  take(kinds: readonly AgentActionKind[], targetId?: string, windowId?: number): AgentAction | undefined {
    const now = this.now();
    for (const a of this.items) {
      if (a.used || !kinds.includes(a.kind)) continue;
      if (now - a.at > AGENT_ACTION_TTL_MS[a.kind]) continue;
      if (targetId !== undefined && a.targetId !== undefined && a.targetId !== targetId) continue;
      if (windowId !== undefined && a.windowId !== undefined && a.windowId !== windowId) continue;
      a.used = true;
      return a;
    }
    return undefined;
  }

  /** Whether any action of `kinds` happened within `ms` (not consumed). */
  recent(kinds: readonly AgentActionKind[], ms: number, windowId?: number): boolean {
    const now = this.now();
    return this.items.some(
      (a) => kinds.includes(a.kind) && now - a.at <= ms && (windowId === undefined || a.windowId === undefined || a.windowId === windowId),
    );
  }
}

const OBSERVED: ReadonlyArray<[string, AgentActionKind]> = [
  ["Page.navigate", "navigate"],
  ["Page.navigateToHistoryEntry", "history"],
  ["Page.reload", "reload"],
  ["Target.createTarget", "create"],
  ["Target.closeTarget", "close"],
  ["Target.activateTarget", "activate"],
  ["Page.bringToFront", "activate"],
  ["Page.close", "close"],
];

/**
 * A history traversal called from page script: `history.back()`, `history.forward()`, `history.go(…)`, and the
 * Navigation API's `navigation.back()`, `navigation.forward()`, `navigation.traverseTo(…)`. Reads (`history.length`,
 * `history.state`) and `pushState`/`replaceState` (no commit) do not match.
 */
const SCRIPT_HISTORY = /\b(?:history\s*\.\s*(?:back|forward|go)|navigation\s*\.\s*(?:back|forward|traverseTo))\s*\(/;

/** `true` when `source` (an evaluated expression or function) calls a history traversal. */
export function callsHistoryTraversal(source: unknown): boolean {
  return typeof source === "string" && SCRIPT_HISTORY.test(source);
}

/**
 * Registers observe-only interceptors (always `pass`) that record SDK tab
 * actions. Register before or after the host's interceptors: both work.
 *
 * Chrome reports every session-history traversal with the `forward_back` qualifier, whoever started it, so the
 * agent's `page.evaluate(() => history.back())` looked like the person's Back button and handed control over.
 * `Runtime.evaluate` / `Runtime.callFunctionOn` whose source calls a traversal are recorded as `scriptHistory`
 * for the tab of the command's session (one commit each, 5 s).
 */
export function observeAgentActions(mux: Pick<CdpMux, "registerInterceptor">, log: AgentActionLog): Unsubscribe {
  const offs = OBSERVED.map(([method, kind]) =>
    mux.registerInterceptor(method, (ctx) => {
      const p = ctx.command.params ?? {};
      const target = typeof p.targetId === "string" ? p.targetId : ctx.targetId;
      log.expect(kind, kind === "create" ? undefined : target);
      return undefined;
    }),
  );
  for (const [method, field] of [
    ["Runtime.evaluate", "expression"],
    ["Runtime.callFunctionOn", "functionDeclaration"],
  ] as const) {
    offs.push(
      mux.registerInterceptor(method, (ctx) => {
        if (ctx.targetId && callsHistoryTraversal(ctx.command.params?.[field])) log.expect("scriptHistory", ctx.targetId);
        return undefined;
      }),
    );
  }
  return () => offs.forEach((f) => f());
}
