/**
 * What the floating bar windows need, in one long poll: `bar.poll {seq, waitMs}` answers as
 * soon as anything the bars show changed (a Space, its Chrome window's place, the extension link), or after `waitMs`.
 *
 * Why a long poll and not notifications: the menu bar app talks to the daemon request → answer from one thread, which
 * also works over a Windows named pipe (cannot be read and written at once from two threads). Commands go on their own
 * short connections.
 *
 * While some bar polled in the last {@link ACTIVE_MS}, the Chrome window of every agent Space is read every
 * {@link WINDOW_EVERY_MS} (`Browser.getWindowForTarget`) so a moved, resized or minimized window shows up. The bar windows
 * also follow the window natively (faster); this is the source of truth for which window and where.
 *
 * @module
 */

import type { HostBrowser } from "./deps.js";
import type { ChannelHub, ChannelMessage } from "../channel/hub.js";
import { activityLine, type ActivityLine, type ActivitySource, type BarConfirm, type BarPopups, type BarWaiting, type Space, type SpaceId, type SpaceRegistry } from "@wwt/protocol";
import type { BarAsks } from "./bar-asks.js";

/** Chrome window place (CDP screen coordinates, DIP). */
export interface BarWindow {
  windowId: number;
  left: number;
  top: number;
  width: number;
  height: number;
  state: "normal" | "minimized" | "maximized" | "fullscreen";
}

/** One Space as the bars see it. */
export interface BarSpace {
  id: SpaceId;
  name: string;
  label?: string;
  createdBy: Space["createdBy"];
  ownership: Space["ownership"];
  stateText: string;
  profileId: string;
  handOff?: { message: string; url?: string; nowUrl?: string };
  window?: BarWindow;
  /** Chrome's browser process (the window's owner; used to find the native window). */
  pid?: number;
  extension: "connected" | "missing";
  /** The app that runs the agent's scripts ("Claude Code"), when known: the sender name of its messages. */
  caller?: string;
  /**
   * Every Chrome window that holds a tab of this space: one bar per window. `window` above is
   * the one with the agent's tab (kept for older apps). A window with only the person's own tabs is never listed: its
   * tabs are not the space's.
   */
  windows?: BarSpaceWindow[];
  /** Latest activity lines, oldest first (at most {@link ACTIVITY_KEEP}). */
  activity: ActivityLine[];
  /** Engine options (off by default; absent when off): ghost approval question, popups line, another window waiting. */
  confirm?: BarConfirm;
  popups?: BarPopups;
  waiting?: BarWaiting;
}

/** One window of a space and the space's tabs in it. */
export interface BarSpaceWindow extends BarWindow {
  /** The space's tabs in this window, in tab order: `agent` = the tab the agent works in (its logical active tab). */
  tabs: { targetId: string; agent: boolean }[];
}

/** Where a floating bar sits in its Chrome window (host API `bar.place`): logical px from the window's outer top left. */
export interface BarSpot {
  x: number;
  y: number;
  width: number;
  height: number;
  windowWidth: number;
  windowHeight: number;
}

/** Activity lines kept per Space. */
export const ACTIVITY_KEEP = 12;

/** `bar.poll` result. */
export interface BarPollResult {
  seq: number;
  spaces: BarSpace[];
  /** The conversation with the person: messages to them and what they wrote in a bar (`from: "user"`), newest
   * {@link MESSAGES_KEEP}, oldest first. A message the agent has read has `readAt`. */
  messages: ChannelMessage[];
  /** Whether an agent waits for the person's bar messages now (`btwin listen`), and since when (ms). A bar can
   * say "the agent is not listening" when false; the message still reaches it with its next command. */
  agent: { listening: boolean; since?: number };
  /**
   * `false` when the engine runs without the product's own display (`WWT_DISPLAY=0`): the
   * BrowserTwin app then draws no floating bar and no tray signal; an app that embeds the engine draws its own from
   * this same answer. Absent = the product's display is on.
   */
  display?: false;
}

/** Messages to the person given with each poll. */
export const MESSAGES_KEEP = 30;

