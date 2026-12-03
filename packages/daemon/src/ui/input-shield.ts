/**
 * Input shield: while the agent is in control, the person's mouse, wheel and keys do
 * not reach the agent's tabs, so a stray touch neither disturbs the agent's work nor takes control by accident.
 *
 * Chrome's `Input.setIgnoreInputEvents` drops input to a tab in the browser process — the page cannot see that it is
 * on (no overlay element, nothing in the DOM). It drops CDP input too (measured: click, key and wheel all 0), so:
 * - a tab is shielded while its Space is `agent`-owned, it is not a person's own tab (`WWT_USER_TABS`) and the
 *   person's OS cursor is not over the in-page control bar;
 * - the agent's own input passes one event at a time: the mux writes "accept input", the event, "ignore input" back to
 *   back in the same turn ({@link InputShield.gate}), so the tab is never left open between the agent's events (a
 *   first version kept it open 150 ms after each input; a person clicking while the agent moved got through and took
 *   over);
 * - the control bar (rich style) stays usable: an OS cursor helper (`cursor-source.ts`, no permission needed) reports
 *   the cursor; the layer reports where the bar and the viewport are (`LayerGeo`); over the bar (±{@link BAR_SLACK}
 *   px) the tab is open, so Take over / ■ / the bar's hover arming work as before;
 * - the toolbar button and the Cmd/Ctrl+Shift+Y command are browser UI and are not affected;
 * - a press of the left button over a shielded tab's page (Chrome in front) shows the layer's short notice
 *   ("to use the page yourself, press Take over").
 * Not used with co-work (`WWT_COWORK=1`): there the person and the agent share the page by design.
 *
 * Closing the daemon's session resets the flag in Chrome (checked), so a crashed daemon does not leave a dead tab.
 *
 * @module
 */

import type { SpaceRegistry, Unsubscribe } from "@wwt/protocol";

import type { CursorSample, CursorSource } from "./cursor-source.js";
import type { LayerGeo, LayerGeoEvent } from "./extension-bridge.js";

/** Slack around the control bar (screen px). */
export const BAR_SLACK = 12;
/** The layer's guard during a wheel window: longest, tail after it, and how long the mux waits for it (ms). */
const GUARD_MAX_MS = 2000;
const GUARD_TAIL_MS = 60;
const GUARD_WAIT_MS = 300;
/** The guard comes off this long after the last wheel event of a run closed (ms). */
const GUARD_IDLE_MS = 100;
/** Margin around an agent-input window for the page's clock and delivery (ms). */
const OPEN_SLACK_MS = 40;
/** How long the notice stays (ms) and the shortest gap between two (ms). */
export const NOTICE_MS = 2500;
const NOTICE_GAP_MS = 3000;

/** `WWT_INPUT_SHIELD=0` turns the shield off (default on; never with co-work). */
export function inputShieldEnabled(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  return env.WWT_INPUT_SHIELD !== "0";
}

/** What the mux asks around agent input (see `CdpMux` `setInputGate`). */
export interface InputGate {
  /** The shield's session holding tab `targetId` closed now, or undefined (the input goes alone). */
  closedBy(targetId: string): string | undefined;
  /** Whether the tab is closed again right after the agent's event (the flag's state after it). */
  closeAfter(targetId: string): boolean;
  /** Wheel windows: the page layer swallows the person's presses and keys (`on`), until shortly after (`!on`). */
  guard(targetId: string, on: boolean): Promise<void>;
  /** While a wheel's guard is still up: the agent's next input waits for it. */
  ready(targetId: string): Promise<void> | undefined;
}

interface Session {
  /** CDP session id (the mux writes the flag through it around agent input). */
  sessionId?: string;
  send(method: string, params?: Record<string, unknown>): Promise<unknown>;
  /** `CdpMux.internalSession` ends with `detach` (Chrome then drops the session's ignore flag). */
  detach?(): Promise<void> | void;
}

