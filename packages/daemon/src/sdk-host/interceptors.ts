/**
 * The SDK interceptor table registered on each Chrome's CdpMux. Applies to SDK clients only.
 *
 * | method | handling |
 * |---|---|
 * | `*` | gate: selected Space not `agent` → sendError `BTWIN_TASK_SPACE_USER_IN_CONTROL` (reason key as message). Space boundary: a session on a tab of another Space → `-32000 Target not in selected task space`. `Input.*` is recorded for the take-over moment |
 * | `btwinAutomation.enable/disable/ping`, other `btwinAutomation.*` | `{}` / `{}` (+ real `Runtime.enable` if virtually enabled) / `{result:"pong"}` / `-32601` |
 * | `Runtime.enable/disable` on automated sessions | virtual (never reaches Chrome) |
 * | `Storage.getCookies`, `Network.getAllCookies`, `Network.getCookies` without `urls` | `-32601` (S3) |
 * | `CDP_DENIED_METHODS`, `Extensions.*`, browser-level `Target.setAutoAttach` | `-32601` |
 * | `Target.activateTarget`, `Page.bringToFront` | never reach Chrome (they take OS focus): logical activation + extension `tabs.update` + focus emulation move, `{}` |
 * | `Target.setDiscoverTargets` | per-client virtual flag; the daemon keeps discovery on and forwards `Target.targetCreated/Destroyed/InfoChanged` to flagged clients |
 * | `Target.attachToTarget` | tab of the selected Space, or a non-page target (iframe, worker); never an extension target (`chrome-extension://`) |
 * | `Target.closeTarget` | tab of the selected Space; the last tab is replaced by `about:blank` first so the window stays |
 * | `Target.createTarget` | same path as `btwinRuntime.createTab` (inside the Space window) |
 * | `Page.enable` | passes; an open JS dialog of the tab is re-issued to that session right after the reply |
 * | `*` (last) | stall watcher notes commands that go to Chrome (observe only, pass) |
 * | `Runtime.callFunctionOn` (SDK fill / focus / selectOption / setInputFiles first element call) | the agent's pointer moves to the element first (and clicks a text field in `click` mode), `keyboard-pointer.ts` |
 * | `Runtime.callFunctionOn` (SDK action-point call) | sent by the daemon; the give-up answer names what covers the element and the next step (`obstruction.ts`) |
 * | `Runtime.evaluate` (SDK element probe, no context) | runs in the daemon's isolated world; element results handed back as main-world objects (`probe-world.ts`) |
 *
 * @module
 */

import {
  CDP_COOKIE_DUMP_METHODS,
  CDP_DENIED_METHODS,
  CDP_DENIED_PREFIXES,
  CDP_ERROR,
  CDP_TARGET_NOT_IN_SPACE,
  cdpMethodNotFoundMessage,
} from "@wwt/protocol";
import type { CdpEvent, CdpMux, ClientId, InterceptContext, InterceptDecision, Unsubscribe } from "@wwt/protocol";

import type { OwnershipController } from "../ownership/controller.js";
import type { SpaceRecord, SpaceStore } from "../spaces/store.js";
import type { TabTracker } from "../spaces/tab-tracker.js";
import type { DialogTracker } from "./dialogs.js";
import { KeyboardPointer } from "./keyboard-pointer.js";
import { BlockedActions, blockerElements, isRoleProbe, matchDiagnosticsElements } from "./blocked.js";
import type { ForegroundRescue } from "./foreground-tab.js";
import { ObstructionHints, isBlockerProbe, withNextStep } from "./obstruction.js";
import { HoverAway, relayPatch, relaySend } from "./cover-relay.js";
import type { KeyboardPointerMode } from "./keyboard-pointer.js";
import { ProbeWorlds } from "./probe-world.js";
import type { StallWatcher } from "./stall.js";
import type { SdkTrace } from "./trace.js";

