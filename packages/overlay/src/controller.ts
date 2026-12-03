/**
 * OverlayController (I7) over daemon-internal CDP sessions. Never touches the
 * page DOM or the main world: only the `Overlay` domain (plus `DOM.enable`,
 * which `Overlay` requires, and `Page.enable` for navigation events) on a
 * session that belongs to the daemon, separate from SDK sessions.
 *
 * Virtual cursor (measured in `test/real/cursor-bench.mjs`):
 * - follows the agent's real mouse path read from the AgentInputLog (humanizer
 *   points), replayed `followDelayMs` (30 ms) behind so each frame interpolates between
 *   two known points;
 * - one frame loop per moving tab (~60 Hz; Windows timers give ≈ 15.6 ms);
 * - draws are coalesced (at most one `Overlay.highlightQuad` in flight per tab,
 *   the newest position wins) and never awaited by the frame loop;
 * - `moveCursor` (SDK `animationHighlightMouseToPosition`, which the SDK awaits)
 *   returns at once, so the cursor never delays input; if no logged movement
 *   follows within `hintGlideAfterMs` it glides to the hinted point itself;
 * - a pressed button is drawn as a darker, smaller arrow;
 * - {@link CdpOverlayController.setLayerCursor} (rich style): the extension's in-page layer draws the
 *   cursor itself on tabs where it shows, so the arrow is drawn only where the Overlay frame is on.
 *
 * @module
 */

import type { AgentInputLog, CdpEvent, OverlayController, OverlayState, SpaceId, Unsubscribe } from "@wwt/protocol";

import {
  BAR_HEIGHTS,
  CURSOR_OUTLINE,
  CURSOR_PRESSED_SCALE,
  CURSOR_SCALE,
  PRESSED_COLOR,
  STATE_COLORS,
  TRANSPARENT,
  WHITE,
  cursorQuad,
  drawsState,
  viewportQuad,
} from "./geometry.js";
import { CursorTrail } from "./trail.js";

/** The part of an InternalSession (I4) the overlay needs. */
export interface OverlaySession {
  /** Sends a command on the daemon-internal session. */
  send(method: string, params?: Record<string, unknown>): Promise<any>;
  /** Session events. */
  onEvent(listener: (event: CdpEvent) => void): Unsubscribe;
}

/** What the controller needs from the daemon. */
export interface OverlayHost {
  /** Daemon-internal session of a tab (the host owns its lifetime). */
  session(targetId: string): Promise<OverlaySession>;
  /** Current tabs of a Space. */
  tabsOf(spaceId: SpaceId): readonly string[];
  /** Optional: state/text change of a Space (badge, tooltip). Errors are ignored. */
  onSpaceState?(spaceId: SpaceId, state: OverlayState, text: string | undefined): void | Promise<void>;
  /** Agent input log (I4): the cursor follows its mouse records. Without it the cursor glides to `moveCursor` points. */
  inputLog?: Pick<AgentInputLog, "query">;
}

/** Timing of the virtual cursor. */
export interface OverlayTiming {
  /** Frame interval of the cursor loop (default 16 ms). */
  stepMs: number;
  /** Longest synthetic glide when no logged movement follows a hint (default 300 ms). */
  maxMs: number;
  /** How long the cursor stays after the last movement before the border comes back (default 1500 ms). */
  holdMs: number;
  /** Replay delay behind the logged path (default 30 ms: measured smoothest; 15 ms stalls between humanizer points, 60 ms lags). */
  followDelayMs: number;
  /** Wait for logged movement after a `moveCursor` hint before gliding there (default 120 ms). */
  hintGlideAfterMs: number;
  /** Log poll interval while no tab is moving (default 50 ms). */
  idlePollMs: number;
  /** Shortest time the pressed arrow stays visible (default 120 ms). */
  minPressMs: number;
  /**
   * While the arrow is visible, re-send it at least this often even if unchanged (default 250 ms).
   * Chrome occasionally drops a drawn highlight (seen intermittently on Chrome 157 in the
   * no-extension scenario, cause not found); this repairs it within one period.
   */
  cursorRefreshMs: number;
}