/** Options. */
export interface InputShieldOptions {
  registry: SpaceRegistry;
  /** Daemon session on a tab (`CdpMux.internalSession`). */
  session(targetId: string): Promise<Session>;
  /** A person's own tab in an agent window (never shielded). */
  isUserTab?(spaceId: number, targetId: string): boolean;
  /** Layer state (notice). */
  layer?(targetId: string, state: { shieldNotice?: number; guard?: number; guardSeq?: number }): Promise<unknown>;
  /** Layer geometry reports. */
  onLayerGeo?(listener: (e: LayerGeoEvent) => void): Unsubscribe;
  /** OS cursor (rich style on macOS / Windows); absent: the bar is reachable only through toolbar and shortcut. */
  cursor?: CursorSource;
  /** Chrome's browser process id (frontmost check). */
  chromePid?: number;
  now?: () => number;
  log?(m: string): void;
}

interface Tab {
  targetId: string;
  /** What Chrome has (after the last finished send). */
  ignoring: boolean;
  /** Serialized sends. */
  chain: Promise<void>;
  /** The shield's session id once it is open (the mux writes the flag through it). */
  sid?: string;
  /** Recent moments the tab was open for the agent's own input (epoch ms; `to` 0 while open). */
  opened: Array<{ from: number; to: number }>;
  timer?: ReturnType<typeof setTimeout>;
  overBar: boolean;
  geo?: LayerGeo;
  session?: Promise<Session | undefined>;
  lastNotice: number;
}

/** See the module comment. */
export class InputShield {
  private readonly tabs = new Map<string, Tab>();
  private guardSeq = 0;
  private readonly guards = new Map<
    string,
    { state: "off" | "on" | "offPending"; chain: Promise<void>; timer?: ReturnType<typeof setTimeout>; waiters: Array<() => void>; until?: number }
  >();
  private readonly offs: Unsubscribe[] = [];
  private readonly now: () => number;
  private cursorOn = false;
  private lastDown = false;
  private disposed = false;
  /** Counters (tests, diagnostics). */
  readonly stats = { shieldOn: 0, shieldOff: 0, notices: 0, samples: 0 };

  /** Mux hook. */
  readonly gate: InputGate = {
    closedBy: (targetId) => this.closedBy(targetId),
    closeAfter: (targetId) => this.closeAfter(targetId),
    guard: (targetId, on) => this.guard(targetId, on),
    ready: (targetId) => this.ready(targetId),
  };

  constructor(private readonly o: InputShieldOptions) {
    this.now = o.now ?? Date.now;
    const ev = o.registry.events;
    this.offs.push(
      ev.on("created", () => this.sync()),
      ev.on("closed", () => this.sync()),
      ev.on("tabsChanged", () => this.sync()),
      ev.on("control", () => this.sync()),
    );
    if (o.onLayerGeo) {
      this.offs.push(
        o.onLayerGeo((e) => {
          const t = this.tabs.get(e.targetId);
          if (!t) return;
          if (e.geo) t.geo = e.geo;
          else delete t.geo;
        }),
      );
    }
    this.sync();
  }

  /** Whether `targetId` should drop the person's input right now. */
  wants(targetId: string): boolean {
    const t = this.tabs.get(targetId);
    if (!t) return false;
    const s = this.o.registry.spaceOfTarget(targetId);
    if (!s || s.ownership !== "agent") return false;
    if (this.o.isUserTab?.(s.id, targetId)) return false;
    return !t.overBar;
  }

  /**
   * Whether a page input at `at` (epoch ms) fell while the tab was open for the agent's own input (a wheel event keeps
   * it open a few ms): such input is not the person's choice to take over (they were shielded) and is not used for
   * the take-over decision.
   */
  openedAt(targetId: string, at: number): boolean {
    const t = this.tabs.get(targetId);
    if (!t) return false;
    for (const o of t.opened) if (at >= o.from - OPEN_SLACK_MS && at <= (o.to || this.now()) + OPEN_SLACK_MS) return true;
    return false;
  }

  /** Current Chrome state of a tab (tests). */
  ignoring(targetId: string): boolean {
    return this.tabs.get(targetId)?.ignoring ?? false;
  }

  /** Re-reads which tabs to shield (a tab became or stopped being a person's own tab). */
  refresh(): void {
    this.sync();
  }

  dispose(): void {
    this.disposed = true;
    for (const off of this.offs.splice(0)) off();
    this.o.cursor?.stop();
    for (const t of this.tabs.values()) this.forget(t);
    this.tabs.clear();
  }

