/**
 * Screencaster: streams the tab that is really in front in each
 * Space window to host API clients.
 *
 * Rules that keep watching invisible to the page (it behaves as it would without a viewer):
 * - Never enables emulation (focus, visibility, viewport) to watch. A stream is
 *   always on the Space window's real active tab; background tabs are shown by
 *   their last frame (kept in memory only).
 * - Uses its own internal CDP session per stream (separate from SDK sessions)
 *   and only `Page.startScreencast` / `stopScreencast` / `screencastFrameAck`,
 *   plus `Page.captureScreenshot` without `clip` for the polling fallback.
 * - Frames are never written to disk or logs.
 *
 * Flow control: a frame goes to the app as a binary frame; Chrome gets
 * `Page.screencastFrameAck` only after the app's `screencast.ack` (frames
 * dropped by the fps limit are acked at once). A slow app therefore slows
 * Chrome down instead of piling frames up.
 *
 * @module
 */

import { HOSTAPI_ERROR, SCREENCAST_DEFAULTS } from "@wwt/protocol";
import type { HostApiNotifications, InternalSession, ScreenFrameHeader, Space, SpaceId, SpaceRegistry, Unsubscribe } from "@wwt/protocol";

import { jpegSize } from "./coords.js";
import type { FrameGeometry } from "./coords.js";
import type { HostBrowser, ScreencastOptions } from "./deps.js";
import { HostApiError, invalidParams, spaceNotFound, streamNotFound, targetNotFound } from "./errors.js";

/** Where a stream's frames and notices go (one host API connection). */
export interface StreamSink {
  /** Sends one frame (binary). */
  frame(header: ScreenFrameHeader, jpeg: Buffer): void;
  /** Sends `screencast.changed`. */
  changed(params: HostApiNotifications["screencast.changed"]): void;
  /** False once the connection is gone. */
  readonly open: boolean;
}

/** `screencast.start` params after validation. */
export interface StreamParams {
  maxWidth: number;
  maxHeight: number;
  quality: number;
  fps: number;
}

/** Read-only view of a stream for InputRelay. */
export interface StreamView {
  readonly id: string;
  readonly spaceId: SpaceId;
  readonly profileId: string;
  readonly targetId: string;
  readonly mode: "live" | "poll";
  /** Geometry of the last frame sent (`undefined` before the first frame). */
  readonly geometry?: FrameGeometry;
  /** Internal session on the current target (`undefined` while (re)attaching). */
  readonly session?: InternalSession;
}

interface CachedFrame {
  jpeg: Buffer;
  geometry: FrameGeometry;
  ts: number;
}

interface InFlight {
  seq: number;
  chromeAck?: number;
}

interface Stream extends StreamView {
  id: string;
  spaceId: SpaceId;
  profileId: string;
  targetId: string;
  mode: "live" | "poll";
  geometry?: FrameGeometry;
  session?: InternalSession;
  params: StreamParams;
  sink: StreamSink;
  seq: number;
  lastSentAt: number;
  inFlight: InFlight[];
  generation: number;
  off?: Unsubscribe;
  pollTimer?: NodeJS.Timeout;
  polling: boolean;
  /** A live frame arrived since the last attach. */
  liveSeen: boolean;
  firstTimer?: NodeJS.Timeout;
  stopped: boolean;
  /** Serializes attach/detach/retarget of this stream. */
  queue: Promise<void>;
}

/** The tab the window really shows, as far as the registry knows. */
export function frontTarget(space: Space): string | undefined {
  return space.realActiveTargetId ?? space.activeTargetId ?? space.targetIds[0];
}

/** Dependencies of {@link Screencaster}. */
export interface ScreencasterDeps {
  registry: SpaceRegistry;
  browser(profileId: string): HostBrowser | undefined;
  now?(): number;
  log?(line: string): void;
  /** Called when a streamed Space's window becomes (un)minimized. */
  onWindowState?(spaceId: SpaceId, minimized: boolean): void;
}

/** Streams real active tabs of Space windows. */
export class Screencaster {
  private readonly streams = new Map<string, Stream>();
  private readonly cache = new Map<string, CachedFrame>();
  private readonly minimized = new Map<SpaceId, boolean>();
  private windowTimer?: NodeJS.Timeout;
  private nextId = 0;
  private readonly opts: Required<ScreencastOptions>;
  private readonly now: () => number;