/** A bar counts as present this long after its last poll (ms). */
export const ACTIVE_MS = 5000;
/** Window places are read this often while a bar is present (ms). */
export const WINDOW_EVERY_MS = 250;
/** Longest `waitMs` (ms). */
export const MAX_WAIT_MS = 10_000;

export interface BarFeedOptions {
  channel?: ChannelHub;
  registry: SpaceRegistry;
  browser(profileId: string): HostBrowser | undefined;
  labelOf?(spaceId: SpaceId): string | undefined;
  /** The app that runs the agent's scripts in a space ("Claude Code"), shown as the sender of its messages. */
  callerOf?(spaceId: SpaceId): string | undefined;
  /** The person's own tab in an agent Space ("share my tabs"): not the space's, so its window gets no bar. */
  isUserTab?(spaceId: SpaceId, targetId: string): boolean;
  /** Ghost approval, popups line, waiting window (each an engine option, off by default). */
  asks?: BarAsks;
  /** 305: `false` = the product's own display is off; every answer then says `display: false`. Default on. */
  display?: boolean;
  now?: () => number;
  log?(message: string): void;
}

/** See the module comment. */
export class BarFeed {
  private seq = 1;
  private waiters = new Set<() => void>();
  private readonly windows = new Map<SpaceId, BarWindow>();
  private readonly spaceWindows = new Map<SpaceId, BarSpaceWindow[]>();
  private readonly activity = new Map<SpaceId, ActivityLine[]>();
  private readonly spots = new Map<SpaceId, BarSpot>();
  private readonly spotListeners = new Set<(spaceId: SpaceId) => void>();
  private lastPoll = 0;
  /** Polls waiting for a change now ({@link poll}); while one waits, the app is there ({@link present}). */
  private pendingPolls = 0;
  private wasPresent = false;
  private readonly presenceListeners = new Set<(present: boolean) => void>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private reading = false;
  private disposed = false;
  private readonly now: () => number;

  constructor(private readonly o: BarFeedOptions) {
    this.now = o.now ?? Date.now;
    this.offChannel = o.channel?.onPost((m) => {
      if (m.to === "user" || m.from === "user") this.bump();
    });
    // The agent read what the person wrote (listen, receive, or a run's output): the message now has readAt.
    this.offRead = o.channel?.onRead?.((m) => {
      if (m.from === "user") this.bump();
    });
    this.offListen = o.channel?.onListening?.(() => this.bump());
    this.offAsks = o.asks?.onChange(() => this.bump());
  }
  private readonly offAsks: (() => void) | undefined;
  private readonly offChannel: (() => void) | undefined;
  private readonly offRead: (() => void) | undefined;
  private readonly offListen: (() => void) | undefined;

  /** Something the bars show changed. */
  bump(): void {
    this.seq++;
    const w = [...this.waiters];
    this.waiters.clear();
    for (const f of w) f();
  }

  /** An action-log entry: one more activity line for its Space. */
  action(entry: ActivitySource): void {
    if (typeof entry.space !== "number") return;
    const lines = this.activity.get(entry.space) ?? [];
    lines.push(activityLine(entry));
    if (lines.length > ACTIVITY_KEEP) lines.splice(0, lines.length - ACTIVITY_KEEP);
    this.activity.set(entry.space, lines);
    this.bump();
  }

  /** Forget a closed Space's window. */
  closed(spaceId: SpaceId): void {
    this.windows.delete(spaceId);
    this.spaceWindows.delete(spaceId);
    this.activity.delete(spaceId);
    this.spots.delete(spaceId);
    this.bump();
  }

  /** `bar.place`: where the space's bar sits in its window (the newest of its bars). */
  place(spaceId: SpaceId, spot: BarSpot): void {
    const old = this.spots.get(spaceId);
    if (old && old.x === spot.x && old.y === spot.y && old.width === spot.width && old.height === spot.height && old.windowWidth === spot.windowWidth && old.windowHeight === spot.windowHeight) return;
    this.spots.set(spaceId, spot);
    for (const l of this.spotListeners) {
      try {
        l(spaceId);
      } catch {
        // a listener's trouble is its own
      }
    }
  }

