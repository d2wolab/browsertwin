/**
 * SpaceStore — the daemon's Space and tab model (I5 {@link SpaceRegistry}).
 *
 * One Space = one Chrome window. A Space may own extra windows
 * only in the D-TAB 3rd-plan fallback and for popups that could not be moved
 * into the Space window (no extension). Several Chromes (one per profile) can
 * run; a window is identified by `(browserKey, windowId)` where `browserKey`
 * is the profile id.
 *
 * Only the store mutates Space records; readers get copies.
 *
 * @module
 */

import type {
  ControlSource,
  Space,
  SpaceCreatedBy,
  SpaceId,
  SpaceRegistry,
  SpaceTab,
  TabsChangedEvent,
  UserControlReason,
} from "@wwt/protocol";

import { SpaceEventHub } from "./events.js";

/** One tab the daemon knows about (page target inside a Space). */
export interface TabRecord {
  /** CDP target id. */
  targetId: string;
  /** Profile id of the Chrome it lives in. */
  browserKey: string;
  /** Chrome window id. */
  windowId: number;
  /** Current URL. */
  url: string;
  /** Current title. */
  title: string;
  /** Opener target. */
  openerId?: string;
  /** Owning Space. */
  spaceId: SpaceId;
  /** Epoch ms. */
  createdAt: number;
}

/** Mutable Space record kept by the store. */
export interface SpaceRecord extends Space {
  /** Profile id of the Chrome the window lives in. */
  browserKey: string;
  /** Additional windows attributed to this Space (popups without extension, D-TAB 3rd plan). */
  extraWindowIds: number[];
  /** Last ownership change source (diagnostics; also exposed through `control` events). */
  lastSource?: ControlSource;
  /**
   * While handed off by the agent (`task.handOff({ message })`): what the person should do, shown in
   * the control bar; and the page URL at that moment (to suggest handing back once a sign-in page was left).
   * Cleared when control returns to the agent.
   */
  handOff?: { message: string; url?: string; at: number };
}

/** Init of {@link SpaceStore.create}. */
export interface SpaceInit {
  name: string;
  createdBy: SpaceCreatedBy;
  profileId: string;
  browserKey: string;
  windowId: number;
  /**
   * Id to give the Space instead of the next free one (recovery keeps a restored Space's old id).
   * Must be a positive safe integer not in use; {@link SpaceStore.create} throws {@link SpaceIdError} otherwise.
   * Later automatic ids stay above it.
   */
  id?: SpaceId;
}

/** Thrown by {@link SpaceStore.create} for a requested id that is invalid or taken. Nothing is created. */
export class SpaceIdError extends Error {
  constructor(
    readonly id: unknown,
    readonly code: "invalid" | "in-use",
  ) {
    super(code === "invalid" ? `invalid Space id: ${String(id)}` : `Space id ${String(id)} is in use`);
    this.name = "SpaceIdError";
  }
}

/** `true` for a usable Space id (positive safe integer). */
export function isValidSpaceId(id: unknown): id is SpaceId {
  return typeof id === "number" && Number.isSafeInteger(id) && id > 0;
}

const windowKey = (browserKey: string, windowId: number) => `${browserKey}\u0000${windowId}`;

/** Copies a record into a plain I5 {@link Space}. */
export function publicSpace(s: SpaceRecord, urlOf?: (targetId: string) => string | undefined): Space {
  const out: Space = {
    id: s.id,
    name: s.name,
    createdBy: s.createdBy,
    ownership: s.ownership,
    profileId: s.profileId,
    windowId: s.windowId,
    targetIds: [...s.targetIds],
    stateText: s.stateText,
    resumePending: s.resumePending,
    createdAt: s.createdAt,
  };
  if (s.reason !== undefined) out.reason = s.reason;
  if (s.activeTargetId !== undefined) out.activeTargetId = s.activeTargetId;
  if (s.realActiveTargetId !== undefined) out.realActiveTargetId = s.realActiveTargetId;
  if (s.handOff) {
    const nowUrl = s.activeTargetId ? urlOf?.(s.activeTargetId) : undefined;
    out.handOff = { ...s.handOff, ...(nowUrl ? { nowUrl } : {}) };
  }
  return out;
}

/** Space and tab model. */
export class SpaceStore implements SpaceRegistry {
  /** I5 events. */
  readonly events = new SpaceEventHub();