  constructor(
    private readonly deps: ScreencasterDeps,
    options: ScreencastOptions = {},
  ) {
    this.opts = {
      maxConcurrent: options.maxConcurrent ?? SCREENCAST_DEFAULTS.maxConcurrentStreams,
      maxStreams: options.maxStreams ?? 32,
      pollIntervalMs: options.pollIntervalMs ?? 2000,
      pollBelowFps: options.pollBelowFps ?? 2,
      windowPollMs: options.windowPollMs ?? 2000,
      lastFrameCache: options.lastFrameCache ?? 64,
      maxInFlight: options.maxInFlight ?? 2,
      firstFrameMs: options.firstFrameMs ?? 500,
    };
    this.now = deps.now ?? Date.now;
  }

  /** Validates `screencast.start` params (I11 types; defaults from `SCREENCAST_DEFAULTS.main`). */
  static params(p: Record<string, unknown>): StreamParams {
    const num = (k: string, d: number, lo: number, hi: number): number => {
      const v = p[k] === undefined ? d : p[k];
      if (typeof v !== "number" || !Number.isFinite(v)) throw invalidParams(`${k} must be a number`);
      if (v < lo || v > hi) throw invalidParams(`${k} must be within ${lo}..${hi}`);
      return v;
    };
    if (p.format !== undefined && p.format !== "jpeg") throw invalidParams('format must be "jpeg"');
    return {
      maxWidth: Math.round(num("maxWidth", SCREENCAST_DEFAULTS.main.maxWidth, 16, 8192)),
      maxHeight: Math.round(num("maxHeight", 8192, 16, 8192)),
      quality: Math.round(num("quality", 60, 1, 100)),
      fps: num("fps", SCREENCAST_DEFAULTS.main.fps, 0.1, 60),
    };
  }

  /** Starts a stream on the Space's real active tab. */
  async start(sink: StreamSink, spaceId: SpaceId, params: StreamParams, wantedTarget?: string): Promise<{ streamId: string; targetId: string }> {
    const space = this.deps.registry.get(spaceId);
    if (!space) throw spaceNotFound(spaceId);
    if (wantedTarget !== undefined && !space.targetIds.includes(wantedTarget)) throw targetNotFound(wantedTarget, spaceId);
    const targetId = frontTarget(space);
    if (!targetId) throw new HostApiError(HOSTAPI_ERROR.TARGET_NOT_FOUND, `Space ${spaceId} has no tab`);
    if (!this.deps.browser(space.profileId)) throw new HostApiError(HOSTAPI_ERROR.NOT_AVAILABLE, `Chrome of profile ${space.profileId} is not running`);
    if (this.streams.size >= this.opts.maxStreams) {
      throw new HostApiError(HOSTAPI_ERROR.STREAM_LIMIT, `at most ${this.opts.maxStreams} streams`);
    }
    const mode = !this.wantsPoll(params) && this.liveCount() < this.opts.maxConcurrent ? "live" : "poll";
    const stream: Stream = {
      id: `s${++this.nextId}`,
      spaceId,
      profileId: space.profileId,
      targetId,
      mode,
      params,
      sink,
      seq: 0,
      lastSentAt: 0,
      inFlight: [],
      generation: 0,
      polling: false,
      liveSeen: false,
      stopped: false,
      queue: Promise.resolve(),
    };
    this.streams.set(stream.id, stream);
    this.ensureWindowTimer();
    let failure: Error | undefined;
    await this.enqueue(stream, () =>
      this.attach(stream).catch((error: Error) => {
        failure = error;
      }),
    );
    if (failure) {
      stream.stopped = true;
      this.streams.delete(stream.id);
      await this.detach(stream);
      throw new HostApiError(HOSTAPI_ERROR.INTERNAL, `cannot start the stream: ${failure.message}`);
    }
    // Background-tab view: the last frame this tab showed, until a live one arrives.
    this.sendCached(stream);
    return { streamId: stream.id, targetId };
  }

  /** Stops a stream (no notice to its own sink: the caller asked). */
  async stop(streamId: string): Promise<void> {
    const s = this.streams.get(streamId);
    if (!s) throw streamNotFound(streamId);
    await this.end(s, undefined);
  }

  /** App consumed frames up to `seq`. */
  ack(streamId: string, seq: number): void {
    const s = this.streams.get(streamId);
    if (!s) throw streamNotFound(streamId);
    while (s.inFlight.length && s.inFlight[0].seq <= seq) {
      const f = s.inFlight.shift()!;
      if (f.chromeAck !== undefined) this.chromeAck(s, f.chromeAck);
    }
  }