/** What the interceptors need from the host. */
export interface SdkInterceptorDeps {
  browserKey: string;
  store: SpaceStore;
  ownership: OwnershipController;
  tracker: TabTracker;
  dialogs: DialogTracker;
  /** Logical activation inside a Space (no OS focus change). */
  activate(space: SpaceRecord, targetId: string): Promise<void>;
  /** Opens a tab inside a Space window; resolves with its target id. */
  createTab(space: SpaceRecord, url: string, activate: boolean): Promise<string>;
  /** Optional timing trace (diagnostics). */
  trace?: SdkTrace;
  /** stall watcher: told about every SDK command that passes all interceptors (goes to Chrome). */
  stall?: StallWatcher;
  /** `true` runs the SDK's element probes in an isolated world. Default: main world (the SDK's own behaviour). */
  isolateElementProbes?: boolean;
  /**
   * The agent's pointer goes to the element before `fill` / `press(selector)` / `focus` / `selectOption` /
   * `setInputFiles` (`keyboard-pointer.ts`). Read before every such action. Default: `off` (the SDK's own behaviour).
   */
  keyboardPointer?: () => KeyboardPointerMode;
  /** `false` turns off the clearer "covered" error texts (`obstruction.ts`). Default on. */
  obstructionHints?: boolean;
  /** `false` turns `blocked.ts` off (texts and early failure). Default on. */
  blocked?: boolean;
  /** `false` keeps the SDK's retries for blocked actions (texts stay; `blocked.ts`). Default on. */
  blockedFast?: boolean;
  /** Brings an agent tab forward when an action fails because it is behind another tab (`foreground-tab.ts`). */
  foreground?: ForegroundRescue;
  /** `false` keeps the SDK's own hit rules: no label / same-name relay, no move off a hover menu (`cover-relay.ts`). Default on. */
  coverRelay?: boolean;
}

/** Message of the sendError raised by the gate (the reason key, like the SDK's gated results). */
export const USER_IN_CONTROL = "BTWIN_TASK_SPACE_USER_IN_CONTROL";

const DISCOVER_EVENTS = new Set(["Target.targetCreated", "Target.targetDestroyed", "Target.targetInfoChanged"]);

/** Installed interceptor table of one mux. */
export interface SdkInterceptors {
  /** Removes every interceptor and listener. */
  dispose(): void;
  /** Forgets per-client state (discover flag). */
  forgetClient(clientId: ClientId): void;
  /** Whether a session is `btwinAutomation`-enabled (tests, diagnostics). */
  automated(sessionId: string): boolean;
  /** See `ObstructionHints.hintFor`. */
  actionHint(clientId: ClientId): { text: string; at: number } | undefined;
}

interface SessionFlags {
  automated: boolean;
  virtualRuntime: boolean;
}

