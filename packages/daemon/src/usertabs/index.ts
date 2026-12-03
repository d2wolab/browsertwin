/**
 * User tabs in an agent window (options `WWT_USER_TABS` (default ON; `0` = off) / `WWT_TAB_GROUPS`
 * (default on; `0` = off)).
 *
 * Rule: in an agent-controlled Space window, a tab the person opens
 * (Ctrl+T, the new-tab button) — and popups that tab opens — is a **user tab**:
 *
 * | the person …                                   | with `WWT_USER_TABS=0` | by default (user tabs on)     |
 * |------------------------------------------------|--------------------|-------------------------------|
 * | opens a new tab                                 | take-over          | user tab, agent keeps working |
 * | clicks / types / navigates / closes a user tab  | take-over          | nothing (their own tab)       |
 * | switches to an agent tab (just to look)         | take-over          | nothing                       |
 * | clicks / types in an agent tab, closes it, types an address there | take-over | take-over (as today) |
 *
 * The agent never sees user tabs: they are left out of `listTabs` and never become its logical active tab
 * (SdkHost `hiddenTab`). The product's own layers (in-page layer, overlay border and cursor, input shield) are drawn on the
 * agent's tabs only. Nothing changes for user-controlled Spaces or user windows.
 *
 * Tab groups (`WWT_TAB_GROUPS`, default on): the agent's tabs of each agent Space window are one Chrome tab group
 * (`chrome.tabGroups`, browser UI only — nothing is added to pages, `document.title` is never touched). Grey.
 * Title: name first, then a short state word, so Chrome's group chip (about 20
 * Latin letters wide) shows the name: "<name> · AI" while the agent is in control, "<name> · 나" / "<name> · You"
 * while the person has the window; ungrouped when the task is done.
 * `<name>` follows the menu bar's order: the person's label for the Space (`spaces.rename`) → the profile's role
 * name → the Space name (`nameOf`, wired in compose/daemon.ts).
 *
 * @module
 */

import type { Space, SpaceId, SpaceRegistry, Unsubscribe, UserInputEvent, UserTabActionKind } from "@wwt/protocol";
import { uiText } from "@wwt/protocol";

/** True unless `WWT_USER_TABS=0` (default on). */
export function userTabsFromEnv(env: Record<string, string | undefined> = process.env): boolean {
  return env.WWT_USER_TABS !== "0";
}

/** True unless `WWT_TAB_GROUPS=0` (default on). */
export function tabGroupsFromEnv(env: Record<string, string | undefined> = process.env): boolean {
  return env.WWT_TAB_GROUPS !== "0";
}

/** How long a closed user tab is still recognised (late extension `removed` report). */
const PRUNE_GRACE_MS = 5000;

/** Which tabs of agent Spaces the person opened. */
export class UserTabs {
  private readonly tabs = new Map<SpaceId, Set<string>>();
  private readonly listeners = new Set<(spaceId: SpaceId) => void>();

  constructor(private readonly registry: Pick<SpaceRegistry, "get">) {}

  /** True when `targetId` is a user tab of the Space. */
  isUserTab(spaceId: SpaceId, targetId: string): boolean {
    return this.tabs.get(spaceId)?.has(targetId) ?? false;
  }

  /** User tabs of a Space. */
  of(spaceId: SpaceId): readonly string[] {
    return [...(this.tabs.get(spaceId) ?? [])];
  }

  /** Marks a tab as the person's. */
  add(spaceId: SpaceId, targetId: string): void {
    let set = this.tabs.get(spaceId);
    if (!set) {
      set = new Set();
      this.tabs.set(spaceId, set);
    }
    if (set.has(targetId)) return;
    set.add(targetId);
    this.changed(spaceId);
  }

  /** A target was created with an opener (popup): a popup of a user tab is a user tab too. */
  noteOpened(targetId: string, openerId: string | undefined): void {
    if (!openerId) return;
    for (const [spaceId, set] of this.tabs) {
      if (set.has(openerId)) return this.add(spaceId, targetId);
    }
  }