  /** Stream for InputRelay, or throws `STREAM_NOT_FOUND`. */
  get(streamId: string): StreamView {
    const s = this.streams.get(streamId);
    if (!s) throw streamNotFound(streamId);
    return s;
  }

  /** Whether a Space window is known to be minimized. */
  isMinimized(spaceId: SpaceId): boolean | undefined {
    return this.minimized.get(spaceId);
  }

  /** Streams owned by a sink. */
  streamsOf(sink: StreamSink): string[] {
    return [...this.streams.values()].filter((s) => s.sink === sink).map((s) => s.id);
  }

  /** Stops every stream of a closed connection. */
  async dropSink(sink: StreamSink): Promise<void> {
    await Promise.all([...this.streams.values()].filter((s) => s.sink === sink).map((s) => this.end(s, undefined)));
  }

  /** Follows the real active tab of a Space (registry `tabsChanged`). */
  onTabsChanged(spaceId: SpaceId): void {
    const space = this.deps.registry.get(spaceId);
    if (!space) return;
    for (const s of this.streams.values()) {
      if (s.spaceId !== spaceId || s.stopped) continue;
      this.enqueue(s, () => this.follow(s));
    }
    for (const t of this.cache.keys()) {
      if (!this.deps.registry.spaceOfTarget(t)) this.cache.delete(t);
    }
  }

  /** Ends the streams of a closed Space. */
  onSpaceClosed(spaceId: SpaceId): void {
    this.minimized.delete(spaceId);
    for (const s of this.streams.values()) if (s.spaceId === spaceId) void this.end(s, "space-closed");
  }

  /** Number of streams by mode (diagnostics, tests). */
  counts(): { live: number; poll: number } {
    let live = 0;
    let poll = 0;
    for (const s of this.streams.values()) if (s.mode === "live") live++;
    else poll++;
    return { live, poll };
  }

  /** Stops everything. */
  async dispose(): Promise<void> {
    if (this.windowTimer) clearInterval(this.windowTimer);
    this.windowTimer = undefined;
    await Promise.all([...this.streams.values()].map((s) => this.end(s, "shutdown")));
    this.cache.clear();
  }

  // ------------------------------------------------------------ internals

  /** Slow (thumbnail) streams poll screenshots instead of holding a live screencast. */
  private wantsPoll(p: StreamParams): boolean {
    return p.fps < this.opts.pollBelowFps;
  }

  /** Poll period: the stream's own fps for slow streams, else the over-limit fallback period. */
  private pollMs(s: Stream): number {
    return this.wantsPoll(s.params) ? Math.max(250, Math.round(1000 / s.params.fps)) : this.opts.pollIntervalMs;
  }

  private liveCount(): number {
    let n = 0;
    for (const s of this.streams.values()) if (s.mode === "live" && !s.stopped) n++;
    return n;
  }

  private async attach(s: Stream): Promise<void> {
    const browser = this.deps.browser(s.profileId);
    if (!browser) throw new Error(`Chrome of profile ${s.profileId} is not running`);
    const generation = ++s.generation;
    const session = await browser.mux.internalSession(s.targetId);
    if (s.stopped || generation !== s.generation) {
      await session.detach().catch(() => {});
      return;
    }
    s.session = session;
    if (s.mode === "live") {
      s.off = session.onEvent((e) => {
        if (e.method === "Page.screencastFrame") this.onFrame(s, generation, session, (e.params ?? {}) as ScreencastFrameParams);
      });
      await session.send("Page.startScreencast", {
        format: "jpeg",
        quality: s.params.quality,
        maxWidth: s.params.maxWidth,
        maxHeight: s.params.maxHeight,
        everyNthFrame: Math.max(1, Math.round(60 / s.params.fps)),
      });
      // Chrome sends screencast frames only when the page repaints: a static page gives none.
      // If no live frame came soon, send one screenshot of the (visible, front) tab.
      s.liveSeen = false;
      if (this.opts.firstFrameMs > 0) {
        s.firstTimer = setTimeout(() => {
          s.firstTimer = undefined;
          if (!s.liveSeen) void this.poll(s, generation);
        }, this.opts.firstFrameMs);
        s.firstTimer.unref?.();
      }
    } else {
      s.pollTimer = setInterval(() => void this.poll(s, generation), this.pollMs(s));
      s.pollTimer.unref?.();
      void this.poll(s, generation);
    }
  }

