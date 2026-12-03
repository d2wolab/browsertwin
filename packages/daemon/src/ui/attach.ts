/**
 * Wires I7 into the daemon: Space events → overlay + badge, toolbar button →
 * take/give back, unmatched user input → take over (transitions T1b, T1c,
 * T3b). The host provides {@link SpaceControl}; composition calls
 * {@link createUi}.
 *
 * @module
 */

import {
  overlayStateFor,
  uiText,
  type AgentInputLog,
  type CdpMux,
  type ExtensionBridge,
  type ControlSource,
  type OverlayState,
  type Space,
  type SpaceControl,
  type SpaceId,
  type SpaceRegistry,
  type Unsubscribe,
  type UserInputEvent,
  type UserTabActionKind,
} from "@wwt/protocol";
import { CdpOverlayController, STATE_HEX } from "@wwt/overlay";

import { ActivityTracker, observeAgentActivity, observeAgentPointer, type AgentPointerEvent } from "./activity.js";
import { AgentActionLog, observeAgentActions } from "./agent-actions.js";
import { CdpExtensionBridge, type IconState } from "./extension-bridge.js";
import { DaemonInputWatcher, type InputWatchMode } from "./input-watcher.js";
import { UiSessions } from "./sessions.js";

/**
 * Badge text per icon state. The toolbar icon carries the state (two cards, the one in
 * control in front); the badge is only a secondary cue for "attention".
 */
