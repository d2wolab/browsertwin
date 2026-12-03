/**
 * Co-work mode (`WWT_COWORK=1`, default off): the person and the agent work on the same page
 * without handing control over.
 *
 * @module
 */

import type { CdpMux, InputWatcher, InternalSession, Space, SpaceControl, SpaceId, SpaceRegistry, Unsubscribe, UserInputEvent, UserTabActionKind } from "@wwt/protocol";

import { CoworkController } from "./controller.js";
import type { CoworkOptions, CoworkState } from "./controller.js";
import { registerCoworkInterceptor } from "./interceptor.js";
import { CdpCoworkPage } from "./page.js";

export { CoworkController } from "./controller.js";
export type { CoworkOptions, CoworkPage, CoworkState, CoworkStateEvent, PreviewKeys, PreviewOutcome } from "./controller.js";
export { COWORK_DECLINED_MESSAGE, COWORK_GATED, COWORK_TIMEOUT_MESSAGE, createCoworkHandler, registerCoworkInterceptor } from "./interceptor.js";
export { CdpCoworkPage, COWORK_WORLD, COWORK_WORLD_SOURCE } from "./page.js";

/** True when `WWT_COWORK=1`. */
export function coworkFromEnv(env: Record<string, string | undefined> = process.env): boolean {
  return env.WWT_COWORK === "1";
}

/**
 * Phase-2 options from the environment: `WWT_COWORK_PREVIEW=1` turns previews on (default off);
 * `WWT_COWORK_AUTO_MS=<ms>` auto-confirms a preview after that long (preview only, default off).
 */
export function coworkOptionsFromEnv(env: Record<string, string | undefined> = process.env): Partial<CoworkOptions> {
  if (env.WWT_COWORK_PREVIEW !== "1") return {};
  const auto = Number(env.WWT_COWORK_AUTO_MS);
  const autoOk = env.WWT_COWORK_AUTO_MS !== undefined && env.WWT_COWORK_AUTO_MS !== "" && Number.isFinite(auto) && auto >= 0;
  return { preview: true, ...(autoOk ? { autoConfirmMs: auto } : {}) };
}

/**
 * Wraps a {@link SpaceControl} for the UI module's `attachUi`: in a co-work Space, input inside the
 * window (`window-input`, `viewer-input`) no longer takes control. The toolbar button / shortcut and
 * the app still do (that is how the person leaves co-work for a while).
 */
export function coworkControl(control: SpaceControl, cowork: Pick<CoworkController, "isOn">, registry: Pick<SpaceRegistry, "get">): SpaceControl {
  return {
    takeOver: (spaceId, source, detail) => {
      if ((source === "window-input" || source === "viewer-input") && registry.get(spaceId)?.ownership === "agent" && cowork.isOn(spaceId)) {
        return Promise.resolve(undefined);
      }
      return control.takeOver(spaceId, source, detail);
    },
    giveBack: (spaceId, source) => control.giveBack(spaceId, source),
    ack: (spaceId) => control.ack(spaceId),
    noteUserScroll: (spaceId) => control.noteUserScroll(spaceId),
  };
}

/** Status text for the bar / badge tooltip while co-work holds something (shows `stateText`). */
export function coworkLabel(state: CoworkState, lang: string = "ko"): string | undefined {
  // Korean or English (other UI languages read the English words).
  if (state === "user") return lang !== "ko" ? "You are using the page — AI waits" : "사용자 입력 중 — AI 대기";
  if (state === "preview") return lang !== "ko" ? "AI suggestion — → to accept · Esc to dismiss" : "AI 제안 — → 확정 · Esc 취소";
  return undefined;
}

/**
 * Wraps a {@link SpaceRegistry} for the UI module's `attachUi`: in a co-work Space the status text becomes
 * {@link coworkLabel} while the person holds the page (or a preview waits), and `stateChanged` fires when
 * that changes, so the existing bar / badge / tooltip show who holds the page without any UI change.
 */
export function coworkRegistry(registry: SpaceRegistry, cowork: Pick<CoworkController, "isOn" | "state" | "on">, lang: string = "ko"): SpaceRegistry {
  const view = <T extends Space | undefined>(s: T): T => {
    if (!s || s.ownership !== "agent" || !cowork.isOn(s.id)) return s;
    const label = coworkLabel(cowork.state(s.id), lang);
    return (label ? { ...s, stateText: label } : s) as T;
  };
  return {
    list: () => registry.list().map((s) => view(s)),
    get: (id) => view(registry.get(id)),
    spaceOfTarget: (t) => view(registry.spaceOfTarget(t)),
    events: {
      on: ((event: string, listener: (payload: unknown) => void) => {
        const off = registry.events.on(event as "stateChanged", listener as never);
        if (event !== "stateChanged") return off;
        const last = new Map<SpaceId, string>();
        const off2 = cowork.on((e) => {
          const s = view(registry.get(e.spaceId));
          if (!s) return;
          if (last.get(e.spaceId) === s.stateText) return;
          last.set(e.spaceId, s.stateText);
          listener({ spaceId: e.spaceId, stateText: s.stateText, resumePending: s.resumePending });
        });
        return () => {
          off();
          off2();
        };
      }) as SpaceRegistry["events"]["on"],
    },
  };
}