  private readonly spaces = new Map<SpaceId, SpaceRecord>();
  private readonly urlOf = (targetId: string): string | undefined => this.tabs.get(targetId)?.url;
  private readonly windows = new Map<string, SpaceId>();
  private readonly tabs = new Map<string, TabRecord>();
  private nextId = 1;

  constructor(private readonly now: () => number = Date.now) {}

  // ------------------------------------------------------------ SpaceRegistry

  list(): Space[] {
    return [...this.spaces.values()].map((s) => publicSpace(s, this.urlOf));
  }

  get(spaceId: SpaceId): Space | undefined {
    const s = this.spaces.get(spaceId);
    return s && publicSpace(s, this.urlOf);
  }

  spaceOfTarget(targetId: string): Space | undefined {
    const tab = this.tabs.get(targetId);
    const s = tab && this.spaces.get(tab.spaceId);
    return s && publicSpace(s, this.urlOf);
  }

  // ------------------------------------------------------------ internal access

  /** Mutable record (daemon modules only). */
  record(spaceId: SpaceId | undefined): SpaceRecord | undefined {
    return spaceId === undefined ? undefined : this.spaces.get(spaceId);
  }

  /** All mutable records. */
  records(): SpaceRecord[] {
    return [...this.spaces.values()];
  }

  /** Space owning a window. */
  byWindow(browserKey: string, windowId: number): SpaceRecord | undefined {
    const id = this.windows.get(windowKey(browserKey, windowId));
    return id === undefined ? undefined : this.spaces.get(id);
  }

  /** Tab record. */
  tab(targetId: string): TabRecord | undefined {
    return this.tabs.get(targetId);
  }

  /** Tabs of a Space in window order. */
  tabsOf(space: SpaceRecord): TabRecord[] {
    return space.targetIds.map((t) => this.tabs.get(t)).filter((t): t is TabRecord => !!t);
  }

  /** Space owning a tab. */
  spaceRecordOfTarget(targetId: string): SpaceRecord | undefined {
    const tab = this.tabs.get(targetId);
    return tab && this.spaces.get(tab.spaceId);
  }

  // ------------------------------------------------------------ mutations

  /** `true` when `id` can be passed as {@link SpaceInit.id} right now. */
  canUseId(id: unknown): id is SpaceId {
    return isValidSpaceId(id) && !this.spaces.has(id);
  }

  /** Keeps automatic ids above `ids` (ids a restore will ask for later, e.g. from a previous daemon run). */
  reserveIds(ids: Iterable<number>): void {
    for (const id of ids) if (isValidSpaceId(id) && id >= this.nextId) this.nextId = id + 1;
  }

  /**
   * Creates a Space for a window and emits `created`.
   * @throws {SpaceIdError} when `init.id` is given and invalid or in use.
   */
  create(init: SpaceInit): SpaceRecord {
    let id: SpaceId;
    if (init.id === undefined) {
      while (this.spaces.has(this.nextId)) this.nextId++;
      id = this.nextId++;
    } else {
      if (!isValidSpaceId(init.id)) throw new SpaceIdError(init.id, "invalid");
      if (this.spaces.has(init.id)) throw new SpaceIdError(init.id, "in-use");
      id = init.id;
      if (id >= this.nextId) this.nextId = id + 1;
    }
    const space: SpaceRecord = {
      id,
      name: init.name,
      createdBy: init.createdBy,
      ownership: init.createdBy === "agent" ? "agent" : "user",
      profileId: init.profileId,
      browserKey: init.browserKey,
      windowId: init.windowId,
      extraWindowIds: [],
      targetIds: [],
      stateText: "",
      resumePending: false,
      createdAt: this.now(),
    };
    this.spaces.set(space.id, space);
    this.windows.set(windowKey(init.browserKey, init.windowId), space.id);
    this.events.emit("created", publicSpace(space, this.urlOf));
    return space;
  }

  /** Attributes another window to a Space. */
  addWindow(space: SpaceRecord, windowId: number): void {
    if (windowId === space.windowId || space.extraWindowIds.includes(windowId)) return;
    space.extraWindowIds.push(windowId);
    this.windows.set(windowKey(space.browserKey, windowId), space.id);
  }

  /** Removes a Space (and its tab records) and emits `closed`. Idempotent. */
  remove(spaceId: SpaceId): SpaceRecord | undefined {
    const space = this.spaces.get(spaceId);
    if (!space) return undefined;
    this.spaces.delete(spaceId);
    for (const w of [space.windowId, ...space.extraWindowIds]) this.windows.delete(windowKey(space.browserKey, w));
    for (const t of space.targetIds) this.tabs.delete(t);
    this.events.emit("closed", { spaceId, at: this.now() });
    return space;
  }