  /** Where the space's bar sits, while a bar app is up. */
  spotOf(spaceId: SpaceId): BarSpot | undefined {
    return this.present() ? this.spots.get(spaceId) : undefined;
  }

  /** Called when a space's bar moved ({@link place}). */
  onSpot(listener: (spaceId: SpaceId) => void): () => void {
    this.spotListeners.add(listener);
    return () => this.spotListeners.delete(listener);
  }

  /** The bars' current view. */
  snapshot(): BarPollResult {
    const spaces = this.o.registry.list().map((s) => this.barSpace(s));
    const messages = this.o.channel?.list((m) => m.to === "user" || m.from === "user").slice(-MESSAGES_KEEP) ?? [];
    return { seq: this.seq, spaces, messages, agent: this.o.channel?.listening?.() ?? { listening: false }, ...(this.o.display === false ? { display: false as const } : {}) };
  }

  /**
   * A floating bar app is polling (a poll is waiting now) or polled within {@link ACTIVE_MS}: its bars are up, so the
   * page's own bar stays hidden. A waiting poll counts: the app's long poll waits up to 8 s (MAX_WAIT_MS 10 s), longer
   * than ACTIVE_MS, and counting only its start and end made the page's bar come back for about 3 s of every poll
   * (seen with a bar app: bar=true every 8-9 s while the app was up). An app that
   * dies leaves no poll waiting for longer than MAX_WAIT_MS, so it still stops counting soon.
   */
  present(): boolean {
    return this.pendingPolls > 0 || (this.lastPoll > 0 && this.now() - this.lastPoll <= ACTIVE_MS);
  }

  /** Called when {@link present} changes (an app started polling / stopped for longer than {@link ACTIVE_MS}). */
  onPresence(listener: (present: boolean) => void): () => void {
    this.presenceListeners.add(listener);
    return () => this.presenceListeners.delete(listener);
  }

  private presence(now: boolean): void {
    if (now === this.wasPresent) return;
    this.wasPresent = now;
    for (const l of this.presenceListeners) {
      try {
        l(now);
      } catch {
        // a listener's trouble is its own
      }
    }
  }

  /** `bar.poll`: answers at once when `seq` is behind, else when something changes or after `waitMs`. */
  async poll(seq: number | undefined, waitMs: number): Promise<BarPollResult> {
    this.lastPoll = this.now();
    this.presence(true);
    this.startWatching();
    if (seq === undefined || seq !== this.seq || waitMs <= 0) {
      if (seq === undefined) await this.readWindows();
      return this.snapshot();
    }
    this.pendingPolls++;
    try {
      await new Promise<void>((resolve) => {
        const t = setTimeout(done, Math.min(waitMs, MAX_WAIT_MS));
        const self = this;
        function done(): void {
          clearTimeout(t);
          self.waiters.delete(done);
          resolve();
        }
        this.waiters.add(done);
      });
    } finally {
      this.pendingPolls--;
    }
    this.lastPoll = this.now();
    return this.snapshot();
  }