  // ------------------------------------------------------------------ tabs

  private sync(): void {
    if (this.disposed) return;
    const want = new Set<string>();
    for (const s of this.o.registry.list()) if (s.ownership === "agent") for (const t of s.targetIds) want.add(t);
    // Tabs of Spaces that are no longer the agent's are opened (and forgotten once open).
    for (const [id, t] of this.tabs) if (!want.has(id)) this.apply(t);
    for (const id of want) {
      let t = this.tabs.get(id);
      if (!t) {
        t = { targetId: id, ignoring: false, chain: Promise.resolve(), opened: [], overBar: false, lastNotice: 0 };
        this.tabs.set(id, t);
      }
      this.apply(t);
    }
    this.cursorNeeded(want.size > 0);
  }

  private forget(t: Tab): void {
    clearTimeout(t.timer);
    const s = t.session;
    t.session = undefined;
    t.sid = undefined;
    void s?.then((x) => x?.detach?.()).catch(() => undefined);
  }

  private sessionOf(t: Tab): Promise<Session | undefined> {
    t.session ??= this.o.session(t.targetId).then((x) => {
      t.sid = x.sessionId;
      return x;
    }, (e: Error) => {
      this.o.log?.(`input shield: no session on ${t.targetId}: ${e.message}`);
      t.session = undefined;
      return undefined;
    });
    return t.session;
  }

  /** Brings Chrome's flag to what {@link wants} says; resolves when sent (serialized per tab). */
  private apply(t: Tab): Promise<void> {
    t.chain = t.chain.then(async () => {
      const want = !this.disposed && this.wants(t.targetId);
      if (want === t.ignoring) return;
      const s = await this.sessionOf(t);
      if (!s) return;
      try {
        await s.send("Input.setIgnoreInputEvents", { ignore: want });
        t.ignoring = want;
        if (want) this.stats.shieldOn++;
        else this.stats.shieldOff++;
      } catch (e) {
        this.o.log?.(`input shield: ${t.targetId} ${want ? "on" : "off"} failed: ${(e as Error).message}`);
        t.ignoring = false; // a closed tab or session: nothing is held
      }
      const s2 = this.o.registry.spaceOfTarget(t.targetId);
      if (!want && (!s2 || s2.ownership !== "agent")) {
        this.tabs.delete(t.targetId);
        this.forget(t);
      }
    });
    return t.chain;
  }

  // ------------------------------------------------------------------ agent input

  /** The shield's session when the tab is (or is about to be) closed; agent input is then wrapped in it. */
  private closedBy(targetId: string): string | undefined {
    const t = this.tabs.get(targetId);
    if (!t?.sid || this.disposed) return undefined;
    if (!t.ignoring && !this.wants(targetId)) return undefined;
    t.opened.push({ from: this.now(), to: 0 });
    if (t.opened.length > 32) t.opened.shift();
    return t.sid;
  }