  /**
   * Adds a tab to a Space (no-op if already known). `index` defaults to the end.
   * @returns `true` when the tab was new.
   */
  addTab(space: SpaceRecord, tab: Omit<TabRecord, "spaceId" | "createdAt" | "browserKey">, index?: number): boolean {
    if (this.tabs.has(tab.targetId)) return false;
    this.tabs.set(tab.targetId, { ...tab, browserKey: space.browserKey, spaceId: space.id, createdAt: this.now() });
    if (tab.windowId !== space.windowId) this.addWindow(space, tab.windowId);
    if (index === undefined || index < 0 || index > space.targetIds.length) space.targetIds.push(tab.targetId);
    else space.targetIds.splice(index, 0, tab.targetId);
    if (!space.activeTargetId) space.activeTargetId = tab.targetId;
    if (!space.realActiveTargetId) space.realActiveTargetId = tab.targetId;
    return true;
  }

  /**
   * Removes a tab. Repairs the logical/real active tab (last remaining tab).
   * @returns The Space it belonged to.
   */
  removeTab(targetId: string): SpaceRecord | undefined {
    const tab = this.tabs.get(targetId);
    if (!tab) return undefined;
    this.tabs.delete(targetId);
    const space = this.spaces.get(tab.spaceId);
    if (!space) return undefined;
    space.targetIds = space.targetIds.filter((t) => t !== targetId);
    const fallback = space.targetIds[space.targetIds.length - 1];
    if (space.activeTargetId === targetId) space.activeTargetId = fallback;
    if (space.realActiveTargetId === targetId) space.realActiveTargetId = fallback;
    return space;
  }

  /** Updates URL/title. @returns previous values, or `undefined` for unknown tabs. */
  updateTab(targetId: string, info: { url?: string; title?: string }): { url: string; title: string } | undefined {
    const tab = this.tabs.get(targetId);
    if (!tab) return undefined;
    const before = { url: tab.url, title: tab.title };
    if (info.url !== undefined) tab.url = info.url;
    if (info.title !== undefined) tab.title = info.title;
    return before;
  }

  /** Reorders a Space's tabs (extension order). Unknown ids are ignored; missing ones keep relative order at the end. */
  setOrder(space: SpaceRecord, ordered: readonly string[]): void {
    const known = ordered.filter((t) => space.targetIds.includes(t));
    const rest = space.targetIds.filter((t) => !known.includes(t));
    space.targetIds = [...known, ...rest];
  }

  /** Sets the ownership fields (used by the ownership controller only). */
  setOwnership(space: SpaceRecord, ownership: Space["ownership"], reason?: UserControlReason): void {
    space.ownership = ownership;
    if (ownership === "agent") delete space.handOff; // the agent's message for the person ends with the hand-back
    if (ownership === "agentDelegatedToUser") space.reason = reason ?? "manual_takeover";
    else delete space.reason;
  }

  /** Sets the progress text and emits `stateChanged`. */
  setStateText(space: SpaceRecord, text: string): void {
    space.stateText = text;
    this.events.emit("stateChanged", { spaceId: space.id, stateText: text, resumePending: space.resumePending });
  }

  /** Sets `resumePending` and emits `stateChanged` when it changes. */
  setResumePending(space: SpaceRecord, value: boolean): void {
    if (space.resumePending === value) return;
    space.resumePending = value;
    this.events.emit("stateChanged", { spaceId: space.id, stateText: space.stateText, resumePending: value });
  }

  /** I5 tab list of a Space. */
  spaceTabs(space: SpaceRecord): SpaceTab[] {
    return this.tabsOf(space).map((t, index) => {
      const out: SpaceTab = { targetId: t.targetId, index, url: t.url, title: t.title };
      if (t.openerId) out.openerId = t.openerId;
      return out;
    });
  }

  /** Emits `tabsChanged` for a Space. */
  emitTabs(space: SpaceRecord): void {
    if (!this.spaces.has(space.id)) return;
    const payload: TabsChangedEvent = { spaceId: space.id, tabs: this.spaceTabs(space) };
    if (space.activeTargetId) payload.activeTargetId = space.activeTargetId;
    if (space.realActiveTargetId) payload.realActiveTargetId = space.realActiveTargetId;
    this.events.emit("tabsChanged", payload);
  }
}