/** Registers the table on `mux`. */
export function installSdkInterceptors(mux: CdpMux, deps: SdkInterceptorDeps): SdkInterceptors {
  const { store, ownership, tracker, dialogs, browserKey } = deps;
  const offs: Unsubscribe[] = [];
  const flags = new Map<string, SessionFlags>();
  const discover = new Map<ClientId, (event: CdpEvent) => void>();

  const notFound = (method: string): InterceptDecision => ({ kind: "error", code: CDP_ERROR.METHOD_NOT_FOUND, message: cdpMethodNotFoundMessage(method) });
  const notInSpace: InterceptDecision = { kind: "error", code: CDP_ERROR.SERVER_ERROR, message: CDP_TARGET_NOT_IN_SPACE };
  const spaceOf = (ctx: InterceptContext): SpaceRecord | undefined => {
    const s = store.record(ctx.spaceId);
    return s && s.browserKey === browserKey ? s : undefined;
  };
  const flagsOf = (sid: string): SessionFlags => {
    let f = flags.get(sid);
    if (!f) {
      f = { automated: false, virtualRuntime: false };
      flags.set(sid, f);
    }
    return f;
  };
  const on = (pattern: string, handler: (ctx: InterceptContext) => InterceptDecision | undefined | Promise<InterceptDecision | undefined>) =>
    offs.push(
      mux.registerInterceptor(pattern, (ctx) => {
        if (ctx.clientKind !== "sdk") return undefined;
        if (!deps.trace?.enabled) return handler(ctx);
        return deps.trace.time("icpt", pattern, () => handler(ctx), { method: ctx.command.method, client: ctx.clientId, target: ctx.targetId });
      }),
    );

  // 1. Gate + Space boundary + input bookkeeping (runs first for every method).
  on("*", (ctx) => {
    const space = spaceOf(ctx);
    if (space) {
      const reason = ownership.blockedReason(space);
      if (reason) return { kind: "sendError", message: reason, error_code: USER_IN_CONTROL };
    }
    if (ctx.targetId) {
      const tab = store.tab(ctx.targetId);
      if (tab && (!space || tab.spaceId !== space.id)) return notInSpace;
      if (ctx.command.method.startsWith("Input.")) ownership.inputs.record(ctx.targetId, ctx.command);
    }
    return undefined;
  });

  // 2. btwinAutomation.*.
  on("btwinAutomation.*", (ctx) => {
    const sid = ctx.command.sessionId;
    switch (ctx.command.method) {
      case "btwinAutomation.ping":
        return { kind: "respond", result: { result: "pong" } };
      case "btwinAutomation.enable":
        if (sid) flagsOf(sid).automated = true;
        return { kind: "respond", result: {} };
      case "btwinAutomation.disable":
        return (async (): Promise<InterceptDecision> => {
          if (sid) {
            const f = flagsOf(sid);
            f.automated = false;
            if (f.virtualRuntime) {
              f.virtualRuntime = false;
              await ctx.forward("Runtime.enable", {}, sid).catch(() => undefined);
            }
          }
          return { kind: "respond", result: {} };
        })();
      default:
        return notFound(ctx.command.method);
    }
  });

  // 3. Virtual Runtime.enable on automated sessions (never reaches the renderer).
  on("Runtime.enable", (ctx) => {
    const sid = ctx.command.sessionId;
    if (!sid) return undefined;
    const f = flagsOf(sid);
    if (!f.automated) return undefined;
    f.virtualRuntime = true;
    return { kind: "respond", result: {} };
  });
  on("Runtime.disable", (ctx) => {
    const sid = ctx.command.sessionId;
    const f = sid ? flags.get(sid) : undefined;
    if (f?.virtualRuntime) {
      f.virtualRuntime = false;
      return { kind: "respond", result: {} };
    }
    return undefined;
  });

  // 4. S3 cookie dump block and denied methods.
  for (const m of CDP_COOKIE_DUMP_METHODS) {
    on(m, (ctx) => {
      const urls = ctx.command.params?.urls;
      if (m === "Network.getCookies" && Array.isArray(urls) && urls.length > 0) return undefined;
      return notFound(m);
    });
  }
  for (const m of CDP_DENIED_METHODS) on(m, () => notFound(m));
  for (const p of CDP_DENIED_PREFIXES) on(`${p}*`, (ctx) => notFound(ctx.command.method));
  on("Target.setAutoAttach", (ctx) => (ctx.command.sessionId ? undefined : notFound(ctx.command.method)));

  // 5. Focus-stealing commands: logical activation only.
  on("Target.activateTarget", async (ctx) => {
    const space = spaceOf(ctx);
    const targetId = String(ctx.command.params?.targetId ?? "");
    if (!space) return { kind: "respond", result: {} };
    if (!space.targetIds.includes(targetId)) {
      await tracker.idle();
      if (!space.targetIds.includes(targetId)) return notInSpace;
    }
    await deps.activate(space, targetId);
    return { kind: "respond", result: {} };
  });
  on("Page.bringToFront", async (ctx) => {
    const space = spaceOf(ctx);
    if (space && ctx.targetId && space.targetIds.includes(ctx.targetId)) await deps.activate(space, ctx.targetId);
    return { kind: "respond", result: {} };
  });

  // 6. Virtual target discovery per client.
  on("Target.setDiscoverTargets", async (ctx) => {
    const wanted = !!ctx.command.params?.discover;
    if (!wanted) {
      discover.delete(ctx.clientId);
      return { kind: "respond", result: {} };
    }
    const already = discover.has(ctx.clientId);
    discover.set(ctx.clientId, ctx.emitToClient);
    if (!already) {
      // Chrome announces existing targets when discovery is switched on; do the same after the reply.
      const infos = await ctx
        .forward("Target.getTargets", {})
        .then((r: { targetInfos?: unknown[] }) => r.targetInfos ?? [])
        .catch(() => [] as unknown[]);
      setImmediate(() => {
        for (const targetInfo of infos) ctx.emitToClient({ method: "Target.targetCreated", params: { targetInfo } as Record<string, unknown> });
      });
    }
    return { kind: "respond", result: {} };
  });
  offs.push(
    mux.onBrowserEvent((e) => {
      if (e.sessionId) {
        if (e.method === "Target.detachedFromTarget") flags.delete(String(e.params?.sessionId ?? ""));
        return;
      }
      if (e.method === "Target.detachedFromTarget") {
        flags.delete(String(e.params?.sessionId ?? ""));
        return;
      }
      if (!DISCOVER_EVENTS.has(e.method)) return;
      if (deps.trace?.enabled) {
        const info = (e.params?.targetInfo ?? {}) as { targetId?: string; type?: string; url?: string; openerId?: string };
        deps.trace.write({
          kind: "discover",
          name: e.method,
          clients: discover.size,
          target: String(info.targetId ?? e.params?.targetId ?? "").slice(0, 6),
          type: info.type,
          url: info.url,
          opener: info.openerId ? info.openerId.slice(0, 6) : undefined,
        });
      }
      for (const emit of discover.values()) {
        try {
          emit(e);
        } catch {
          /* client gone */
        }
      }
    }),
  );

  // 7. Space boundary for browser-level target commands.
  on("Target.attachToTarget", async (ctx) => {
    const space = spaceOf(ctx);
    const targetId = String(ctx.command.params?.targetId ?? "");
    const tab = store.tab(targetId);
    if (tab) return space && tab.spaceId === space.id ? undefined : notInSpace;
    const info = await ctx
      .forward("Target.getTargetInfo", { targetId })
      .then((r: { targetInfo?: { type?: string; url?: string } }) => r.targetInfo)
      .catch(() => undefined);
    if (!info) return undefined; // let Chrome answer "No target with given id"
    // Extension targets (the companion's service worker and pages) are never an agent's: attached, a script could
    // call the daemon's extension surface or answer the extension's own windows.
    if (typeof info.url === "string" && info.url.startsWith("chrome-extension://")) return notInSpace;
    if (info.type !== "page") return undefined; // iframe, worker, …
    await tracker.idle();
    const late = store.tab(targetId);
    return late && space && late.spaceId === space.id ? undefined : notInSpace;
  });
  on("Target.closeTarget", async (ctx) => {
    const space = spaceOf(ctx);
    const targetId = String(ctx.command.params?.targetId ?? "");
    if (!space || !space.targetIds.includes(targetId)) return notInSpace;
    if (space.targetIds.length === 1) {
      // Keep the Space window open (assumption: the SDK keeps the Space when its last tab closes).
      await deps.createTab(space, "about:blank", true);
    } else if (space.activeTargetId === targetId) {
      const rest = space.targetIds.filter((t) => t !== targetId);
      space.activeTargetId = rest[rest.length - 1];
    }
    ownership.expectAgentTabAction({ targetId, spaceId: space.id });
    return undefined;
  });
  on("Target.createTarget", async (ctx) => {
    const space = spaceOf(ctx);
    if (!space) return notInSpace;
    const url = typeof ctx.command.params?.url === "string" ? (ctx.command.params.url as string) : "about:blank";
    try {
      const targetId = await deps.createTab(space, url || "about:blank", !ctx.command.params?.background);
      return { kind: "respond", result: { targetId } };
    } catch (error) {
      return { kind: "error", code: CDP_ERROR.SERVER_ERROR, message: String((error as Error)?.message ?? error) };
    }
  });

  // 8. Dialog re-issue on Page.enable.
  on("Page.enable", async (ctx) => {
    const sid = ctx.command.sessionId;
    const dialog = ctx.targetId ? dialogs.get(ctx.targetId) : undefined;
    if (!sid || !dialog) return undefined;
    const result = await ctx.forward("Page.enable", ctx.command.params ?? {}, sid).catch(() => ({}));
    setImmediate(() => ctx.emitToClient({ method: "Page.javascriptDialogOpening", params: dialog, sessionId: sid }));
    return { kind: "respond", result: (result ?? {}) as Record<string, unknown> };
  });

  // 9. SDK element probes in an isolated world.
  const probes = new ProbeWorlds();
  // 9a. Hit tests: a click on a target's own label or on its same-name twin counts (`cover-relay.ts`); patched before
  // any interceptor below sends the script.
  const relay = deps.coverRelay !== false;
  const hover = relay && mux.agentInput ? new HoverAway(mux, probes) : undefined;
  if (relay) {
    on("Runtime.evaluate", relayPatch);
    on("Runtime.callFunctionOn", relayPatch);
  }
  // The actionability blocker probe also gets the "close it first" step (9c below); it runs where it ran before
  // (isolated world when probes are isolated, main world without), then the answer is extended.
  // A blocked action names what blocks it and fails early when that has a next step (`blocked.ts`).
  const blocked = deps.obstructionHints !== false && deps.blocked !== false ? new BlockedActions(probes, { fast: deps.blockedFast !== false }) : undefined;
  const explain = async (ctx: InterceptContext, reply: Record<string, unknown>) => {
    // A menu open under the pointer covers the element: move the pointer off it; the SDK's own retry tries again.
    const v = (reply?.result as { value?: unknown } | undefined)?.value;
    const sid = ctx.command.sessionId;
    const expr = (ctx.command.params as { expression?: unknown } | undefined)?.expression;
    if (hover && sid && typeof v === "string" && v.endsWith(" intercepts pointer events") && typeof expr === "string") {
      const elements = blockerElements(expr);
      if (elements) await hover.fromElements(ctx, sid, elements).catch(() => false);
    }
    return withNextStep(blocked ? await blocked.probe(ctx, reply).catch(() => reply) : reply);
  };
  on("Runtime.evaluate", async (ctx) => {
    const blocker = deps.obstructionHints !== false && isBlockerProbe(ctx.command.params as Record<string, unknown> | undefined);
    if (!blocker) {
      const early = blocked?.next(ctx);
      if (early) return early;
      if (blocked && matchDiagnosticsElements(ctx.command.params as Record<string, unknown> | undefined)) {
        const d = await blocked.matchDiagnostics(ctx);
        if (d) return d;
      }
      return deps.isolateElementProbes === true ? probes.intercept(ctx) : undefined;
    }
    const d = deps.isolateElementProbes === true ? await probes.intercept(ctx) : undefined;
    if (d) return d.kind === "respond" ? { kind: "respond", result: await explain(ctx, d.result) } : d;
    const sid = ctx.command.sessionId;
    if (!sid) return undefined;
    deps.stall?.enabled && deps.stall.sent(ctx);
    try {
      const reply = (await ctx.forward("Runtime.evaluate", (ctx.command.params ?? {}) as Record<string, unknown>, sid)) as Record<string, unknown>;
      return { kind: "respond", result: await explain(ctx, reply) };
    } catch {
      return undefined;
    }
  });
  if (blocked) {
    on("Runtime.callFunctionOn", (ctx) => (isRoleProbe(ctx.command.params as Record<string, unknown> | undefined) ? (deps.stall?.enabled && deps.stall.sent(ctx), blocked.roleProbe(ctx)) : undefined));
    on("Accessibility.getFullAXTree", (ctx) => blocked.next(ctx));
  }
  // The probe world is also used by 9b and 9c: forget it with its session.
  offs.push(
    mux.onBrowserEvent((event) => {
      if (event.method === "Target.detachedFromTarget") {
        const sid = String((event.params as { sessionId?: string })?.sessionId ?? "");
        probes.forget(sid);
        blocked?.forget(sid);
        hover?.forget(sid);
      }
    }),
  );

  // 9b. The agent's pointer goes to the element before an element-targeted keyboard action.
  if (deps.keyboardPointer) {
    const pointer = new KeyboardPointer(mux, probes, deps.keyboardPointer);
    on("Runtime.callFunctionOn", (ctx) => pointer.intercept(ctx));
  }

  // 9c. "Covered" errors name what covers the element and the next step (the SDK's point calls; `obstruction.ts`).
  const hints = deps.obstructionHints !== false ? new ObstructionHints(probes, deps.stall?.enabled ? (ctx) => deps.stall!.sent(ctx) : undefined, blocked, deps.foreground, undefined, hover) : undefined;
  if (hints) on("Runtime.callFunctionOn", (ctx) => hints.intercept(ctx));

  // 9d. A script patched in 9a that nothing above answered goes to Chrome as patched.
  if (relay) {
    const sent = deps.stall?.enabled ? (ctx: InterceptContext) => deps.stall!.sent(ctx) : undefined;
    on("Runtime.evaluate", (ctx) => relaySend(ctx, sent));
    on("Runtime.callFunctionOn", (ctx) => relaySend(ctx, sent));
  }

  // 10. Last: the command goes to Chrome. The stall watcher starts its clock (observe only, always passes).
  if (deps.stall?.enabled) {
    on("*", (ctx) => {
      deps.stall!.sent(ctx);
      return undefined;
    });
  }

  return {
    dispose() {
      probes.clear();
      for (const off of offs.splice(0)) off();
      discover.clear();
      flags.clear();
    },
    forgetClient(clientId) {
      discover.delete(clientId);
    },
    automated(sessionId) {
      return !!flags.get(sessionId)?.automated;
    },
    actionHint(clientId) {
      return hints?.hintFor(clientId);
    },
  };
}