/** What {@link attachCowork} needs from one Chrome. */
export interface AttachCoworkDeps {
  mux: Pick<CdpMux, "registerInterceptor" | "internalSession">;
  watcher: Pick<InputWatcher, "on">;
  registry: Pick<SpaceRegistry, "get"> & Partial<Pick<SpaceRegistry, "events" | "spaceOfTarget">>;
  /** Virtual cursor (overlay). */
  showCursor?: (targetId: string, x: number, y: number) => Promise<void>;
  /** Tab actions the agent itself caused are not the person's. */
  isAgentTabAction?: (spaceId: SpaceId, targetId: string, kind?: UserTabActionKind) => boolean;
  /** Co-work applies to this Space (default: agent Spaces of this Chrome). */
  enabledFor?: (spaceId: SpaceId) => boolean;
  /** Tab action that is not about the agent's work (user tabs). */
  ignoreTabAction?: (spaceId: SpaceId, targetId: string, kind?: UserTabActionKind) => boolean;
  /** Input that is not about the agent's work (user tabs): it holds nothing. */
  ignoreUserInput?: (e: UserInputEvent) => boolean;
  /** Stops the agent's in-flight input on one tab (the Chrome's `InputHumanizer.interrupt`). */
  interruptTab?: (targetId: string) => Promise<unknown> | void;
  options?: Partial<Omit<CoworkOptions, "page" | "showCursor" | "enabledFor">>;
  log?: (message: string) => void;
}

/** Co-work wiring for one Chrome. */
export interface CoworkHandle {
  controller: CoworkController;
  /** `control` to hand to `attachUi` instead of the plain one. */
  wrap(control: SpaceControl): SpaceControl;
  /** `registry` to hand to `attachUi` instead of the plain one (co-work status text). */
  wrapRegistry(registry: SpaceRegistry, lang?: string): SpaceRegistry;
  dispose(): void;
}

/** Creates the controller, the interceptor and the input subscription for one Chrome. */
export function attachCowork(deps: AttachCoworkDeps): CoworkHandle {
  const sessions = new Map<string, Promise<InternalSession>>();
  const sessionOf = (targetId: string) => {
    let p = sessions.get(targetId);
    if (!p) {
      p = deps.mux.internalSession(targetId);
      p.catch(() => sessions.delete(targetId));
      sessions.set(targetId, p);
    }
    return p;
  };
  const page = new CdpCoworkPage(sessionOf);
  const controller = new CoworkController({
    ...deps.options,
    page,
    ...(deps.showCursor ? { showCursor: deps.showCursor } : {}),
    ...(deps.enabledFor ? { enabledFor: deps.enabledFor } : {}),
    ...(deps.interruptTab
      ? {
          interrupt: (spaceId: SpaceId) => {
            for (const t of deps.registry.get(spaceId)?.targetIds ?? []) void Promise.resolve(deps.interruptTab!(t)).catch(() => {});
          },
        }
      : {}),
    ...(deps.log ? { log: (m: string, e?: unknown) => deps.log!(`${m}${e ? ` ${(e as Error)?.message ?? String(e)}` : ""}`) } : {}),
  });
  const offs: Unsubscribe[] = [];
  offs.push(registerCoworkInterceptor(deps.mux, { controller, registry: deps.registry, ...(deps.log ? { log: deps.log } : {}) }));
  offs.push(deps.watcher.on("userInput", (e) => !deps.ignoreUserInput?.(e) && controller.onUserInput(e)));
  offs.push(
    deps.watcher.on("userTabAction", (e) => {
      if (deps.isAgentTabAction?.(e.spaceId, e.targetId, e.kind)) return;
      if (deps.ignoreTabAction?.(e.spaceId, e.targetId, e.kind)) return;
      controller.onUserTabAction(e);
    }),
  );
  if (deps.registry.events) {
    offs.push(deps.registry.events.on("closed", ({ spaceId }) => controller.forget(spaceId)));
    offs.push(
      deps.registry.events.on("control", (e) => {
        if (e.to !== "agent") controller.cancel(e.spaceId);
      }),
    );
    offs.push(
      deps.registry.events.on("tabsChanged", () => {
        // Drop sessions of tabs that left every Space (closed tabs).
        if (!deps.registry.spaceOfTarget) return;
        for (const t of [...sessions.keys()]) {
          if (deps.registry.spaceOfTarget(t)) continue;
          page.forget(t);
          void sessions.get(t)?.then((x) => x.detach()).catch(() => {});
          sessions.delete(t);
        }
      }),
    );
  }
  return {
    controller,
    wrap: (control) => coworkControl(control, controller, deps.registry),
    wrapRegistry: (registry, lang) => coworkRegistry(registry, controller, lang),
    dispose: () => {
      controller.dispose();
      for (const o of offs.splice(0)) o();
      for (const p of sessions.values()) void p.then((s) => s.detach()).catch(() => {});
      sessions.clear();
    },
  };
}