  /**
   * Drops tabs that left the Space (closed / moved) and forgets closed Spaces, after `graceMs`: the extension's
   * `removed` report of a closed user tab can arrive after the target is gone, and must still be seen as theirs.
   */
  prune(spaceId: SpaceId, graceMs = PRUNE_GRACE_MS): void {
    if (graceMs > 0) {
      const t = setTimeout(() => this.prune(spaceId, 0), graceMs);
      (t as { unref?: () => void }).unref?.();
      return;
    }
    const set = this.tabs.get(spaceId);
    if (!set) return;
    const s = this.registry.get(spaceId);
    if (!s) {
      this.tabs.delete(spaceId);
      return;
    }
    let changed = false;
    for (const t of set) {
      if (!s.targetIds.includes(t)) {
        set.delete(t);
        changed = true;
      }
    }
    if (changed) this.changed(spaceId);
  }

  /** Subscribes to user-tab changes. */
  onChange(listener: (spaceId: SpaceId) => void): Unsubscribe {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Wraps the host's `isAgentTabAction` for the UI module's `attachUi` (true = "not a take-over"):
   * the person opening a tab, anything on a user tab, and switching to look at an agent tab do not take control
   * of an agent Space. Closing / navigating an agent tab still does.
   */
  wrapTabAction(
    base?: (spaceId: SpaceId, targetId: string, kind?: UserTabActionKind) => boolean,
    createdByAgent?: (targetId: string) => boolean,
    /**
     * The daemon is creating a tab in this Space right now. The extension reports a new tab before the daemon has the
     * answer that names it, so such a report is the daemon's own tab, not the person's (a Space restored
     * after Chrome was killed had its first tab taken for the person's, and the agent's label p1 pointed at it).
     */
    creatingTab?: (spaceId: SpaceId) => boolean,
  ): (spaceId: SpaceId, targetId: string, kind?: UserTabActionKind) => boolean {
    return (spaceId, targetId, kind) => {
      if (kind === "created" && this.registry.get(spaceId)?.ownership === "agent") {
        // The watcher only reports a creation the daemon did not expect. the host's time window ("an agent tab
        // action just happened in this Space") must not claim it: only a tab the daemon really created is the agent's.
        if (createdByAgent?.(targetId)) return true;
        if (creatingTab?.(spaceId)) return true;
        this.add(spaceId, targetId);
        return true;
      }
      if (base?.(spaceId, targetId, kind)) return true;
      if (this.registry.get(spaceId)?.ownership !== "agent") return false;
      if (this.isUserTab(spaceId, targetId)) return true;
      return kind === "activated";
    };
  }

  /** For `attachUi`'s `ignoreUserInput`: input on a user tab of an agent Space is not about the agent's work. */
  ignoreUserInput = (e: UserInputEvent): boolean => this.registry.get(e.spaceId)?.ownership === "agent" && this.isUserTab(e.spaceId, e.targetId);

  /** For SdkHost `hiddenTab`. */
  hiddenTab = (spaceId: SpaceId, targetId: string): boolean => this.isUserTab(spaceId, targetId);

  private changed(spaceId: SpaceId): void {
    for (const l of this.listeners) {
      try {
        l(spaceId);
      } catch {
        /* display only */
      }
    }
  }
}

/** Bridge calls the tab groups need (`CdpExtensionBridge`). */
export interface TabGroupBridge {
  available(): boolean;
  groupTabs(windowId: number, targetIds: readonly string[], title: string, color: TabGroupColorName, groupId?: number): Promise<number | null>;
  ungroupTabs(targetIds: readonly string[]): Promise<number>;
}

/** Chrome tab group colours used here. */
export type TabGroupColorName = "blue" | "grey";

/** Colour of every agent tab group (grey, whoever is in control). */
export const TAB_GROUP_COLOR: TabGroupColorName = "grey";

/**
 * Width budget of a whole group title, in "Latin letters" ({@link titleWidth}). Chrome cuts the chip title at
 * about 21 of them (e.g. "You're in control · ww…"); 18 leaves room for
 * wide letters (w, m) and other fonts.
 */
export const TITLE_WIDTH_MAX = 18;

/** Rough on-screen width: wide (CJK, Hangul, fullwidth) letters count 2, combining marks 0, the rest 1. */
export function titleWidth(text: string): number {
  let w = 0;
  for (const ch of text) {
    const c = ch.codePointAt(0)!;
    if (/\p{M}/u.test(ch)) continue;
    w += (c >= 0x1100 && c <= 0x115f) || (c >= 0x2e80 && c <= 0xa4cf) || (c >= 0xac00 && c <= 0xd7a3) || (c >= 0xf900 && c <= 0xfaff) || (c >= 0xfe30 && c <= 0xfe4f) || (c >= 0xff00 && c <= 0xff60) || (c >= 0xffe0 && c <= 0xffe6) ? 2 : 1;
  }
  return w;
}

/** `text` cut to `max` width units, ending with "…" when cut. */
function fitWidth(text: string, max: number): string {
  if (titleWidth(text) <= max) return text;
  let out = "";
  for (const ch of text) {
    if (titleWidth(out + ch) > max - 1) break;
    out += ch;
  }
  return out.trimEnd() + "…";
}

/**
 * Group title for a Space. `name` is the display name (see {@link TabGroupsOptions.nameOf}); without it the
 * Space name. Agent in control: "<name> · AI"; the person has the window: "<name> · 나" ("<name> · You"). The
 * name is cut so the whole title stays within {@link TITLE_WIDTH_MAX}; the state word is never cut.
 */
export function tabGroupTitle(space: Pick<Space, "ownership" | "name">, lang: string = "en", name?: string): string {
  const raw = (name ?? space.name ?? "").trim();
  // Words from i18n/<lang>.json (group.*), English when the language lacks them.
  const who = space.ownership === "agent" ? "group.agent" : "group.user";
  if (!raw) return uiText(lang, `${who}Bare`);
  const rest = titleWidth(uiText(lang, who, { name: "" }));
  return uiText(lang, who, { name: fitWidth(raw, Math.max(4, TITLE_WIDTH_MAX - rest)) });
}

/** Options of {@link attachTabGroups}. */
export interface TabGroupsOptions {
  registry: Pick<SpaceRegistry, "get" | "list" | "events">;
  bridge: TabGroupBridge;
  userTabs?: Pick<UserTabs, "of" | "onChange">;
  /** Spaces of this Chrome. */
  spaceFilter?: (space: Space) => boolean;
  lang?: string;
  /**
   * Display name of a Space for the title (menu bar order: label → profile role → Space name). Absent or
   * empty → the Space name. Call the returned `refresh` when a name changes (rename, role).
   */
  nameOf?: (space: Space) => string | undefined;
  /** Coalescing delay (default 150 ms). */
  debounceMs?: number;
  log?: (message: string) => void;
}

/** Handle of {@link attachTabGroups}. */
export interface TabGroupsHandle {
  dispose(): void;
  flush(): Promise<void>;
  /** Re-titles one Space's group (or every Space's) after a display name changed. */
  refresh(spaceId?: SpaceId): void;
}

/** Keeps each agent Space's tabs in one tab group. */
export function attachTabGroups(o: TabGroupsOptions): TabGroupsHandle {
  const groups = new Map<SpaceId, number>();
  /** What was last sent per Space (window, tabs, title, colour): an unchanged group sends no extension call. */
  const sent = new Map<SpaceId, string>();
  const timers = new Map<SpaceId, ReturnType<typeof setTimeout>>();
  const running = new Map<SpaceId, Promise<void>>();
  const lang = o.lang ?? "en";
  const keep = (s: Space | undefined): s is Space => !!s && (!o.spaceFilter || o.spaceFilter(s));

  const apply = async (spaceId: SpaceId): Promise<void> => {
    const s = o.registry.get(spaceId);
    if (!keep(s) || !o.bridge.available() || typeof s.windowId !== "number") return;
    const user = [...(o.userTabs?.of(spaceId) ?? [])];
    if (s.ownership === "user") {
      // Done: no group. A window the person opened (never grouped here) keeps their own groups.
      if (sent.get(spaceId) === "done" || (!groups.has(spaceId) && s.createdBy !== "agent")) return;
      await o.bridge.ungroupTabs(s.targetIds).catch(() => 0);
      groups.delete(spaceId);
      sent.set(spaceId, "done");
      return;
    }
    const agent = s.targetIds.filter((t) => !user.includes(t));
    let name: string | undefined;
    try {
      name = o.nameOf?.(s)?.trim() || undefined;
    } catch {
      // display only
    }
    const title = tabGroupTitle(s, lang, name);
    const key = JSON.stringify([s.windowId, agent, user, title, TAB_GROUP_COLOR]);
    // Windows: extension calls are slow there; nothing is sent while the group already looks like this.
    if (groups.has(spaceId) && sent.get(spaceId) === key) return;
    if (user.length) await o.bridge.ungroupTabs(user).catch(() => 0);
    if (!agent.length) {
      sent.delete(spaceId);
      return;
    }
    const id = await o.bridge.groupTabs(s.windowId, agent, title, TAB_GROUP_COLOR, groups.get(spaceId)).catch((e) => {
      o.log?.(`tab group ${spaceId}: ${(e as Error)?.message ?? String(e)}`);
      return null;
    });
    if (typeof id === "number") {
      groups.set(spaceId, id);
      sent.set(spaceId, key);
    } else sent.delete(spaceId);
  };

  const schedule = (spaceId: SpaceId) => {
    clearTimeout(timers.get(spaceId));
    const t = setTimeout(() => {
      timers.delete(spaceId);
      const prev = running.get(spaceId) ?? Promise.resolve();
      const next = prev.then(() => apply(spaceId)).catch(() => {});
      running.set(spaceId, next);
    }, o.debounceMs ?? 150);
    (t as { unref?: () => void }).unref?.();
    timers.set(spaceId, t);
  };

  const offs: Unsubscribe[] = [
    o.registry.events.on("created", (s) => schedule(s.id)),
    o.registry.events.on("tabsChanged", (e) => schedule(e.spaceId)),
    o.registry.events.on("control", (e) => schedule(e.spaceId)),
    // The title no longer carries the status text, so stateChanged needs no group update.
    o.registry.events.on("closed", ({ spaceId }) => {
      clearTimeout(timers.get(spaceId));
      timers.delete(spaceId);
      groups.delete(spaceId);
      sent.delete(spaceId);
    }),
  ];
  if (o.userTabs) offs.push(o.userTabs.onChange((id) => schedule(id)));
  for (const s of o.registry.list()) if (keep(s)) schedule(s.id);

  return {
    dispose: () => {
      for (const off of offs.splice(0)) off();
      for (const t of timers.values()) clearTimeout(t);
      timers.clear();
    },
    refresh: (spaceId) => {
      const ids = spaceId === undefined ? o.registry.list().filter(keep).map((s) => s.id) : [spaceId];
      for (const id of ids) if (keep(o.registry.get(id))) schedule(id);
    },
    flush: async () => {
      for (const [id, t] of [...timers]) {
        clearTimeout(t);
        timers.delete(id);
        await apply(id);
      }
      await Promise.all(running.values());
    },
  };
}

/**
 * SDK boundary for user tabs (the host's suggestion): a command on a user tab's session, or a
 * `Target.activateTarget` / `closeTarget` / `attachToTarget` naming one, fails like a tab of another Space
 * (`-32000 Target not in selected task space`, the host's wording), so the contract stays consistent with `listTabs`.
 */
export function createUserTabBoundary(userTabs: Pick<UserTabs, "isUserTab">, registry: Pick<SpaceRegistry, "get">) {
  const notInSpace = { kind: "error" as const, code: -32000, message: "Target not in selected task space" };
  return (ctx: { clientKind: string; spaceId?: SpaceId; targetId?: string; command: { method: string; params?: Record<string, unknown> } }) => {
    if (ctx.clientKind !== "sdk" || ctx.spaceId === undefined) return undefined;
    const s = registry.get(ctx.spaceId);
    if (!s || s.ownership !== "agent") return undefined;
    if (ctx.targetId && userTabs.isUserTab(s.id, ctx.targetId)) return notInSpace;
    const m = ctx.command.method;
    if (m === "Target.activateTarget" || m === "Target.closeTarget" || m === "Target.attachToTarget") {
      const t = ctx.command.params?.targetId;
      if (typeof t === "string" && userTabs.isUserTab(s.id, t)) return notInSpace;
    }
    return undefined;
  };
}