  private async detach(s: Stream): Promise<void> {
    s.generation++;
    s.off?.();
    s.off = undefined;
    if (s.pollTimer) clearInterval(s.pollTimer);
    s.pollTimer = undefined;
    if (s.firstTimer) clearTimeout(s.firstTimer);
    s.firstTimer = undefined;
    s.inFlight = [];
    const session = s.session;
    s.session = undefined;
    if (!session) return;
    if (s.mode === "live") await session.send("Page.stopScreencast").catch(() => {});
    await session.detach().catch(() => {});
  }

  private enqueue(s: Stream, op: () => Promise<void>): Promise<void> {
    const next = s.queue.then(op, op).catch((error) => this.deps.log?.(`hostapi: stream ${s.id}: ${(error as Error).message}`));
    s.queue = next;
    return next;
  }

  /** Moves the stream to the Space's current front tab (inside the stream queue). */
  private async follow(s: Stream): Promise<void> {
    if (s.stopped) return;
    const space = this.deps.registry.get(s.spaceId);
    const front = space && frontTarget(space);
    if (!front) {
      void this.end(s, "no-tab"); // queued after this op
      return;
    }
    if (front === s.targetId) return;
    await this.retarget(s, front);
  }

  private async retarget(s: Stream, targetId: string): Promise<void> {
    await this.detach(s);
    if (s.stopped) return;
    s.targetId = targetId;
    s.geometry = this.cache.get(targetId)?.geometry;
    if (s.sink.open) s.sink.changed({ streamId: s.id, targetId });
    this.sendCached(s);
    try {
      await this.attach(s);
    } catch (error) {
      this.deps.log?.(`hostapi: stream ${s.id} retarget failed: ${(error as Error).message}`);
    }
  }

  private async end(s: Stream, reason: string | undefined): Promise<void> {
    if (s.stopped) return;
    s.stopped = true;
    this.streams.delete(s.id);
    const wasLive = s.mode === "live";
    if (reason !== undefined && s.sink.open) s.sink.changed({ streamId: s.id, ended: true, reason });
    await this.enqueue(s, () => this.detach(s));
    if (wasLive) this.promote();
    if (this.streams.size === 0 && this.windowTimer) {
      clearInterval(this.windowTimer);
      this.windowTimer = undefined;
    }
  }

  /** A live slot became free: the oldest polling stream goes live. */
  private promote(): void {
    if (this.liveCount() >= this.opts.maxConcurrent) return;
    const next = [...this.streams.values()].find((s) => s.mode === "poll" && !s.stopped && !this.wantsPoll(s.params));
    if (!next) return;
    next.mode = "live"; // counted as live at once so two free slots do not promote it twice
    void this.enqueue(next, async () => {
      next.mode = "poll";
      await this.detach(next);
      next.mode = "live";
      if (!next.stopped) await this.attach(next);
    });
  }

  private onFrame(s: Stream, generation: number, session: InternalSession, p: ScreencastFrameParams): void {
    const ackId = typeof p.sessionId === "number" ? p.sessionId : undefined;
    if (generation === s.generation) s.liveSeen = true;
    if (s.stopped || generation !== s.generation || typeof p.data !== "string") {
      if (ackId !== undefined) void session.send("Page.screencastFrameAck", { sessionId: ackId }).catch(() => {});
      return;
    }
    const jpeg = Buffer.from(p.data, "base64");
    const m = p.metadata ?? {};
    const size = jpegSize(jpeg);
    const now = this.now();
    if (!size || !(m.deviceWidth! > 0) || !(m.deviceHeight! > 0)) {
      if (ackId !== undefined) this.chromeAck(s, ackId);
      return;
    }
    const geometry: FrameGeometry = {
      imageWidth: size.width,
      imageHeight: size.height,
      deviceWidth: m.deviceWidth!,
      deviceHeight: m.deviceHeight!,
      offsetTop: m.offsetTop ?? 0,
      scrollX: m.scrollOffsetX ?? 0,
      scrollY: m.scrollOffsetY ?? 0,
      pageScale: m.pageScaleFactor ?? 1,
    };
    const ts = typeof m.timestamp === "number" ? Math.round(m.timestamp * 1000) : now;
    this.remember(s.targetId, { jpeg, geometry, ts });
    // fps limit: Chrome's everyNthFrame is coarse (60/n); drop extra frames here.
    const minGap = 1000 / s.params.fps;
    if (s.lastSentAt && now - s.lastSentAt < minGap * 0.9) {
      if (ackId !== undefined) this.chromeAck(s, ackId);
      return;
    }
    this.send(s, jpeg, geometry, ts, ackId);
  }