  /** Reads every agent Space's window once; bumps when one changed. Exposed for tests. */
  async readWindows(): Promise<void> {
    if (this.reading) return;
    this.reading = true;
    let changed = false;
    try {
      for (const s of this.o.registry.list()) {
        if (s.createdBy !== "agent" || s.ownership === "user") continue;
        const b = this.o.browser(s.profileId);
        // the agent's tabs only: a tab the person opened is theirs ("share my tabs"), and a window holding nothing but
        // such tabs is the person's window, with no bar (a person's tab dragged out into its own window got
        // a bar; the window the agent's tabs had all left kept one)
        const agentTabs = s.targetIds.filter((t) => !this.o.isUserTab?.(s.id, t));
        if (!b) continue;
        const agentTab = s.activeTargetId && agentTabs.includes(s.activeTargetId) ? s.activeTargetId : agentTabs[0];
        // every tab's window: a space may span windows (a tab dragged out into its own window)
        const byWindow = new Map<number, BarSpaceWindow>();
        for (const targetId of agentTabs) {
          try {
            const r = (await b.mux.browserCall("Browser.getWindowForTarget", { targetId })) as { windowId?: number; bounds?: { left?: number; top?: number; width?: number; height?: number; windowState?: string } };
            if (typeof r?.windowId !== "number" || !r.bounds) continue;
            let w = byWindow.get(r.windowId);
            if (!w) {
              const st = r.bounds.windowState;
              w = {
                windowId: r.windowId,
                left: r.bounds.left ?? 0,
                top: r.bounds.top ?? 0,
                width: r.bounds.width ?? 0,
                height: r.bounds.height ?? 0,
                state: st === "minimized" || st === "maximized" || st === "fullscreen" ? st : "normal",
                tabs: [],
              };
              byWindow.set(r.windowId, w);
            }
            w.tabs.push({ targetId, agent: targetId === agentTab });
          } catch (e) {
            this.o.log?.(`bar: window of space ${s.id} tab ${targetId}: ${(e as Error).message}`);
          }
        }
        const list = [...byWindow.values()];
        const main = list.find((w) => w.tabs.some((t) => t.agent)) ?? list[0];
        const { tabs: _tabs, ...mainWindow } = main ?? ({} as BarSpaceWindow);
        const old = this.windows.get(s.id);
        const oldList = this.spaceWindows.get(s.id);
        if (JSON.stringify(oldList) !== JSON.stringify(list)) {
          this.spaceWindows.set(s.id, list);
          if (main) this.windows.set(s.id, mainWindow as BarWindow);
          else this.windows.delete(s.id);
          changed = true;
        } else if (main && JSON.stringify(old) !== JSON.stringify(mainWindow)) {
          this.windows.set(s.id, mainWindow as BarWindow);
          changed = true;
        }
      }
    } finally {
      this.reading = false;
    }
    if (changed) this.bump();
  }

  dispose(): void {
    this.disposed = true;
    this.offChannel?.();
    this.offRead?.();
    this.offListen?.();
    this.offAsks?.();
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    for (const f of [...this.waiters]) f();
  }

  private startWatching(): void {
    if (this.timer || this.disposed) return;
    this.timer = setInterval(() => {
      if (!this.present()) {
        clearInterval(this.timer);
        this.timer = undefined;
        this.presence(false);
        return;
      }
      void this.readWindows();
    }, WINDOW_EVERY_MS);
    (this.timer as { unref?: () => void }).unref?.();
  }

  private barSpace(s: Space): BarSpace {
    const b = this.o.browser(s.profileId);
    const out: BarSpace = {
      id: s.id,
      name: s.name,
      createdBy: s.createdBy,
      ownership: s.ownership,
      stateText: s.stateText,
      profileId: s.profileId,
      extension: b?.bridge?.available() ? "connected" : "missing",
      activity: [...(this.activity.get(s.id) ?? [])],
    };
    const label = this.o.labelOf?.(s.id);
    if (label) out.label = label;
    const caller = this.o.callerOf?.(s.id);
    if (caller) out.caller = caller;
    if (s.handOff && s.ownership === "agentDelegatedToUser") {
      out.handOff = { message: s.handOff.message, ...(s.handOff.url ? { url: s.handOff.url } : {}), ...(s.handOff.nowUrl ? { nowUrl: s.handOff.nowUrl } : {}) };
    }
    const w = this.windows.get(s.id);
    if (w) out.window = { ...w };
    const ws = this.spaceWindows.get(s.id);
    if (ws) out.windows = ws.map((x) => ({ ...x, tabs: x.tabs.map((t) => ({ ...t })) }));
    if (typeof b?.pid === "number" && b.pid > 0) out.pid = b.pid;
    const asks = this.o.asks;
    if (asks) {
      const c = asks.confirmOf(s.id);
      if (c) out.confirm = { ...c, target: { ...c.target }, ...(c.values ? { values: c.values.map((v) => ({ ...v })) } : {}) };
      const p = asks.popupsOf(s.id);
      if (p) out.popups = { ...p, names: [...p.names] };
      const wt = asks.waitingOf(s, out.windows);
      if (wt) out.waiting = wt;
    }
    return out;
  }
}