/** Defaults. */
export const DEFAULT_OVERLAY_TIMING: OverlayTiming = {
  stepMs: 16,
  maxMs: 300,
  holdMs: 1500,
  followDelayMs: 30,
  hintGlideAfterMs: 120,
  idlePollMs: 50,
  minPressMs: 120,
  cursorRefreshMs: 250,
};

/** Time source of the frame loop (injectable so tests are deterministic under load). */
export interface OverlayClock {
  /** Epoch ms. */
  now(): number;
  /** Schedules `fn` after `ms`; returns a handle. */
  setTimeout(fn: () => void, ms: number): unknown;
  /** Cancels a handle from {@link OverlayClock.setTimeout}. */
  clearTimeout(handle: unknown): void;
}

/** Real clock. Timers are unref'd: the overlay never keeps the daemon alive. */
export const systemOverlayClock: OverlayClock = {
  now: () => Date.now(),
  setTimeout(fn, ms) {
    const h = setTimeout(fn, ms);
    h.unref?.();
    return h;
  },
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

interface TabState {
  targetId: string;
  spaceId?: SpaceId;
  state: OverlayState;
  session?: OverlaySession;
  ready?: Promise<OverlaySession | undefined>;
  unsub?: Unsubscribe;
  viewport?: { w: number; h: number };
  /** Device pixels per CSS pixel of the tab's display (see {@link layoutScale}); 1 until measured. */
  scale?: number;
  /** When {@link viewport} and {@link scale} were last measured (clock ms). */
  metricsAt?: number;
  trail: CursorTrail;
  /** Newest log `sentAt` consumed. */
  logSince: number;
  /** Pending `moveCursor` hint. */
  hint?: { x: number; y: number; at: number };
  /** Cursor visible until (epoch ms). */
  cursorUntil: number;
  pressUntil: number;
  suspended: number;
  /** Last commands actually sent (skip identical re-sends). */
  sentHinge?: string;
  sentHighlight?: string;
  /** When {@link TabState.sentHighlight} was last sent. */
  sentHighlightAt?: number;
  /** Whether the last highlight sent was the arrow. */
  sentCursor?: boolean;
  painting?: Promise<void>;
  dirty: boolean;
  forgotten: boolean;
  /** Draw the top bar and outline (false where the extension's in-page layer shows the status). */
  frame: boolean;
  /** Was moving at the previous frame (one settle frame follows). */
  wasMoving?: boolean;
}

/**
 * How often the viewport size and scale are re-measured while drawing (ms). A window dragged to a
 * display with another scale keeps its tab, session and CSS size, so nothing else tells us.
 */
export const METRICS_REFRESH_MS = 1000;

/**
 * Device pixels per CSS pixel of the tab's display. `Overlay.highlightQuad` / `setShowHinge`
 * multiply their coordinates by it once more (macOS Chrome 158 on a Retina display: a quad sent at
 * CSS (400, 300) was drawn at (800, 600)), so quads are sent divided by it.
 * `layoutViewport` is in device pixels, `cssLayoutViewport` in CSS pixels; their width ratio is the
 * scale (1 on a 1x display, and when either is missing).
 */
export function layoutScale(lm: { layoutViewport?: { clientWidth?: number }; cssLayoutViewport?: { clientWidth?: number } } | undefined): number {
  const dev = lm?.layoutViewport?.clientWidth;
  const css = lm?.cssLayoutViewport?.clientWidth;
  if (!dev || !css || !Number.isFinite(dev / css)) return 1;
  const k = dev / css;
  return k > 0.25 && k < 8 ? Math.round(k * 100) / 100 : 1;
}

/** Sent-command key meaning "may still be on the page, state unknown": the next draw sends again (hide or draw). */
const STALE = "\u0000stale";

/** OverlayController drawing a top bar (hinge layer) and border/cursor (highlight slot). */
export class CdpOverlayController implements OverlayController {
  private readonly tabs = new Map<string, TabState>();
  private readonly timing: OverlayTiming;
  private loop?: unknown;
  private loopDue = 0;
  /** See {@link CdpOverlayController.setLayerCursor}. */
  private layerCursor = false;
  /** See {@link CdpOverlayController.setFrameDefault}. */
  private frameDefault = true;
  private readonly navListeners = new Set<(targetId: string, url: string) => void>();
  /** Errors swallowed while drawing (diagnostics). */
  readonly errors: string[] = [];

  private readonly clock: OverlayClock;

  constructor(
    private readonly host: OverlayHost,
    timing: Partial<OverlayTiming> = {},
    clock?: OverlayClock,
  ) {
    this.timing = { ...DEFAULT_OVERLAY_TIMING, ...timing };
    this.clock = clock ?? systemOverlayClock;
  }

  /** Current state of a tab (tests, diagnostics). */
  stateOf(targetId: string): OverlayState | undefined {
    return this.tabs.get(targetId)?.state;
  }

  /** Cursor position the next frame would draw (tests, diagnostics). */
  cursorOf(targetId: string): { x: number; y: number; pressed: boolean } | undefined {
    const t = this.tabs.get(targetId);
    const s = t?.trail.sample(this.clock.now() - this.timing.followDelayMs);
    return s && { x: s.x, y: s.y, pressed: s.pressed };
  }

  async setSpaceState(spaceId: SpaceId, state: OverlayState, text?: string): Promise<void> {
    const work: Promise<void>[] = [];
    const now = this.host.tabsOf(spaceId);
    for (const targetId of now) {
      const t = this.tab(targetId);
      t.spaceId = spaceId;
      t.state = state;
      if (state === "agent") t.logSince = Math.max(t.logSince, this.clock.now() - this.timing.followDelayMs);
      work.push(this.render(t));
    }
    for (const t of this.tabs.values()) {
      if (t.spaceId === spaceId && !now.includes(t.targetId)) {
        t.state = "idle";
        work.push(this.render(t));
      }
    }
    if (this.host.onSpaceState) {
      work.push(
        Promise.resolve()
          .then(() => this.host.onSpaceState?.(spaceId, state, text))
          .catch((e) => void this.note(e)),
      );
    }
    this.schedule();
    await Promise.all(work);
  }

  /**
   * SDK `animationHighlightMouseToPosition`: returns immediately (the SDK awaits it
   * before moving). The cursor follows the logged path that comes next, or glides here.
   */
  async moveCursor(targetId: string, x: number, y: number): Promise<void> {
    const t = this.tab(targetId);
    if (t.state === "idle" && t.spaceId === undefined) t.state = "agent";
    t.hint = { x, y, at: this.clock.now() };
    t.cursorUntil = Math.max(t.cursorUntil, this.clock.now() + this.timing.holdMs);
    void this.ensureSession(t);
    this.schedule(0);
  }

  async suspend(targetId: string): Promise<() => Promise<void>> {
    const t = this.tab(targetId);
    t.suspended++;
    await this.render(t);
    let done = false;
    return async () => {
      if (done) return;
      done = true;
      t.suspended = Math.max(0, t.suspended - 1);
      await this.render(t);
    };
  }

  forget(targetId: string): void {
    const t = this.tabs.get(targetId);
    if (!t) return;
    t.forgotten = true;
    t.unsub?.();
    this.tabs.delete(targetId);
    // What was drawn stays in the page until hidden (the session outlives this state): a tab handed to the person, or
    // moved out of the Space, must not keep a frame nobody redraws or clears (36-blue-frame).
    const s = t.session;
    if (s && (t.sentHighlight !== undefined || t.sentHinge !== undefined)) {
      void (async () => {
        await t.painting?.catch(() => {});
        if (this.tabs.has(targetId)) return; // drawn again meanwhile by a new state of the same tab
        await s.send("Overlay.hideHighlight").catch(() => {});
        await s.send("Overlay.setShowHinge", {}).catch(() => {});
      })();
    }
  }

  /**
   * Whether a tab seen for the first time draws the frame (default on). Rich style with a working extension turns it
   * off: the frame is drawn only once the layer reported it cannot show on the page ({@link setFrame}), so it never
   * flashes on a page the layer can script.
   */
  setFrameDefault(on: boolean): void {
    this.frameDefault = on;
  }

  /**
   * Main-frame navigations (new document) of tabs this controller has a session on: the agent's tabs. Rich style puts
   * the frame on or off by the new page's URL at once, before the extension has said whether its layer shows there.
   */
  onNavigated(listener: (targetId: string, url: string) => void): Unsubscribe {
    this.navListeners.add(listener);
    return () => void this.navListeners.delete(listener);
  }

  /**
   * Turns the Overlay frame (top bar + outline) of a tab on or off. Off where the
   * rich in-page layer draws the status; the virtual cursor is drawn either way unless
   * {@link CdpOverlayController.setLayerCursor} is on (then the layer draws it).
   */
  setFrame(targetId: string, on: boolean): void {
    const t = this.tab(targetId);
    if (t.frame === on) return;
    t.frame = on;
    void this.render(t);
    if (this.layerCursor) this.schedule();
  }

  /**
   * Rich style: the in-page layer draws the agent's cursor (with its label) where it shows, so the
   * Overlay arrow is drawn only on tabs whose frame is on (pages the layer cannot reach). Off (default,
   * quiet style): the arrow is drawn on every tab. `moveCursor` still returns at once either way.
   */
  setLayerCursor(on: boolean): void {
    if (this.layerCursor === on) return;
    this.layerCursor = on;
    for (const t of this.tabs.values()) void this.render(t);
    this.schedule();
  }

  /** True when the Overlay arrow is drawn on this tab (see {@link CdpOverlayController.setLayerCursor}). */
  private drawsArrow(t: TabState): boolean {
    return !this.layerCursor || t.frame;
  }

  /** Redraws a tab (after navigation the Overlay is cleared by Chrome). */
  async redraw(targetId: string): Promise<void> {
    const t = this.tabs.get(targetId);
    if (!t) return;
    this.markStale(t);
    t.viewport = undefined;
    await this.render(t);
  }

  /**
   * Forces the next draw to send its commands again. Not `undefined` ("nothing drawn"): Chrome does not clear the
   * Overlay on every event we redraw on (DOMContentLoaded, load, same-document navigation, resize), so a tab whose
   * frame went off meanwhile must still send the hide; with `undefined` it skipped it and an outline of the old
   * viewport size stayed on the page for good (36-blue-frame).
   */
  private markStale(t: TabState): void {
    if (t.sentHinge !== undefined || t.session) t.sentHinge = STALE;
    if (t.sentHighlight !== undefined || t.session) t.sentHighlight = STALE;
  }

  /** Stops the frame loop (daemon shutdown). */
  dispose(): void {
    if (this.loop) this.clock.clearTimeout(this.loop);
    this.loop = undefined;
    for (const id of [...this.tabs.keys()]) this.forget(id);
  }

  private tab(targetId: string): TabState {
    let t = this.tabs.get(targetId);
    if (!t) {
      t = {
        targetId,
        state: "idle",
        trail: new CursorTrail(),
        logSince: this.clock.now(),
        cursorUntil: 0,
        pressUntil: 0,
        suspended: 0,
        dirty: false,
        forgotten: false,
        frame: this.frameDefault,
      };
      this.tabs.set(targetId, t);
    }
    return t;
  }

  private note(e: unknown): void {
    this.errors.push(String((e as Error)?.message ?? e));
    if (this.errors.length > 100) this.errors.shift();
  }

  // ------------------------------------------------------------------ frame loop

  /** Schedules the next frame (`delay` ms; default: frame or idle interval). */
  private schedule(delay?: number): void {
    const active = this.activeTabs();
    if (!active.length) return;
    const d = delay ?? (active.some((t) => this.isMoving(t)) ? this.timing.stepMs : this.timing.idlePollMs);
    const due = this.clock.now() + d;
    if (this.loop && this.loopDue <= due) return;
    if (this.loop) this.clock.clearTimeout(this.loop);
    this.loopDue = due;
    this.loop = this.clock.setTimeout(() => {
      this.loop = undefined;
      this.frame();
    }, d);
  }

  private activeTabs(): TabState[] {
    // Tabs whose cursor the in-page layer draws need no frame loop (nothing to draw at frame rate).
    return [...this.tabs.values()].filter((t) => t.state === "agent" && !t.forgotten && this.drawsArrow(t));
  }

  private isMoving(t: TabState): boolean {
    const now = this.clock.now();
    return t.hint !== undefined || t.trail.lastTime() + this.timing.followDelayMs >= now - this.timing.stepMs || now < t.pressUntil + this.timing.stepMs;
  }

  private frame(): void {
    const now = this.clock.now();
    for (const t of this.activeTabs()) {
      const before = t.sentHighlight;
      this.pull(t, now);
      const wasVisible = now - this.timing.stepMs < t.cursorUntil;
      const moving = this.isMoving(t);
      const refresh = t.sentCursor === true && now < t.cursorUntil && now - (t.sentHighlightAt ?? 0) >= this.timing.cursorRefreshMs;
      if (moving || t.wasMoving || refresh || (before !== undefined && !wasVisible) || (now >= t.cursorUntil && now - t.cursorUntil < this.timing.idlePollMs * 2)) {
        void this.render(t);
      }
      t.wasMoving = moving;
    }
    this.schedule();
  }

  /** Reads new mouse records from the log; handles hint glides. */
  private pull(t: TabState, now: number): void {
    const log = this.host.inputLog;
    if (log) {
      const recs = log.query(t.targetId, t.logSince);
      for (const r of recs) {
        if (r.sentAt < t.logSince) continue;
        t.logSince = r.sentAt + 0.001;
        if (r.kind !== "mouse" && r.kind !== "wheel") continue;
        if (typeof r.x !== "number" || typeof r.y !== "number") continue;
        const pressed = r.type === "mousePressed" ? true : r.type === "mouseReleased" ? false : undefined;
        if (t.hint && r.sentAt >= t.hint.at - 5) t.hint = undefined; // real movement took over
        if (!t.trail.size || t.trail.lastTime() < r.sentAt - 1000) {
          // first point after a pause: start from where the cursor is shown
          const shown = t.trail.sample(r.sentAt - 1);
          if (shown) t.trail.add({ t: r.sentAt - 1, x: shown.x, y: shown.y });
        }
        t.trail.add({ t: r.sentAt, x: r.x, y: r.y, pressed });
        if (pressed) t.pressUntil = r.sentAt + this.timing.followDelayMs + this.timing.minPressMs;
        t.cursorUntil = Math.max(t.cursorUntil, r.sentAt + this.timing.followDelayMs + this.timing.holdMs);
      }
    }
    if (t.hint && now - t.hint.at >= (log ? this.timing.hintGlideAfterMs : 0)) {
      const from = t.trail.sample(now - this.timing.followDelayMs);
      t.trail.glide(t.hint, now - this.timing.followDelayMs, { maxMs: this.timing.maxMs, pxPerMs: 2, stepMs: this.timing.stepMs }, from);
      t.cursorUntil = Math.max(t.cursorUntil, t.trail.lastTime() + this.timing.followDelayMs + this.timing.holdMs);
      t.hint = undefined;
    }
    t.trail.prune(now - this.timing.followDelayMs);
  }

  // ------------------------------------------------------------------ drawing

  private ensureSession(t: TabState): Promise<OverlaySession | undefined> {
    if (!t.ready) {
      t.ready = (async () => {
        try {
          const s = await this.host.session(t.targetId);
          if (t.forgotten) return undefined;
          t.unsub = s.onEvent((ev) => this.onEvent(t, ev));
          await s.send("Page.enable");
          await s.send("DOM.enable");
          await s.send("Overlay.enable");
          // The session can outlive an earlier state of this tab (forgotten, then seen again) and still show its drawing.
          t.sentHighlight ??= STALE;
          t.sentHinge ??= STALE;
          t.session = s;
          return s;
        } catch (e) {
          this.note(e);
          t.ready = undefined;
          return undefined;
        }
      })();
    }
    return t.ready;
  }

  private onEvent(t: TabState, ev: CdpEvent): void {
    const m = ev.method;
    if (m === "Page.frameNavigated") {
      const frame = (ev.params as { frame?: { parentId?: string; url?: string } } | undefined)?.frame;
      if (frame && !frame.parentId) {
        for (const l of this.navListeners) {
          try {
            l(t.targetId, frame.url ?? "");
          } catch (e) {
            this.note(e);
          }
        }
        void this.redraw(t.targetId);
      }
    } else if (m === "Page.loadEventFired" || m === "Page.domContentEventFired" || m === "Page.navigatedWithinDocument") {
      void this.redraw(t.targetId);
    } else if (m === "Page.frameResized") {
      t.viewport = undefined;
      this.markStale(t);
      void this.render(t);
    }
  }

  /**
   * Paints the tab's current desired state. Coalesced: while a paint is in
   * flight, further requests mark the tab dirty and one more paint follows with
   * the newest state. The returned promise settles after that last paint.
   */
  private render(t: TabState): Promise<void> {
    if (t.painting) {
      t.dirty = true;
      return t.painting;
    }
    t.painting = (async () => {
      try {
        do {
          t.dirty = false;
          await this.draw(t).catch((e) => this.note(e));
        } while (t.dirty && !t.forgotten);
      } finally {
        t.painting = undefined;
      }
    })();
    return t.painting;
  }

  private async draw(t: TabState): Promise<void> {
    if (t.forgotten) return;
    const visible = drawsState(t.state) && t.suspended === 0;
    if (!visible) {
      if (!t.session) return; // never drew anything
      if (t.sentHighlight !== undefined) {
        t.sentHighlight = undefined;
        await t.session.send("Overlay.hideHighlight");
      }
      if (t.sentHinge !== undefined) {
        t.sentHinge = undefined;
        await t.session.send("Overlay.setShowHinge", {});
      }
      return;
    }
    const s = await this.ensureSession(t);
    if (!s || t.forgotten) return;
    // Re-measured now and then: a window moved to a display with another scale (Retina ↔ 1x) changes it.
    if (!t.viewport || t.metricsAt === undefined || this.clock.now() - t.metricsAt >= METRICS_REFRESH_MS) {
      t.metricsAt = this.clock.now();
      const lm = await s.send("Page.getLayoutMetrics");
      const vp = lm?.cssVisualViewport ?? lm?.cssLayoutViewport ?? lm?.layoutViewport;
      t.viewport = { w: Math.round(vp?.clientWidth ?? 0), h: Math.round(vp?.clientHeight ?? 0) };
      t.scale = layoutScale(lm);
    }
    const color = STATE_COLORS[t.state as "agent" | "delegated"];
    // Overlay quads are scaled by the display's device scale once more (see layoutScale): send CSS / scale.
    const k = 1 / (t.scale ?? 1);
    const w = t.viewport.w * k;
    const h = t.viewport.h * k;
    if (!t.frame) {
      if (t.sentHinge !== undefined) {
        t.sentHinge = undefined;
        await s.send("Overlay.setShowHinge", {});
      }
    } else {
      const hingeKey = `${t.state}:${w}:${k}`;
      if (t.sentHinge !== hingeKey) {
        t.sentHinge = hingeKey;
        await s.send("Overlay.setShowHinge", { hingeConfig: { rect: { x: 0, y: 0, width: w, height: BAR_HEIGHTS[t.state as "agent" | "delegated"] * k }, contentColor: color } });
      }
    }
    const now = this.clock.now();
    const sample = t.state === "agent" && now < t.cursorUntil && this.drawsArrow(t) ? t.trail.sample(now - this.timing.followDelayMs) : undefined;
    let params: Record<string, unknown>;
    if (sample) {
      const pressed = sample.pressed || now < t.pressUntil;
      const x = (Math.round(sample.x * 2) / 2) * k;
      const y = (Math.round(sample.y * 2) / 2) * k;
      params = pressed
        ? { quad: cursorQuad(x, y, CURSOR_SCALE * CURSOR_PRESSED_SCALE * k), color: PRESSED_COLOR, outlineColor: CURSOR_OUTLINE }
        : { quad: cursorQuad(x, y, CURSOR_SCALE * k), color, outlineColor: CURSOR_OUTLINE };
    } else if (!t.frame) {
      if (t.sentHighlight !== undefined) {
        t.sentHighlight = undefined;
        t.sentCursor = false;
        await s.send("Overlay.hideHighlight");
      }
      return;
    } else {
      params = { quad: viewportQuad(w, h), color: TRANSPARENT, outlineColor: color };
    }
    const key = JSON.stringify(params);
    if (key === t.sentHighlight && !(sample && now - (t.sentHighlightAt ?? 0) >= this.timing.cursorRefreshMs)) return;
    t.sentHighlight = key;
    t.sentHighlightAt = now;
    t.sentCursor = sample !== undefined;
    await s.send("Overlay.highlightQuad", params);
  }
}