  /**
   * The layer's guard for a run of wheel events: on before the first (for up to 2 s, at most 300 ms waited), off
   * {@link GUARD_IDLE_MS} after the last one closed (then for {@link GUARD_TAIL_MS} more, so a person's event that passed
   * Chrome just before the tab closed is still swallowed). While it is up, {@link ready} holds the agent's other input
   * (the layer cannot tell the agent's presses from a person's).
   */
  private guard(targetId: string, on: boolean): Promise<void> {
    const layer = this.o.layer;
    if (!layer) return Promise.resolve();
    let g = this.guards.get(targetId);
    if (!g) {
      g = { state: "off", chain: Promise.resolve(), waiters: [] };
      this.guards.set(targetId, g);
    }
    const st = g;
    // Numbered: a late "on" must not undo the "off" sent after it (the layer keeps only the newest).
    const sendGuard = (until: number) => layer(targetId, { guard: until, guardSeq: ++this.guardSeq }).then(() => undefined, () => undefined);
    const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms).unref?.());
    if (on) {
      clearTimeout(st.timer);
      if (st.state === "on" || st.state === "offPending") {
        st.state = "on";
        return st.chain;
      }
      st.state = "on";
      st.chain = st.chain.then(() => {
        st.until = this.now() + GUARD_MAX_MS;
        return Promise.race([sendGuard(st.until), wait(GUARD_WAIT_MS)]);
      });
      return st.chain;
    }
    if (st.state !== "on") return Promise.resolve();
    st.state = "offPending";
    clearTimeout(st.timer);
    st.timer = setTimeout(() => {
      if (st.state !== "offPending") return;
      st.chain = st.chain
        .then(() => sendGuard(this.now() + GUARD_TAIL_MS))
        .then(() => wait(GUARD_TAIL_MS))
        .then(() => {
          if (st.state !== "offPending") return;
          st.state = "off";
          for (const w of st.waiters.splice(0)) w();
        });
    }, GUARD_IDLE_MS);
    st.timer.unref?.();
    return Promise.resolve();
  }

  /**
   * The agent's next non-wheel input to `targetId` waits for this while a wheel run's guard is up, else undefined.
   * Never past the layer's own guard (`GUARD_MAX_MS` after it went up): by then the layer swallows nothing, so holding
   * the input longer protects nothing. Chrome once left two wheel ticks unanswered for ~7 s (two same-site
   * task-space windows, slow frames); the guard waits for their answers, so the next press waited 7.4 s and the SDK's
   * download wait ran out.
   */
  private ready(targetId: string): Promise<void> | undefined {
    const g = this.guards.get(targetId);
    if (!g || g.state === "off") return undefined;
    const left = (g.until ?? Number.POSITIVE_INFINITY) - this.now();
    if (left <= 0) return undefined;
    return new Promise<void>((r) => {
      const timer = Number.isFinite(left) ? setTimeout(r, left) : undefined;
      timer?.unref?.();
      g.waiters.push(() => {
        clearTimeout(timer);
        r();
      });
    });
  }

  /** The flag after the agent's event: what {@link wants} says now (also recorded as Chrome's state). */
  private closeAfter(targetId: string): boolean {
    const t = this.tabs.get(targetId);
    const want = !this.disposed && this.wants(targetId);
    if (t) {
      t.ignoring = want;
      const w = t.opened.findLast((o) => o.to === 0);
      if (w) w.to = this.now();
    }
    return want;
  }

  // ------------------------------------------------------------------ cursor

  private cursorNeeded(on: boolean): void {
    const c = this.o.cursor;
    if (!c || on === this.cursorOn) return;
    this.cursorOn = on;
    if (on) c.start((s) => this.onCursor(s));
    // kept running once started: starting a helper costs more than an idle poll (stopped on dispose)
  }

  /** One OS cursor sample (public for tests). */
  onCursor(s: CursorSample): void {
    this.stats.samples++;
    const front = !this.o.chromePid || s.frontPid === 0 || s.frontPid === this.o.chromePid;
    const pressed = s.down && !this.lastDown;
    this.lastDown = s.down;
    for (const t of this.tabs.values()) {
      const g = t.geo;
      let over = false;
      let inPage = false;
      if (g && front) {
        // Viewport origin on the screen: Chrome's frame is on top (tab strip, toolbar), the side borders are equal.
        const vx = g.sx + Math.max(0, (g.ow - g.iw) / 2);
        const vy = g.sy + Math.max(0, g.oh - g.ih - Math.max(0, (g.ow - g.iw) / 2));
        inPage = s.x >= vx && s.x < vx + g.iw && s.y >= vy && s.y < vy + g.ih;
        if (g.bar) over = s.x >= vx + g.bar.l - BAR_SLACK && s.x <= vx + g.bar.r + BAR_SLACK && s.y >= vy + g.bar.t - BAR_SLACK && s.y <= vy + g.bar.b + BAR_SLACK;
      }
      if (over !== t.overBar) {
        t.overBar = over;
        void this.apply(t);
      }
      if (pressed && inPage && !over && t.ignoring && s.at - t.lastNotice >= NOTICE_GAP_MS) {
        t.lastNotice = s.at;
        this.stats.notices++;
        void this.o.layer?.(t.targetId, { shieldNotice: this.now() + NOTICE_MS })?.catch(() => undefined);
      }
    }
  }
}