/** A sign-in page (host or path): leaving one after a hand-off suggests handing back. */
export const SIGN_IN_URL = /(^https?:\/\/(accounts?|login|signin|auth|sso|id|nid)\.)|[/?#&=](log-?in|sign-?in|signon|auth(orize)?|oauth2?|sso|session)(\b|[/?#&=._-])/i;

export const ICON_BADGE: Readonly<Record<IconState, string>> = { agent: "", user: "", idle: "", attention: "!" };

/** Tooltip of the toolbar icon. */
export function iconTooltip(state: IconState, stateText: string | undefined, lang: string = "ko", key: string | null = "Ctrl+Shift+Y"): string {
  // Korean or English (other UI languages read the English tooltip). `key` null: the shortcut is off.
  const t = lang !== "ko"
    ? { agent: "Agent is in control", user: key ? `You are in control (${key} to hand back)` : "You are in control", idle: "BrowserTwin", attention: "The agent is waiting for you" }
    : { agent: "AI가 조작 중", user: key ? `사용자가 조작 중 (${key}로 돌려주기)` : "사용자가 조작 중", idle: "BrowserTwin", attention: "AI가 기다리는 중 — 확인이 필요합니다" };
  return stateText && state !== "idle" ? `${t[state]} — ${stateText}` : t[state];
}

/** Badge text per state in `lang`. Kept for compatibility; the icon now carries the state. */
export function badgeText(lang: string = "ko"): Readonly<Record<OverlayState, string>> {
  return { agent: "AI", delegated: uiText(lang, "bar.me"), user: "", idle: "" };
}

/** Dependencies of {@link attachUi}. */
export interface AttachUiDeps {
  registry: SpaceRegistry;
  control: SpaceControl;
  overlay: {
    setSpaceState(spaceId: SpaceId, state: OverlayState, text?: string): Promise<void>;
    forget(targetId: string): void;
    setFrame?(targetId: string, on: boolean): void;
    /** Rich style: the in-page layer draws the cursor where it shows (`CdpOverlayController.setLayerCursor`). */
    setLayerCursor?(on: boolean): void;
    /** Rich style: no frame on a tab until the layer said it cannot show there (`CdpOverlayController.setFrameDefault`). */
    setFrameDefault?(on: boolean): void;
    /** Main-frame navigations of the agent's tabs, with the new URL (`CdpOverlayController.onNavigated`). */
    onNavigated?(listener: (targetId: string, url: string) => void): Unsubscribe;
  };
  watcher: DaemonInputWatcher;
  bridge?: UiBridge;
  /**
   * Tab actions it just caused for the agent (createTab, activateTarget,
   * closeTarget) are not the user's. Checked before a `userTabAction` takes over.
   */
  isAgentTabAction?(spaceId: SpaceId, targetId: string, kind?: UserTabActionKind): boolean;
  /**
   * A tab the person opened in the agent's window (`WWT_USER_TABS`). The product's layers (in-page layer,
   * overlay border, cursor) are drawn on the agent's tabs only: a user tab gets none, and loses one it had.
   */
  isUserTab?(spaceId: SpaceId, targetId: string): boolean;
  /**
   * `WWT_USER_TABS`: Input that is not about the agent's work (e.g. on a tab the person opened
   * in the agent's window). True → no take-over, no T4a activity from this input. Absent → every input counts (default).
   */
  ignoreUserInput?(e: UserInputEvent): boolean;
  /** Whether a host-API client (app) is subscribed. Without one, hand-offs raise an OS notification. */
  hasHostSubscriber?(): boolean;
  /**
   * `false` = none of the product's own display: no page bar, no hand-off card in the page, no
   * hand-off notification (the app that embeds the engine shows its own from `bar.poll`). The page edge and the agent's
   * pointer stay. Default on.
   */
  display?: boolean;
  /** 305: the take-over / give-back shortcut as the person reads it (`⌘⇧Y`); `null` = off. Default Ctrl+Shift+Y. */
  shortcutKey?: string | null;
  /** Brings a Space window to the front on a notification click (default: the extension). */
  showWindow?(space: Space): Promise<void>;
  /** Only these Spaces (e.g. `s => s.profileId === id` when there is one Chrome per profile). */
  spaceFilter?(space: Space): boolean;
  /**
   * `quiet` (default): Overlay border/cursor only, nothing in the page. `rich`: the
   * extension's in-page layer (edge glow, action label, control bar) where the page
   * can be scripted; the Overlay frame is dropped there, and so is the Overlay cursor arrow: the layer
   * draws the agent's cursor itself (layer state `cursor: true`).
   */
  uiStyle?: UiStyle;
  /** UI language of the rich layer (default `ko`). */
  lang?: string;
  /**
   * White dot grid over the whole window while the agent is in control (default `false`); it
   * fades out when the person takes control. Drawn by the rich layer, so it needs
   * `uiStyle: 'rich'`; `rich` alone does not turn it on. While shown it covers the viewport, so
   * IntersectionObserver v2 reports every element as not visible.
   */
  grid?: boolean;
  /**
   * Window edge while the agent is in control (rich only): `cloud` (default), `dots`, `none`. Embedders that want
   * no edge pass `none`.
   */
  edge?: UiEdge;
  /** Strength of the dot edge and the ripple, 1 … 3 (default 2). */
  edgeLevel?: UiEdgeLevel;
  /** Rings of dots spread from the agent's pointer when it arrives or clicks (rich only, default on; `false` = off). */
  ripple?: boolean;
  /** Over a picture (image, video, background image) the dot edge is drawn white over a faint shadow, a step stronger (default on; `false` = off). */
  edgeAdapt?: boolean;
  /**
   * Look of the clouds (rich only, edge `cloud`): `ab` (default) the clouds come
   * apart inward into dots the size of the grid's and swell once near the agent's clicks, `b` the same without the dots,
   * `plain` the clouds as before. Not given = the layer's default (`ab`); an unknown value is taken as `ab` with a warning.
   */
  cloudLook?: UiCloudLook;
  /**
   * True while a floating bar app shows this Chrome's bars (host API `bar.poll`): the page's own
   * bar is then not drawn (the layer's other parts stay). Default: never.
   */
  barWindow?(): boolean;
  /**
   * Where the floating bar sits in the space's window (host API `bar.place`). Not given to the layer any more: the edge
   * haze stays as it is behind the bar (moving the bar does not affect it).
   */
  barSpot?(spaceId: SpaceId): { x: number; y: number; width: number; height: number; windowWidth: number; windowHeight: number } | undefined;
  /** "Stop" on the control bar: stop the agent's work in the Space. Then the user gets control. */
  stop?(spaceId: SpaceId): void | Promise<void>;
  /**
   * Rich style: how long a tab of the agent may go without the layer saying it shows before the Overlay frame comes
   * back as the fallback (default {@link LAYER_CONFIRM_MS}). The person must always see that the agent is in control.
   */
  layerConfirmMs?: number;
  /**
   * Rich style: what the agent does without the mouse (reading, navigating; {@link ActivityTracker}) and where
   * its pointer last was on a tab (agent input log), so the layer can show a word and keep the cursor after a
   * page change.
   */
  activity?: {
    tracker: ActivityTracker;
    pointerOf(targetId: string): { x: number; y: number } | undefined;
    /** Agent pointer reports (see `observeAgentPointer`); the rich layer's cursor moves on these only. */
    onPointer?(listener: (targetId: string, e: AgentPointerEvent) => void): Unsubscribe;
  };
}

/** Look of the in-window status. */
export type UiStyle = "quiet" | "rich";

/**
 * The rich layer's window edge while the agent works (default `cloud`): `cloud` the
 * clouds (default), `dots` the dot grid stronger toward the edges (option), `none` no edge.
 */
export type UiEdge = "dots" | "cloud" | "none";
/** Strength of the dot edge and the cursor ripple: 1 faint, 2 (default), 3 strong. */
export type UiEdgeLevel = 1 | 2 | 3;
/** Look of the clouds: `ab` (default) dot fringe + click swell, `plain` the clouds as before. */
export type UiCloudLook = "ab" | "b" | "plain";

/** The 307 edge options as the layer state carries them (only the ones given; the layer's defaults fill the rest). */
export function edgeState(
  o: { edge?: UiEdge; edgeLevel?: UiEdgeLevel; ripple?: boolean; edgeAdapt?: boolean; cloudLook?: UiCloudLook },
  warn: (msg: string) => void = (m) => console.warn(m),
): { edge?: UiEdge; edgeLevel?: UiEdgeLevel; ripple?: boolean; edgeAdapt?: boolean; cloudLook?: UiCloudLook } {
  return {
    ...(o.edge ? { edge: o.edge } : {}),
    ...(o.edgeLevel ? { edgeLevel: o.edgeLevel } : {}),
    ...(o.ripple === undefined ? {} : { ripple: o.ripple }),
    ...(o.edgeAdapt === undefined ? {} : { edgeAdapt: o.edgeAdapt }),
    ...(o.cloudLook === undefined ? {} : { cloudLook: checkCloudLook(o.cloudLook, warn) }),
  };
}

/** `ab` or `plain` as given; anything else is taken as the default `ab`, with a warning (stderr, never stdout). */
export function checkCloudLook(v: unknown, warn: (msg: string) => void = (m) => console.warn(m)): UiCloudLook {
  if (v === "ab" || v === "b" || v === "plain") return v;
  warn(`[wwt] unknown cloudLook ${JSON.stringify(v)}: using "ab" (known: "ab", "b", "plain")`);
  return "ab";
}

/** I7 bridge plus the optional extras of {@link CdpExtensionBridge}. */
export type UiBridge = ExtensionBridge &
  Partial<Pick<CdpExtensionBridge, "clearNotification" | "showWindow" | "layer" | "layerSuspend" | "onLayerAction" | "onLayerHover" | "onLayerShown" | "onAvailability" | "setStatus" | "setIconState">>;

/**
 * Rich style: a tab whose layer has not said it shows within this time (worker busy past its 5 s answer limit, script
 * injection failed) gets the Overlay frame back, so the agent's control is never invisible.
 */
export const LAYER_CONFIRM_MS = 3000;

/** Arm time of the control bar after a user pointer was seen over it. */
export const BAR_ARM_MS = 4000;

/** Title of the hand-off notification in `lang`. */
export function handoffTitle(lang: string = "ko"): string {
  return uiText(lang, "notify.handoffTitle");
}

/** Body of the hand-off notification in `lang`. */
export function handoffMessage(space: Space, key: string | null = "Ctrl+Shift+Y", lang: string = "ko"): string {
  const what = space.stateText ? space.stateText : uiText(lang, "notify.handoffDefault", { name: space.name });
  return `${what}\n${key ? uiText(lang, "notify.handoffBack", { key }) : uiText(lang, "notify.handoffBackNoKey")}`;
}

/** Handle returned by {@link attachUi}. */
export interface UiAttachment {
  /** Epoch ms of the last user input (any kind, wheel included) in a Space (T4a grace). */
  lastUserInputAt(spaceId: SpaceId): number | undefined;
  /** Repaints a Space's layers (a tab became, or stopped being, the person's). */
  refresh(spaceId: SpaceId): void;
  /** Removes every subscription. */
  detach(): void;
}

function spaceOfWindow(registry: SpaceRegistry, windowId: number): Space | undefined {
  return registry.list().find((s) => s.windowId === windowId);
}

/**
 * View of a registry limited to some Spaces (one Chrome per profile: each
 * `createUi` handles only the Spaces of its own browser).
 */
export function filterRegistry(registry: SpaceRegistry, keep: (space: Space) => boolean): SpaceRegistry {
  const mine = (s: Space | undefined) => (s && keep(s) ? s : undefined);
  const ok = (id: SpaceId) => mine(registry.get(id)) !== undefined;
  return {
    list: () => registry.list().filter(keep),
    get: (id) => mine(registry.get(id)),
    spaceOfTarget: (t) => mine(registry.spaceOfTarget(t)),
    events: {
      on(event, listener) {
        return registry.events.on(event, (payload: any) => {
          if (event === "created" ? keep(payload as Space) : event === "closed" || ok(payload.spaceId)) (listener as (p: unknown) => void)(payload);
        });
      },
    },
  };
}

/**
 * Whether the rich layer (an extension content script) can be put into a page with this URL: http(s) pages except the
 * Chrome Web Store, where Chrome lets no extension script. chrome://, about:, data:, file: (needs a user switch),
 * devtools and other extensions' pages cannot be scripted. A PDF over https passes here; the extension reports it.
 */
export function layerCanScript(url: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return false;
  if (u.hostname === "chromewebstore.google.com") return false;
  if (u.hostname === "chrome.google.com" && u.pathname.startsWith("/webstore")) return false;
  return true;
}

/** Connects Space state, overlay, watcher and extension. */
export function attachUi(deps: AttachUiDeps): UiAttachment {
  const { control, overlay, watcher, bridge } = deps;
  const registry = deps.spaceFilter ? filterRegistry(deps.registry, deps.spaceFilter) : deps.registry;
  const offs: Unsubscribe[] = [];
  const lastInput = new Map<SpaceId, number>();
  const tabs = new Map<SpaceId, Set<string>>();

  const rich = deps.uiStyle === "rich";
  // Rich: one cursor only — the layer's where it shows, the Overlay arrow where it cannot (restricted pages).
  if (rich) overlay.setLayerCursor?.(true);
  // Rich with the extension: the Overlay frame is only the fallback for pages the layer cannot script, so it is off
  // until the layer says so for that page (36-blue-frame: it used to be drawn first and taken off once the layer answered).
  if (rich && bridge?.available() && bridge.layer) overlay.setFrameDefault?.(false);
  /** Spaces whose agent handed over and waits for the person (cleared by any other transition). */
  const attention = new Set<SpaceId>();
  const iconStateOf = (space: Space): IconState =>
    space.ownership === "agent" ? "agent" : space.ownership === "agentDelegatedToUser" ? (attention.has(space.id) ? "attention" : "user") : "idle";
  const refresh = (space: Space) => {
    const state = overlayStateFor(space.ownership);
    void overlay.setSpaceState(space.id, state, space.stateText || undefined);
    if (rich) paintLayer(space);
    if (!bridge?.available() || typeof space.windowId !== "number") return;
    const icon = iconStateOf(space);
    const lang = deps.lang ?? "ko";
    const quiet = (call: () => Promise<unknown> | undefined) => {
      try {
        void call()?.catch(() => {});
      } catch {
        // bridge without this method (older/fake bridge)
      }
    };
    const win = space.windowId;
    quiet(() => bridge.setIconState?.(win, icon));
    quiet(() => (typeof bridge.setBadge === "function" ? bridge.setBadge(win, ICON_BADGE[icon], "#DC2626") : undefined));
    quiet(() => bridge.setTitle?.(win, iconTooltip(icon, space.stateText || undefined, lang, deps.shortcutKey === undefined ? "Ctrl+Shift+Y" : deps.shortcutKey)));
    if (bridge.setStatus) {
      const mode = space.ownership === "agent" ? "agent" : space.ownership === "agentDelegatedToUser" ? "user" : undefined;
      void bridge
        .setStatus(space.windowId, mode ? { mode, title: space.name, label: space.stateText || "", lang, attention: icon === "attention" } : undefined)
        .catch(() => {});
    }
  };

  /** Last activity/pointer sent per tab: an unchanged one is not sent again (slow extension calls). */
  const sentActivity = new Map<string, string>();
  const activityState = (t: string) => {
    const a = deps.activity;
    if (!a) return {};
    const p = a.pointerOf(t);
    return { activity: a.tracker.of(t) ?? "", ...(p ? { pointer: { x: Math.round(p.x), y: Math.round(p.y) } } : {}) };
  };
  /** Tabs whose layer was removed because the person owns them (not sent again). */
  const clearedUserTabs = new Set<string>();
  /**
   * The agent's hand-off: its message for the person (`""` = the layer's default words), and whether
   * the tab has left the sign-in page it was handed over on (the layer then suggests handing back; nothing is taken).
   */
  const handOffState = (space: Space): { handoff?: string; handoffLeftSignIn?: boolean } => {
    const h = space.ownership === "agentDelegatedToUser" ? space.handOff : undefined;
    if (!h) return {};
    const left = !!h.url && SIGN_IN_URL.test(h.url) && !!h.nowUrl && h.nowUrl !== h.url && !SIGN_IN_URL.test(h.nowUrl);
    return { handoff: h.message, ...(left ? { handoffLeftSignIn: true } : {}) };
  };
  /** Layer answers per tab: only the newest one sets the frame (an older "cannot show" may arrive later). */
  const layerSeq = new Map<string, number>();
  /** Tabs whose layer said it shows on the current page (cleared by a navigation and when the extension goes). */
  const layerShown = new Set<string>();
  const frameSetter = (t: string) => {
    const seq = (layerSeq.get(t) ?? 0) + 1;
    layerSeq.set(t, seq);
    return (on: boolean): boolean => {
      if (layerSeq.get(t) !== seq) return false;
      if (on) layerShown.delete(t);
      overlay.setFrame?.(t, on);
      return true;
    };
  };
  /** The layer's word for a tab: shows (frame off) or not (frame on); an older word than the newest is ignored. */
  const layerSaid = (t: string, shows: boolean, set: (on: boolean) => boolean) => {
    if (set(!shows) && shows) layerShown.add(t);
  };
  // Fallback: the frame is off until the layer says something, so a layer that never answers would
  // leave the agent's control invisible. A tab not confirmed within layerConfirmMs gets the frame back; a later "shows"
  // takes it off again.
  const confirmMs = deps.layerConfirmMs ?? LAYER_CONFIRM_MS;
  const watchdogs = new Map<string, ReturnType<typeof setTimeout>>();
  const agentsTab = (t: string): boolean => {
    const s = registry.spaceOfTarget(t);
    return !!s && (s.ownership === "agent" || s.ownership === "agentDelegatedToUser") && !deps.isUserTab?.(s.id, t);
  };
  const fallBack = (t: string) => {
    if (layerShown.has(t) || !agentsTab(t)) return;
    overlay.setFrame?.(t, true);
  };
  const watchLayer = (t: string) => {
    if (!rich || layerShown.has(t) || watchdogs.has(t)) return;
    const timer = setTimeout(() => {
      watchdogs.delete(t);
      fallBack(t);
    }, confirmMs);
    timer.unref?.();
    watchdogs.set(t, timer);
  };
  offs.push(() => {
    for (const timer of watchdogs.values()) clearTimeout(timer);
    watchdogs.clear();
  });
  const paintLayer = (space: Space) => {
    // Extension gone for now (a worker that stalls for seconds is taken as gone): the layers already in the pages stay,
    // so the frames stay as they are too. Without the extension from the start, frames are on by default.
    if (!bridge?.available() || !bridge.layer) return;
    const mode = space.ownership === "agent" ? "agent" : space.ownership === "agentDelegatedToUser" ? "user" : "hidden";
    const st = { mode, title: space.name, label: space.stateText || "", lang: deps.lang ?? "ko", bar: deps.display !== false && !(deps.barWindow?.() ?? false), attention: attention.has(space.id), grid: deps.grid === true, cursor: true, ...edgeState(deps), ...(deps.display === false ? {} : handOffState(space)), ...(deps.shortcutKey !== undefined ? { key: deps.shortcutKey ?? "" } : {}) } as const;
    for (const t of space.targetIds) {
      if (deps.isUserTab?.(space.id, t)) {
        // The person's tab: no layer. One that was painted before it was known as theirs is cleared once.
        if (!clearedUserTabs.has(t)) {
          clearedUserTabs.add(t);
          sentActivity.delete(t);
          overlay.forget(t);
          void bridge.layer(t, { mode: "hidden" }).catch(() => {});
        }
        continue;
      }
      clearedUserTabs.delete(t);
      const extra = activityState(t);
      if (deps.activity) sentActivity.set(t, JSON.stringify(extra));
      const frame = frameSetter(t);
      if (mode !== "hidden") watchLayer(t);
      void bridge
        .layer(t, { ...st, ...extra })
        .then((ok) => (mode === "hidden" ? frame(true) : layerSaid(t, ok, frame)))
        // Unanswered (slow worker, failed injection): where the layer already showed on this page it stays, and so
        // does the frame (off); elsewhere the frame comes on, so the agent's control is never invisible.
        .catch(() => fallBack(t));
    }
  };

  const syncTabs = async (space: Space) => {
    const known = tabs.get(space.id) ?? new Set<string>();
    const now = new Set(space.targetIds);
    for (const t of known) {
      if (!now.has(t)) {
        watcher.unwatch(t);
        overlay.forget(t);
      }
    }
    tabs.set(space.id, now);
    if (typeof space.windowId === "number") watcher.noteWindow(space.windowId, space.id);
    await Promise.all(space.targetIds.filter((t) => !known.has(t)).map((t) => watcher.watch(space.id, t).catch(() => {})));
  };

  const takeOver = (spaceId: SpaceId, source: ControlSource) => {
    const s = registry.get(spaceId);
    if (!s || s.ownership !== "agent") return;
    void control.takeOver(spaceId, source).catch(() => {});
  };

  for (const s of registry.list()) {
    void syncTabs(s);
    refresh(s);
  }

  offs.push(
    registry.events.on("created", (s) => {
      void syncTabs(s);
      refresh(s);
    }),
    registry.events.on("closed", ({ spaceId }) => {
      for (const t of tabs.get(spaceId) ?? []) {
        watcher.unwatch(t);
        overlay.forget(t);
        deps.activity?.tracker.forget(t);
        sentActivity.delete(t);
      }
      tabs.delete(spaceId);
      lastInput.delete(spaceId);
    }),
    registry.events.on("tabsChanged", (e) => {
      const s = registry.get(e.spaceId);
      if (!s) return;
      void syncTabs(s);
      refresh(s);
    }),
    registry.events.on("control", (e) => {
      const s = registry.get(e.spaceId);
      if (!s) return;
      // T2 (agent handOff) and T6 (stall system hand-off) both use the attention icon.
      if (e.to === "agentDelegatedToUser" && e.from === "agent" && (e.source === "agent" || e.source === "system")) attention.add(s.id);
      else if (e.from !== e.to) attention.delete(s.id);
      refresh(s);
      if (!bridge?.available()) return;
      if (e.to === "agentDelegatedToUser" && e.from === "agent" && (e.source === "agent" || e.source === "system") && deps.display !== false && !(deps.hasHostSubscriber?.() ?? false)) {
        // T2 / T6 in standalone mode: tell the user outside the (possibly hidden) window.
        void bridge.notify(s.id, handoffTitle(deps.lang ?? "ko"), handoffMessage(s, deps.shortcutKey === undefined ? "Ctrl+Shift+Y" : deps.shortcutKey, deps.lang ?? "ko")).catch(() => {});
      } else if (e.to !== "agentDelegatedToUser") {
        void bridge.clearNotification?.(s.id).catch(() => {});
      }
    }),
    registry.events.on("stateChanged", (e) => {
      const s = registry.get(e.spaceId);
      if (s) refresh(s);
    }),
    watcher.on("userInput", (e) => {
      if (deps.ignoreUserInput?.(e)) return;
      lastInput.set(e.spaceId, e.at);
      if (e.kind === "wheel") {
        const s = registry.get(e.spaceId);
        if (s?.ownership === "agent") control.noteUserScroll(e.spaceId);
        return;
      }
      takeOver(e.spaceId, e.source === "viewer" ? "viewer-input" : "window-input");
    }),
    watcher.on("userTabAction", (e) => {
      if (deps.isAgentTabAction?.(e.spaceId, e.targetId, e.kind)) return;
      lastInput.set(e.spaceId, e.at);
      takeOver(e.spaceId, "window-input");
    }),
  );

  if (rich && deps.activity?.onPointer) {
    // Same point again without a press (the SDK moves, then presses at that point): not sent twice.
    const lastAim = new Map<string, string>();
    let aimN = 0;
    offs.push(
      deps.activity.onPointer((t, e) => {
        const s = registry.spaceOfTarget(t);
        if (!s || s.ownership !== "agent" || !bridge?.available() || !bridge.layer) return;
        const key = `${Math.round(e.x)},${Math.round(e.y)}`;
        if (!e.press && lastAim.get(t) === key) return;
        lastAim.set(t, key);
        void bridge.layer(t, { aim: { x: Math.round(e.x), y: Math.round(e.y), n: ++aimN, ...(e.press ? { press: true } : {}) } }).catch(() => {});
      }),
    );
  }

  if (rich && bridge?.layer && bridge.onAvailability) {
    // The extension went away (worker gone, turned off): the layers left in the pages can no longer stop the agent, so
    // every agent tab gets the frame and new tabs draw it at once. Back again: the layers are painted again, and each
    // one that shows takes its frame off.
    offs.push(
      bridge.onAvailability((up) => {
        if (!up) {
          overlay.setFrameDefault?.(true);
          for (const s of registry.list()) {
            if (s.ownership !== "agent" && s.ownership !== "agentDelegatedToUser") continue;
            for (const t of s.targetIds) {
              if (deps.isUserTab?.(s.id, t)) continue;
              layerShown.delete(t);
              frameSetter(t)(true);
            }
          }
          return;
        }
        overlay.setFrameDefault?.(false);
        for (const s of registry.list()) refresh(s);
      }),
    );
  }

  if (rich && bridge?.available() && bridge.layer && overlay.onNavigated) {
    // A new page: frame off at once where the layer can script it (http/https), on where it cannot. The extension's
    // report (below) corrects the rest (a PDF over https, a page it failed on) when it comes; it can take seconds while
    // the worker is busy, and an Overlay frame left from the previous page would show meanwhile (36-blue-frame).
    offs.push(
      overlay.onNavigated((t, url) => {
        const s = registry.spaceOfTarget(t);
        if (!s || (s.ownership !== "agent" && s.ownership !== "agentDelegatedToUser") || deps.isUserTab?.(s.id, t)) return;
        layerShown.delete(t);
        const can = layerCanScript(url);
        frameSetter(t)(!can);
        // the extension's report comes for a page it can script; when it does not, the frame comes back
        if (can) watchLayer(t);
      }),
    );
  }

  if (rich && bridge?.onLayerShown) {
    // Whether the layer shows can change with the page (a restricted page ↔ a normal one). The extension pushes the
    // layer again after each navigation and says whether it shows: the Overlay frame follows (off where it shows).
    offs.push(
      bridge.onLayerShown((e) => {
        const s = registry.spaceOfTarget(e.targetId);
        if (!s || (s.ownership !== "agent" && s.ownership !== "agentDelegatedToUser") || deps.isUserTab?.(s.id, e.targetId)) return;
        layerSaid(e.targetId, e.ok, frameSetter(e.targetId));
      }),
    );
  }

  if (rich && deps.activity) {
    offs.push(
      deps.activity.tracker.onChange((t) => {
        const s = registry.spaceOfTarget(t);
        if (!s || s.ownership !== "agent" || !bridge?.available() || !bridge.layer) return;
        const extra = activityState(t);
        const key = JSON.stringify(extra);
        if (sentActivity.get(t) === key) return;
        sentActivity.set(t, key);
        void bridge.layer(t, extra).catch(() => {});
      }),
    );
  }

  if (bridge) {
    offs.push(
      bridge.onToolbarAction((e) => {
        const s = (e.targetId ? registry.spaceOfTarget(e.targetId) : undefined) ?? spaceOfWindow(registry, e.windowId);
        if (!s) return;
        const wantTake = e.action === "takeOver" || (e.action === "toggle" && s.ownership === "agent");
        if (wantTake) {
          takeOver(s.id, "window-button");
        } else if (s.ownership === "agentDelegatedToUser") {
          void control.giveBack(s.id, "window-button").catch(() => {});
        }
      }),
      // Control-bar (rich) and toolbar-panel buttons arrive as layer actions.
      ...(bridge.onLayerAction
        ? [
            bridge.onLayerAction((e) => {
              const s = registry.spaceOfTarget(e.targetId);
              if (!s) return;
              if (e.action === "takeOver") takeOver(s.id, "window-button");
              else if (e.action === "giveBack") {
                if (s.ownership === "agentDelegatedToUser") void control.giveBack(s.id, "window-button").catch(() => {});
              } else if (e.action === "stop") {
                void Promise.resolve(deps.stop?.(s.id))
                  .catch(() => {})
                  .then(() => takeOver(s.id, "window-button"));
              }
            }),
          ]
        : []),
      ...(rich && bridge.onLayerHover
        ? [
            bridge.onLayerHover((e) => {
              const s = registry.spaceOfTarget(e.targetId);
              if (!s || s.ownership !== "agent") return;
              // Only a pointer the agent did not move arms the bar (agent hit tests/clicks pass through it).
              if (watcher.isAgentPointer(e.targetId, e.x, e.y, e.hoverAt)) return;
              void bridge.layer?.(e.targetId, { armedUntil: Date.now() + BAR_ARM_MS }).catch(() => {});
            }),
          ]
        : []),
      bridge.onNotificationClick((e) => {
        const s = registry.get(e.spaceId);
        if (!s) return;
        // A click on our notification is a user request to see the window (not an R4 violation).
        const show =
          deps.showWindow ??
          ((sp: Space) => bridge.showWindow?.(sp.windowId, sp.realActiveTargetId || sp.activeTargetId || undefined) ?? Promise.resolve());
        void show(s).catch(() => {});
      }),
    );
  }

  return {
    lastUserInputAt: (spaceId) => lastInput.get(spaceId),
    refresh: (spaceId) => {
      const s = registry.get(spaceId);
      if (s) refresh(s);
    },
    detach: () => offs.forEach((f) => f()),
  };
}


/**
 * Reference-counted suspension of the rich in-page layer per tab. Every capture path (SDK screenshots through
 * {@link guardScreenshots}, snapshots through `hideForCapture`) takes a hold; the layer comes back only when the last
 * hold on that tab is released, so two overlapping captures cannot un-hide it under each other.
 * @returns `hold(targetId)` → release function (idempotent). The hold resolves once the layer is hidden (or could not be).
 */
export function createLayerHolds(suspend: (targetId: string, on: boolean) => Promise<unknown>): (targetId: string) => Promise<() => Promise<void>> {
  const holds = new Map<string, { n: number; ready: Promise<boolean> }>();
  return async (targetId) => {
    let h = holds.get(targetId);
    if (!h) {
      h = { n: 0, ready: suspend(targetId, true).then((r) => r !== false, () => false) };
      holds.set(targetId, h);
    }
    const mine = h;
    mine.n++;
    await mine.ready;
    let released = false;
    return async () => {
      if (released) return;
      released = true;
      if (--mine.n > 0) return;
      if (holds.get(targetId) === mine) holds.delete(targetId);
      if (await mine.ready) await Promise.resolve(suspend(targetId, false)).catch(() => {});
    };
  };
}

/**
 * SDK `Page.captureScreenshot` without the overlay (the Overlay layer would
 * otherwise be in captures). The interceptor hides the tab's overlay, forwards the command
 * itself and restores the overlay after the reply. Screencasts keep it.
 */
export function guardScreenshots(
  mux: Pick<CdpMux, "registerInterceptor">,
  overlay: { suspend?(targetId: string): Promise<() => Promise<void>> },
  registry?: SpaceRegistry,
  layer?: { suspend(targetId: string, on: boolean): Promise<unknown> } | { hold(targetId: string): Promise<() => Promise<void>> },
): Unsubscribe {
  const hold = !layer ? undefined : "hold" in layer ? (t: string) => layer.hold(t) : createLayerHolds((t, on) => layer.suspend(t, on));
  return mux.registerInterceptor("Page.captureScreenshot", async (ctx) => {
    if (!ctx.targetId || !overlay.suspend) return undefined;
    if (registry) {
      // Never bypass the host's gate/boundary (interceptor order must not matter): only
      // capture ourselves for an agent-owned Space whose tab this is; otherwise pass.
      const space = ctx.spaceId !== undefined ? registry.get(ctx.spaceId) : undefined;
      if (!space || space.ownership !== "agent" || !space.targetIds.includes(ctx.targetId)) return undefined;
    }
    const restore = await overlay.suspend(ctx.targetId);
    const release = hold ? await hold(ctx.targetId).catch(() => async () => {}) : undefined;
    try {
      const result = await ctx.forward(ctx.command.method, ctx.command.params, ctx.command.sessionId);
      return { kind: "respond", result: result ?? {} };
    } catch (e) {
      const err = e as { code?: number; message?: string };
      return { kind: "error", code: typeof err.code === "number" ? err.code : -32000, message: err.message ?? String(e) };
    } finally {
      await release?.().catch(() => {});
      await restore();
    }
  });
}


/** Late-bound part of {@link createUi}: the Space model (the host's host exists only after the UI parts). */
export interface UiAttachOptions {
  registry: SpaceRegistry;
  control: SpaceControl;
  /** Spaces of this Chrome only (one createUi per profile), e.g. `s => s.profileId === id`. */
  spaceFilter?(space: Space): boolean;
  /** See {@link AttachUiDeps.isAgentTabAction} (`host.ownership.isAgentTabAction`). */
  isAgentTabAction?(spaceId: SpaceId, targetId: string, kind?: UserTabActionKind): boolean;
  /** See {@link AttachUiDeps.ignoreUserInput} (user tabs). */
  ignoreUserInput?(e: UserInputEvent): boolean;
  /** See {@link AttachUiDeps.isUserTab}. */
  isUserTab?(spaceId: SpaceId, targetId: string): boolean;
  /** See {@link AttachUiDeps.hasHostSubscriber}. */
  hasHostSubscriber?(): boolean;
  /** See {@link AttachUiDeps.display}. */
  display?: boolean;
  /** See {@link AttachUiDeps.shortcutKey}. */
  shortcutKey?: string | null;
  /** See {@link AttachUiDeps.barWindow}. */
  barWindow?(): boolean;
  /** See {@link AttachUiDeps.barSpot}. */
  barSpot?: AttachUiDeps["barSpot"];
  /** See {@link AttachUiDeps.showWindow} (WindowControl, if preferred). */
  showWindow?(space: Space): Promise<void>;
  /** See {@link AttachUiDeps.uiStyle} (default `quiet`). */
  uiStyle?: UiStyle;
  /** See {@link AttachUiDeps.lang}. */
  lang?: string;
  /** See {@link AttachUiDeps.grid} (default `false`). */
  grid?: boolean;
  /** See {@link AttachUiDeps.edge} (default `cloud`). */
  edge?: UiEdge;
  /** See {@link AttachUiDeps.edgeLevel} (default 2). */
  edgeLevel?: UiEdgeLevel;
  /** See {@link AttachUiDeps.ripple} (default on). */
  ripple?: boolean;
  /** See {@link AttachUiDeps.edgeAdapt} (default on). */
  edgeAdapt?: boolean;
  /** See {@link AttachUiDeps.cloudLook} (default `ab`). */
  cloudLook?: UiCloudLook;
  /** See {@link AttachUiDeps.stop}. */
  stop?(spaceId: SpaceId): void | Promise<void>;
}

/** Options of {@link createUi}. With `registry`+`control` it attaches at once; otherwise call `ui.attach()` later. */
export interface CreateUiOptions extends Partial<UiAttachOptions> {
  mux: Pick<CdpMux, "browserCall" | "internalSession" | "onBrowserEvent" | "registerInterceptor">;
  agentLog: AgentInputLog;
  /** Unpacked extension folder (`@wwt/extension` `extensionDir()`); omit to run without the extension. */
  extensionPath?: string;
  /**
   * An already started bridge for this Chrome (the same instance given to the host as
   * `BrowserHandle.bridge`); then `extensionPath` is ignored and the extension is not loaded twice.
   */
  bridge?: CdpExtensionBridge;
  /** Force a user-input source. Default: content script when the extension is up. */
  inputMode?: InputWatchMode;
  /**
   * Toolbar icon opens a small panel (status, take over / stop / hand back; an extension
   * page, nothing in the web page) instead of toggling directly. Default false.
   */
  toolbarPanel?: boolean;
  /**
   * 305: the take-over / give-back shortcut is off: a shortcut press that still reaches the daemon (a profile that kept
   * the old key) is dropped; the toolbar icon works as before. Default false.
   */
  shortcutOff?: boolean;
  /** 305: the shortcut the extension's manifest asks for (`off` or a Chrome key): a profile that kept another one gets the extension installed afresh once. */
  shortcut?: string;
}

/** Everything the UI module provides, wired. */
export interface UiModules {
  overlay: CdpOverlayController;
  watcher: DaemonInputWatcher;
  bridge?: CdpExtensionBridge;
  actions: AgentActionLog;
  /** Set once attached (immediately when `registry`+`control` were given). */
  attachment?: UiAttachment;
  /** Why the extension is not in use, when it is not. */
  extensionError?: string;
  /** Connects the Space model (once). For composition where the host needs `overlay`/`watcher` first. */
  attach(options: UiAttachOptions): UiAttachment;
  /**
   * Hides the rich in-page layer of a tab for a capture that does not go through the CDP
   * interceptors (the snapshot engine calls Chrome directly): resolves once a frame without
   * the layer exists; call the returned function afterwards. No-op unless `uiStyle: 'rich'`.
   * Use: `const restore = await ui.hideForCapture(targetId); try { … } finally { await restore(); }`.
   */
  hideForCapture(targetId: string): Promise<() => Promise<void>>;
  dispose(): Promise<void>;
}

/**
 * Builds overlay, watcher and bridge on one CdpMux (one Chrome) and, when the
 * Space model is given, attaches them. Composition with the host's SdkHost:
 * `ui = await createUi({mux, agentLog, bridge})` → `new SdkHost({overlay: ui.overlay,
 * inputWatcher: ui.watcher, uiWiring: "external", …})` → `ui.attach({registry: host.store,
 * control: host.ownership, isAgentTabAction: …, spaceFilter: …})`.
 */
export async function createUi(o: CreateUiOptions): Promise<UiModules> {
  const actions = new AgentActionLog();
  const offObserve = observeAgentActions(o.mux, actions);
  const activity = new ActivityTracker();
  const offActivity = observeAgentActivity(o.mux, activity);
  const pointerListeners = new Set<(targetId: string, e: AgentPointerEvent) => void>();
  const offPointer = observeAgentPointer(o.mux, (t, e) => pointerListeners.forEach((l) => l(t, e)));
  const onPointer = (l: (targetId: string, e: AgentPointerEvent) => void): Unsubscribe => {
    pointerListeners.add(l);
    return () => pointerListeners.delete(l);
  };
  /** Where the agent's pointer last was on a tab (humanizer and SDK mouse events, last 30 min). */
  const pointerOf = (t: string) => {
    const recs = o.agentLog.query(t, Date.now() - 30 * 60_000);
    for (let i = recs.length - 1; i >= 0; i--) {
      const r = recs[i];
      if ((r.kind === "mouse" || r.kind === "wheel") && typeof r.x === "number" && typeof r.y === "number") return { x: r.x, y: r.y };
    }
    return undefined;
  };
  const sessions = new UiSessions(o.mux);
  let bridge: CdpExtensionBridge | undefined;
  let extensionError: string | undefined;
  const ownBridge = !o.bridge;
  if (o.bridge) {
    bridge = o.bridge;
    bridge.setActionLog(actions);
    if (!bridge.available()) extensionError = "bridge not available";
  } else if (o.extensionPath) {
    bridge = new CdpExtensionBridge(o.mux, { extensionPath: o.extensionPath, actions, ...(o.shortcutOff ? { shortcutOff: true } : {}), ...(o.shortcut !== undefined ? { shortcut: o.shortcut } : {}) });
    const r = await bridge.start();
    if (!r.ok) {
      extensionError = r.reason;
      await bridge.stop();
      bridge = undefined;
    }
  } else extensionError = "no extension path";
  if (bridge?.available() && o.toolbarPanel) await bridge.setPanel(true).catch(() => {});
  let registry: SpaceRegistry | undefined;
  /** Set by `attach`: the person's tabs get no overlay. */
  let userTab: ((spaceId: SpaceId, targetId: string) => boolean) | undefined;
  const overlay = new CdpOverlayController({
    session: (t) => sessions.get(t),
    tabsOf: (spaceId) => (registry?.get(spaceId)?.targetIds ?? []).filter((t) => !userTab?.(spaceId, t)),
    inputLog: o.agentLog,
  });
  const watcher = new DaemonInputWatcher({
    agentLog: o.agentLog,
    actions,
    bridge,
    session: (t) => sessions.get(t),
    onBrowserEvent: (l) => o.mux.onBrowserEvent(l),
    mode: o.inputMode,
  });
  const offs: Unsubscribe[] = [offObserve, offActivity, offPointer, () => pointerListeners.clear(), () => activity.dispose()];
  let richLayer = false;
  // One hold count per tab shared by snapshots (hideForCapture) and SDK screenshots (guardScreenshots).
  const layerHold = bridge ? createLayerHolds((t, on) => bridge!.layerSuspend(t, on)) : undefined;
  const ui: UiModules = {
    overlay,
    watcher,
    bridge,
    actions,
    extensionError,
    async hideForCapture(targetId) {
      if (!richLayer || !bridge?.available() || !layerHold) return async () => {};
      return layerHold(targetId);
    },
    attach(a) {
      if (ui.attachment) throw new Error("createUi: already attached");
      richLayer = a.uiStyle === "rich";
      userTab = a.isUserTab;
      const full = a.registry;
      registry = a.spaceFilter ? filterRegistry(full, a.spaceFilter) : full;
      ui.attachment = attachUi({
        registry,
        control: a.control,
        overlay,
        watcher,
        bridge,
        isAgentTabAction: a.isAgentTabAction,
        ...(a.isUserTab ? { isUserTab: a.isUserTab } : {}),
        ...(a.ignoreUserInput ? { ignoreUserInput: a.ignoreUserInput } : {}),
        hasHostSubscriber: a.hasHostSubscriber,
        ...(a.display === false ? { display: false } : {}),
        ...(a.shortcutKey !== undefined ? { shortcutKey: a.shortcutKey } : {}),
        barWindow: a.barWindow,
        ...(a.barSpot ? { barSpot: a.barSpot } : {}),
        showWindow: a.showWindow,
        uiStyle: a.uiStyle,
        lang: a.lang,
        grid: a.grid,
        ...edgeState(a),
        stop: a.stop,
        activity: { tracker: activity, pointerOf, onPointer },
      });
      offs.push(
        guardScreenshots(
          o.mux,
          overlay,
          registry,
          a.uiStyle === "rich" && layerHold ? { hold: layerHold } : undefined,
        ),
        full.events.on("closed", () => sessions.prune((t) => !!full.spaceOfTarget(t))),
      );
      return ui.attachment;
    },
    async dispose() {
      ui.attachment?.detach();
      offs.forEach((f) => f());
      watcher.dispose();
      overlay.dispose();
      if (ownBridge) await bridge?.stop();
      await sessions.closeAll();
    },
  };
  if (o.registry && o.control) {
    ui.attach({
      registry: o.registry,
      control: o.control,
      spaceFilter: o.spaceFilter,
      isAgentTabAction: o.isAgentTabAction,
      ...(o.ignoreUserInput ? { ignoreUserInput: o.ignoreUserInput } : {}),
      ...(o.isUserTab ? { isUserTab: o.isUserTab } : {}),
      hasHostSubscriber: o.hasHostSubscriber,
      ...(o.display === false ? { display: false } : {}),
      ...(o.shortcutKey !== undefined ? { shortcutKey: o.shortcutKey } : {}),
      barWindow: o.barWindow,
      ...(o.barSpot ? { barSpot: o.barSpot } : {}),
      showWindow: o.showWindow,
      uiStyle: o.uiStyle,
      lang: o.lang,
      grid: o.grid,
      ...edgeState(o),
      stop: o.stop,
    });
  }
  return ui;
}