  private async poll(s: Stream, generation: number): Promise<void> {
    if (s.polling || s.stopped || generation !== s.generation) return;
    if (s.inFlight.length >= this.opts.maxInFlight) return;
    const session = s.session;
    if (!session) return;
    s.polling = true;
    try {
      const metrics = await withTimeout(session.send("Page.getLayoutMetrics"), 3000);
      const shot = await withTimeout(session.send("Page.captureScreenshot", { format: "jpeg", quality: s.params.quality }), 3000);
      if (s.stopped || generation !== s.generation) return;
      const vv = (metrics?.cssVisualViewport ?? {}) as Record<string, number>;
      const jpeg = Buffer.from(String(shot?.data ?? ""), "base64");
      const size = jpegSize(jpeg);
      if (!size || !(vv.clientWidth > 0) || !(vv.clientHeight > 0)) return;
      const geometry: FrameGeometry = {
        imageWidth: size.width,
        imageHeight: size.height,
        deviceWidth: vv.clientWidth,
        deviceHeight: vv.clientHeight,
        offsetTop: 0,
        scrollX: vv.pageX ?? 0,
        scrollY: vv.pageY ?? 0,
        pageScale: vv.scale ?? 1,
      };
      const ts = this.now();
      this.remember(s.targetId, { jpeg, geometry, ts });
      this.send(s, jpeg, geometry, ts, undefined);
    } catch (error) {
      this.deps.log?.(`hostapi: stream ${s.id} poll failed: ${(error as Error).message}`);
    } finally {
      s.polling = false;
    }
  }

  private send(s: Stream, jpeg: Buffer, geometry: FrameGeometry, ts: number, chromeAck: number | undefined): void {
    if (!s.sink.open) {
      if (chromeAck !== undefined) this.chromeAck(s, chromeAck);
      return;
    }
    const seq = ++s.seq;
    s.geometry = geometry;
    s.lastSentAt = this.now();
    s.inFlight.push({ seq, chromeAck });
    s.sink.frame(
      {
        streamId: s.id,
        seq,
        ts,
        deviceWidth: geometry.deviceWidth,
        deviceHeight: geometry.deviceHeight,
        scrollX: geometry.scrollX,
        scrollY: geometry.scrollY,
        pageScale: geometry.pageScale,
      },
      jpeg,
    );
  }

  private sendCached(s: Stream): void {
    const cached = this.cache.get(s.targetId);
    if (!cached || s.stopped) return;
    this.send(s, cached.jpeg, cached.geometry, cached.ts, undefined);
  }

  private chromeAck(s: Stream, ackId: number): void {
    void s.session?.send("Page.screencastFrameAck", { sessionId: ackId }).catch(() => {});
  }

  private remember(targetId: string, frame: CachedFrame): void {
    this.cache.delete(targetId);
    this.cache.set(targetId, frame);
    while (this.cache.size > this.opts.lastFrameCache) {
      const oldest = this.cache.keys().next().value as string;
      this.cache.delete(oldest);
    }
  }

  private ensureWindowTimer(): void {
    if (this.windowTimer || this.opts.windowPollMs <= 0) return;
    this.windowTimer = setInterval(() => void this.checkWindows(), this.opts.windowPollMs);
    this.windowTimer.unref?.();
  }

  /** Reads window state of streamed Spaces (`Browser.getWindowForTarget`, no page effect). */
  async checkWindows(): Promise<void> {
    const spaces = new Set([...this.streams.values()].map((s) => s.spaceId));
    for (const spaceId of spaces) {
      const space = this.deps.registry.get(spaceId);
      const browser = space && this.deps.browser(space.profileId);
      const target = space && frontTarget(space);
      if (!space || !browser || !target) continue;
      try {
        const r = await browser.mux.browserCall("Browser.getWindowForTarget", { targetId: target });
        const min = r?.bounds?.windowState === "minimized";
        if (this.minimized.get(spaceId) !== min) {
          const known = this.minimized.has(spaceId);
          this.minimized.set(spaceId, min);
          if (known || min) this.deps.onWindowState?.(spaceId, min);
        }
      } catch {
        // tab went away; tabsChanged will follow
      }
    }
  }
}

interface ScreencastFrameParams {
  data?: string;
  sessionId?: number;
  metadata?: {
    offsetTop?: number;
    pageScaleFactor?: number;
    deviceWidth?: number;
    deviceHeight?: number;
    scrollOffsetX?: number;
    scrollOffsetY?: number;
    timestamp?: number;
  };
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}
