/**
 * InputHumanizer.
 *
 * The mux hands every SDK `Input.dispatchMouseEvent` / `Input.dispatchKeyEvent`
 * / `Input.insertText` here. Human-paced input: raw CDP input jumps (pressure 0, the
 * pointer teleports, 2–30 ms key gaps, one 600 px wheel tick), which a person watching cannot follow
 * and which pages that expect the usual event order (move, down, up; key timing) may not handle. This
 * turns each command into a paced sequence of ordinary input events while keeping the
 * SDK's meaning (click at the target point):
 *
 * | SDK sent | sent to Chrome |
 * |---|---|
 * | `mouseMoved(x,y)` | quadratic Bézier from the last position (control point ±min(100 px, ¼ of the distance), smoothstep easing), 18–28 points, 8–22 ms apart, ±1 px jitter, last point exact. Same position → once |
 * | `mousePressed` | trajectory first if the pointer is elsewhere; `force: 0.5` |
 * | `mouseReleased` | not before 60–120 ms after the press |
 * | `keyDown`/`keyUp` | down→up of a key 30–90 ms; previous up → next down 50–170 ms |
 * | `insertText` | one character: 50–170 ms after the previous key; several (fill/paste): as is |
 * | `mouseWheel` | 100-unit ticks 30–120 ms apart, ≤ 800 ms per request; sub-100 remainders are carried and flushed when idle |
 *
 * Input is serialized per target and the last pointer position is kept per
 * target. Every command actually sent is appended to the {@link AgentInputLog}
 * (`synthesized: true` for generated intermediates, `false` for the SDK's own
 * command). `WWT_INPUT=direct` turns humanizing off (logging stays).
 *
 * @module
 */

import { inputTraceFromEnv, type InputTrace } from "./trace.js";
import { WWT_INPUT_ENV } from "@wwt/protocol";
import type { AgentInputKind, AgentInputLog, AgentInputRecord, CdpErrorBody } from "@wwt/protocol";

/** Reply of one CDP command (as Chrome sent it, minus id). */
export interface CdpReply {
  /** Result on success. */
  result?: Record<string, unknown>;
  /** Error on failure. */
  error?: CdpErrorBody;
  /** Fail through the client's `sendError` instead of a CDP reply (e.g. user took over mid-gesture). */
  transportError?: { message: string; error_code: string };
}

/** Sends one command to Chrome and resolves with its reply (never rejects for CDP errors). */
export type RawSend = (method: string, params: Record<string, unknown>, sessionId?: string) => Promise<CdpReply>;

/** One input command from an SDK client. */
export interface InputRequest {
  /** `Input.dispatchMouseEvent` | `Input.dispatchKeyEvent` | `Input.insertText`. */
  method: string;
  /** Params as the SDK sent them. */
  params: Record<string, unknown>;
  /** Flatten session the command came on. */
  sessionId?: string;
  /** Target of that session (serialization key, pointer state). */
  targetId: string;
  /**
   * Top-level tab target the session belongs to (differs from `targetId` for
   * OOPIF/worker child sessions). Used for the AgentInputLog record and the
   * `shouldContinue` gate. Default: `targetId`.
   */
  tabTargetId?: string;
}

/** What the mux calls. */
export interface InputDispatcher {
  /** Humanizes and sends one input command; resolves with the reply for the SDK's id. */
  dispatch(request: InputRequest, send: RawSend): Promise<CdpReply>;
  /** `true` while a wheel remainder is waiting to be flushed for `targetId`. */
  hasPending(targetId: string): boolean;
  /** Sends any carried wheel remainder now. */
  flush(targetId: string): Promise<void>;
  /**
   * `true` while `targetId` acks wheel input slowly (a blocking wheel handler; see
   * `HumanizerTiming.wheelSlowAckMs`). The mux then does not hold a measuring command for the
   * remainder: each tick there already waits for its ack, and holding would add the page's block
   * time to an action past its deadline (E2E "auto-scroll past a wheel trap", human). Optional.
   */
  wheelSlow?(targetId: string): boolean;
  /** Forgets a closed target. */
  forget(targetId: string): void;
  /** See {@link InputHumanizer.interrupt}. Optional for other dispatchers. */
  interrupt?(targetId: string): Promise<InterruptResult>;
}

/** `sendError` code of agent input cut by {@link InputHumanizer.interrupt} (co-work: the user started). */
export const INPUT_INTERRUPTED_CODE = "BTWIN_INPUT_INTERRUPTED";
/** Message for that case. */
export const INPUT_INTERRUPTED_MESSAGE = "Agent input was interrupted because the user started using the page";

/** What {@link InputHumanizer.interrupt} released. */
export interface InterruptResult {
  /** Mouse buttons that were held and got a `mouseReleased`. */
  buttons: string[];
  /** Keys (`key` values) that were held and got a `keyUp`. */
  keys: string[];
}

/** `sendError` code when the gate stops a gesture. */
export const USER_CONTROL_CODE = "BTWIN_TASK_SPACE_USER_IN_CONTROL";
/** Message for that case. */
export const USER_CONTROL_MESSAGE = "Task space is under user control";

/**
 * Whether a wheel step `(dx, dy)` ends the SDK motion `m`: the SDK's eased motion is symmetric,
 * so its last step equals its first (within float error).
 */
export function sdkMotionEnds(m: { fx: number; fy: number; n: number }, dx: number, dy: number): boolean {
  if (m.n < 2) return false;
  const close = (a: number, b: number) => Math.abs(a - b) <= 1e-6 * Math.max(1, Math.abs(a), Math.abs(b));
  return close(dx, m.fx) && close(dy, m.fy);
}

/** Methods the humanizer handles. */
export const HUMANIZED_METHODS: ReadonlySet<string> = new Set([
  "Input.dispatchMouseEvent",
  "Input.dispatchKeyEvent",
  "Input.insertText",
]);

/** Inclusive range in ms or px. */
export type Range = readonly [number, number];

/** Tunables. */
export interface HumanizerTiming {
  /** Points of a trajectory. */
  movePoints: Range;
  /**
   * Minimum duration of a full trajectory, first point to last (ms). Keeps ≥ 15 page mousemoves after Chrome's per-frame coalescing
   * (pages that track the pointer see a continuous move). 300 ms ≈ 18 frames at 60 Hz.
   */
  minMoveMs: number;
  /** Gap between trajectory points (ms). */
  moveGapMs: Range;
  /** Max offset of the Bézier control point from the midpoint (px, each axis). */
  controlOffsetPx: number;
  /**
   * The same, per px of the move's length: short moves are nearly straight (a hand does not swing wide to reach a
   * menu item 30 px below), so the path stays inside a narrow hover menu. The smaller of the two applies.
   */
  controlOffsetPerPx: number;
  /** Jitter of intermediate points (px, each axis). */
  jitterPx: number;
  /** Pointer `force` on press and pressed moves. */
  force: number;
  /** Press → release (ms). */
  pressMs: Range;
  /** Release → next press, e.g. double click (ms). Assumption. */
  repressMs: Range;
  /** Key down → up of the same key (ms). */
  keyHoldMs: Range;
  /** Previous key up → next key down (ms). */
  keyGapMs: Range;
  /** Down → down while a key is held (modifier chords, ms). Assumption. */
  chordGapMs: Range;
  /** Up → up of a chord (ms). Assumption. */
  releaseGapMs: Range;
  /** Wheel tick size (px). */
  wheelStep: number;
  /**
   * Gap between wheel ticks inside one SDK scroll motion (ms). Assumption, not
   * measured: a quickly spun wheel produces notches ~10–30 ms apart (D-INPUT);
   * compare with a real Mac baseline and adjust.
   */
  wheelBurstGapMs: Range;
  /** A wheel request that starts within this many ms of the previous one continues the motion. */
  wheelBurstWindowMs: number;
  /** Gap before the first tick of a new scroll motion (ms). */
  wheelGapMs: Range;
  /** Upper bound of one wheel request (ms). */
  wheelBudgetMs: number;
  /** Max ticks per wheel request (keeps worst case under the budget). */
  wheelMaxTicks: number;
  /**
   * Inside a scroll motion (not its first tick), send each SDK wheel step as ONE
   * event whose delta is the whole multiple of `wheelStep` (200, 300 …, like a
   * fast multi-notch spin) instead of 100-unit ticks. Off by default: the tick
   * size 100 is deliberate; this is for measurement.
   */
  wheelCoalesce: boolean;
  /**
   * `wheelMode: 'jump'` only: inside a scroll motion (not its first request), a request whose
   * pending vertical delta is at least this many px is "jumped" (see {@link WheelMode}).
   */
  wheelJumpMinPx: number;
  /** `wheelMode: 'jump'` only: 100-unit wheel ticks still sent for each jumped request (≥ 1). */
  wheelJumpTailTicks: number;
  /**
   * `wheelMode: 'fast'` only: gap between 100-unit ticks inside a scroll motion (ms). It ramps
   * from the upper to the lower bound over the first {@link HumanizerTiming.wheelFastRampTicks}
   * ticks of the motion (acceleration) and back up for a request's last two ticks (easing out),
   * with ±1.5 ms jitter. Not measured: a public user report gives ~125 wheel events/s (≈ 8 ms)
   * for a free-spinning MX Master 3S wheel; the maker advertises "1,000 lines per second".
   */
  wheelFastGapMs: Range;
  /** `wheelMode: 'fast'` only: ticks over which the gap ramps down. */
  wheelFastRampTicks: number;
  /**
   * `wheelMode: 'jump' | 'fast'` only: a wheel request at the same pointer point within this
   * many ms of the previous one continues the scroll motion (the SDK re-measures between
   * scroll-into-view steps, often past `wheelBurstWindowMs`). Bounded in time so a separate
   * `page.mouse.wheel` later at the same spot is not treated as part of an auto-scroll.
   */
  wheelMotionWindowMs: number;
  /**
   * Gap between wheel ticks that stay on the same pointer point after the first
   * notch (SDK scroll-into-view). Kept short so a tall page's pre-click scroll
   * fits inside `page.waitForEvent("popup")`'s 3 s budget.
   */
  wheelSamePointGapMs: Range;
  /** Trajectory points when the wheel position moved. */
  wheelMovePoints: Range;
  /** Idle time before a carried wheel remainder is flushed (ms). */
  wheelFlushMs: number;
  /**
   * Longest wait for the last trajectory point's Chrome ack before the move is
   * reported done (ms). Intermediate points are not awaited (pipe order); a
   * stalled renderer (new popup) must not delay the following press past SDK
   * popup waiters.
   */
  moveAckWaitMs: number;
  /** Longest time one request blocks later input on the same target (ms). */
  queueHoldMs: number;
  /** Poll interval while a `shouldPause` hook holds the agent's input (ms). */
  pausePollMs: number;
  /**
   * Wheel backpressure: ticks are not awaited one by one, but at most this many may be
   * waiting for Chrome's ack; the next tick waits for the oldest. Keeps a page whose wheel handler
   * blocks from collecting a backlog that runs past SDK deadlines (E2E "auto-scroll past a wheel trap").
   */
  wheelMaxInflight: number;
  /**
   * A wheel ack slower than this (or an unacked tick older than this) marks the page as slow
   * (blocking wheel handler): then only one tick is in flight and each wheel request waits for its
   * last tick before returning, as before, so no backlog outlives the SDK step (ms).
   */
  wheelSlowAckMs: number;
  /**
   * Slow frames are not a blocking handler. When a tick has waited past `wheelSlowAckMs`, the
   * humanizer asks the page's isolated world for `0` once. A blocking wheel handler holds the page's main thread, so
   * that answer waits behind it (E2E wheel trap: up to 400 ms). A page whose frames are slow (a busy GPU: the rich
   * page layer on an integrated-GPU laptop acked ticks in ~250 ms with the main thread free) answers at once. An
   * answer within this many ms, while that tick is still unacked, marks the page "frame-slow" (ms; 0 = no probe).
   */
  wheelProbeFastMs: number;
  /** How long a frame-slow verdict holds at most (it also ends with the wheel gesture) (ms). */
  wheelFrameSlowMs: number;
  /** Upper bound of the backpressure wait within one wheel request (ms). */
  wheelStallWaitMs: number;
  /**
   * Each wheel request waits for its last tick's ack (capped by `wheelStallWaitMs`), as before.
   * Off by default: on ordinary pages it adds an ack (~30 ms) to every SDK scroll step,
   * enough for a long scroll-into-view to miss the 3 s popup waiter (E2E "popup waiter",
   * "action motion tolerance"). A slow page gets it anyway (see `wheelSlowAckMs`).
   */
  wheelAwaitLast: boolean;
  /**
   * `wheelAwaitLast` for `WWT_WHEEL_MODE=fast` only (default on). Fast passes the iframe that
   * absorbs ticks quickly, so the ~30 ms ack per request fits the 3 s budgets; measured E2E on
   * integ/cloud-15 + fast: 76 and 77 / 80 with it, 76 and 75 without ("page.mouse.wheel scrolls the
   * inner container under the current pointer" failed 2/2 without).
   */
  wheelAwaitLastFast: boolean;
  /**
   * `WWT_WHEEL_MODE=human` (default on): each wheel request waits for its last tick's ack —
   * fully at the start and the end of an SDK wheel motion ({@link sdkMotionEnds}: the SDK's
   * smoothstep is symmetric, so the last step equals the first; `page.mouse.wheel(0, 300)` is
   * 47, 103, 103, 47), and at most {@link HumanizerTiming.wheelHumanStepAckMs} on the steps between.
   * Without any wait, macOS Chrome 158 "page.mouse.wheel scrolls the inner container under the
   * current pointer" failed 3/3 E2E; waiting only at motion ends still failed 3/6; a full wait on
   * every step (`f87c242`) passed on macOS but made scroll-before-click miss the 3 s popup waiter
   * on Linux (BUG-33: slow acks summed over every step).
   */
  wheelAwaitLastHuman: boolean;
  /**
   * Cap of the ack wait on a human mid-motion wheel step (ms; see `wheelAwaitLastHuman`). 20: Linux CfT 158 human
   * E2E missed the popup waiter 3/3 at 40 and passed at 20; macOS Chrome 158 wheel-inner passed 10/10 at 20 (acks ~10 ms).
   */
  wheelHumanStepAckMs: number;
  /**
   * Scroll the top document when the SDK sends a click point outside the viewport and shift that
   * point (see `InputHumanizer.intoView`; default on). `false` = send the point as it is.
   */
  offViewScroll: boolean;
  /** SDK wheel at a viewport-edge point → wheel at a plain document point instead (see `plainWheelPoint`; default on). */
  wheelPlainPoint: boolean;
}

/** Defaults. */
export const DEFAULT_HUMANIZER_TIMING: Readonly<HumanizerTiming> = Object.freeze<HumanizerTiming>({
  movePoints: [18, 28],
  moveGapMs: [8, 22],
  minMoveMs: 300,
  controlOffsetPx: 100,
  controlOffsetPerPx: 0.25,
  jitterPx: 1,
  force: 0.5,
  pressMs: [60, 120],
  repressMs: [50, 120],
  keyHoldMs: [30, 90],
  keyGapMs: [50, 170],
  chordGapMs: [20, 60],
  releaseGapMs: [15, 45],
  wheelStep: 100,
  wheelGapMs: [30, 120],
  wheelBurstGapMs: [16, 40],
  wheelBurstWindowMs: 60,
  wheelBudgetMs: 800,
  wheelMaxTicks: 6,
  wheelCoalesce: false,
  wheelJumpMinPx: 300,
  wheelJumpTailTicks: 1,
  wheelFastGapMs: [8, 16],
  wheelFastRampTicks: 8,
  wheelMotionWindowMs: 300,
  wheelSamePointGapMs: [0, 8],
  wheelMovePoints: [6, 10],
  wheelFlushMs: 150,
  queueHoldMs: 2000,
  pausePollMs: 50,
  // Measured on integ/cloud-15 (Linux, Chrome 158; SDK scroll-into-view sends a wheel request
  // about every 9 ms). Ordinary pages ack a tick in ~5–36 ms, so two in flight rarely wait (E2E
  // popup waiter and action motion tolerance keep their speed); a page whose wheel handler
  // blocks holds at most two ticks before the 60 ms age marks it slow, then one, and each request
  // waits for its last tick (E2E wheel trap: reported and real duration within 500 ms). Awaiting
  // every request's last tick (wheelAwaitLast) passed the wheel trap but failed those two.
  wheelMaxInflight: 2,
  // 150, not 60 (measured on a Windows 11 PC with two displays): there an ordinary page acks a wheel tick in 56-71 ms
  // (p50-p90; max 115), so 60 marked every page slow, ticks went out one at a time (44 ticks of a 4078 px
  // scroll-into-view: 2.6 s) and clicks and fills far down a page ran out of the SDK's 3 s action timeout ("element is
  // not visible in the viewport"). A blocking wheel handler (E2E wheel trap: 400 ms each) is still
  // far above it; it holds at most wheelMaxInflight ticks before it is marked.
  wheelSlowAckMs: 150,
  // On a laptop (integrated graphics, one 60 Hz display, on battery): with the rich page layer every tick
  // acked in ~250 ms (quiet 30 ms, raw Chrome 13 ms) while isolated-world evals answered in ~15 ms. 100 ms (60 missed a
  // 72 ms answer on a busy page) keeps the wheel trap's 400 ms handler out: its probe, sent once a tick is 150 ms overdue, waits ~250 ms.
  wheelProbeFastMs: 100,
  wheelFrameSlowMs: 3000,
  wheelStallWaitMs: 1000,
  wheelAwaitLast: false,
  wheelAwaitLastFast: true,
  wheelAwaitLastHuman: true,
  wheelHumanStepAckMs: 20,
  offViewScroll: true,
  wheelPlainPoint: true,
  moveAckWaitMs: 300,
});

/**
 * How SDK scroll motions are sent. `human` (default): 100-unit wheel ticks for everything.
 * `jump` (wheelCoalesce option (c)): the first request of a motion and any
 * request under {@link HumanizerTiming.wheelJumpMinPx} stay 100-unit ticks; a larger request
 * inside a motion sends {@link HumanizerTiming.wheelJumpTailTicks} tick(s) of 100 and moves
 * the rest by setting the scroll position from an isolated world (no wheel event for that part).
 * The scroller is the scrollable element under the pointer, skipping iframes (a scrollable
 * iframe under the pointer otherwise swallows small ticks first: Chrome's normal behaviour).
 * Single wheel requests (`page.mouse.wheel`) are unchanged.
 * `fast` (option (d)): like a free-spinning ("hyper-scroll") wheel: inside a motion, every
 * request is sent in full as 100-unit ticks {@link HumanizerTiming.wheelFastGapMs} apart
 * (accelerating), so every scroll is a wheel scroll. The first request of a motion is unchanged.
 */
export type WheelMode = "human" | "jump" | "fast";

/** Environment variable selecting the {@link WheelMode} (`human` | `jump` | `fast`; default `fast`). */
export const WWT_WHEEL_MODE_ENV = "WWT_WHEEL_MODE";

/** Parses {@link WWT_WHEEL_MODE_ENV}; anything but `human` or `jump` is `fast` (default: it passed the macOS end-to-end run more reliably than `human`). */
export function wheelModeFromEnv(env: Readonly<Record<string, string | undefined>> = process.env): WheelMode {
  const v = env[WWT_WHEEL_MODE_ENV];
  return v === "jump" || v === "human" ? v : "fast";
}

/**
 * Scrolls by `dy` px the first scrollable ancestor of the element at (x, y) that is not an
 * iframe, else the document; returns the px actually moved. Runs in an isolated world.
 */
const JUMP_FN = `(x, y, dy) => {
  let el = document.elementFromPoint(x, y);
  while (el && el !== document.documentElement && el !== document.body) {
    if (el.tagName !== "IFRAME" && el.tagName !== "FRAME") {
      const oy = getComputedStyle(el).overflowY;
      if ((oy === "auto" || oy === "scroll" || oy === "overlay") && el.scrollHeight > el.clientHeight + 1) {
        const b = el.scrollTop;
        el.scrollTop = b + dy;
        if (el.scrollTop !== b) return el.scrollTop - b;
      }
    }
    el = el.parentElement;
  }
  const se = document.scrollingElement || document.documentElement;
  const b = se.scrollTop;
  se.scrollTop = b + dy;
  return se.scrollTop - b;
}`;

/**
 * Isolated-world check of a pointer point in the top document (seen on Windows):
 * inside the viewport → `{ inside: true }`; otherwise how far the document must scroll (`need`,
 * so the point lands 40 % / 60 % down the viewport), the current `scrollY`, and a wheel point
 * (`wx`, `wy`) whose hit chain reaches the document without an iframe or a nested scroller.
 */
const OFFVIEW_FN = `(x, y) => {
  const vw = innerWidth, vh = innerHeight;
  if (x >= 0 && y >= 0 && x < vw && y < vh) return { inside: true };
  const need = y < 0 ? Math.round(y - vh * 0.4) : y >= vh ? Math.round(y - vh * 0.6) : 0;
  const se = document.scrollingElement || document.documentElement;
  const plain = (px, py) => {
    let el = document.elementFromPoint(px, py);
    if (!el) return false;
    for (; el && el !== se && el !== document.body && el !== document.documentElement; el = el.parentElement) {
      if (el.tagName === "IFRAME" || el.tagName === "FRAME" || el.tagName === "EMBED" || el.tagName === "OBJECT") return false;
      const st = getComputedStyle(el);
      if (/(auto|scroll|overlay)/.test(st.overflowY + st.overflowX) && (el.scrollHeight > el.clientHeight + 1 || el.scrollWidth > el.clientWidth + 1)) return false;
    }
    return true;
  };
  let wx, wy;
  const cx = Math.min(Math.max(x, 8), vw - 8);
  search: for (const fy of [0.5, 0.35, 0.65, 0.2, 0.8, 0.1, 0.9]) {
    for (const fx of [cx / vw, 0.5, 0.75, 0.9, 0.25, 0.1]) {
      const px = Math.round(vw * fx), py = Math.round(vh * fy);
      if (plain(px, py)) { wx = px; wy = py; break search; }
    }
  }
  return { inside: false, need, sy: se.scrollTop, sx: se.scrollLeft, wx, wy };
}`;

/**
 * Isolated-world wheel point for an SDK scroll request at (x, y) (`wheelPlainPoint`):
 * `{ vw, vh }` always; when (x, y) lies on the viewport edge — the SDK clamps an off-screen target's
 * point there and asks the document to scroll — also `{ px, py }`: a point near it whose hit chain
 * reaches the document without a nested scroller or an iframe (which would take the ticks first).
 */
const PLAIN_POINT_FN = `(x, y) => {
  const vw = innerWidth, vh = innerHeight;
  const edge = x <= 0.5 || y <= 0.5 || x >= vw - 1.5 || y >= vh - 1.5;
  if (!edge) return { vw, vh };
  const se = document.scrollingElement || document.documentElement;
  const plain = (px, py) => {
    let el = document.elementFromPoint(px, py);
    if (!el) return false;
    for (; el && el !== se && el !== document.body && el !== document.documentElement; el = el.parentElement) {
      if (el.tagName === "IFRAME" || el.tagName === "FRAME" || el.tagName === "EMBED" || el.tagName === "OBJECT") return false;
      const st = getComputedStyle(el);
      if (/(auto|scroll|overlay)/.test(st.overflowY + st.overflowX) && (el.scrollHeight > el.clientHeight + 1 || el.scrollWidth > el.clientWidth + 1)) return false;
    }
    return true;
  };
  const near = (v, max) => Math.min(Math.max(v, 8), max - 8);
  const ys = y >= vh - 1.5 ? [0.85, 0.75, 0.65, 0.55, 0.45] : y <= 0.5 ? [0.15, 0.25, 0.35, 0.45, 0.55] : [near(y, vh) / vh, 0.5, 0.3, 0.7];
  // Columns the scroll will carry an iframe or a scroll box through (anywhere in the document, not
  // only under the point now): ticks there are taken by it as it slides under the pointer.
  const blocked = [];
  const add = (el) => { const r = el.getBoundingClientRect(); if (r.width > 0 && r.height > 0) blocked.push([r.left - 8, r.right + 8]); };
  for (const el of document.querySelectorAll("iframe, frame, embed, object")) add(el);
  const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_ELEMENT);
  for (let el = walker.nextNode(), n = 0; el && n < 5000; el = walker.nextNode(), n++) {
    if (el.scrollHeight > el.clientHeight + 1 || el.scrollWidth > el.clientWidth + 1) {
      const st = getComputedStyle(el);
      if (/(auto|scroll|overlay)/.test(st.overflowY + st.overflowX)) add(el);
    }
  }
  const free = (px) => !blocked.some(([a, b]) => px >= a && px <= b);
  const xs = [near(x, vw), vw * 0.5, vw * 0.7, vw * 0.85, vw * 0.3, vw * 0.15];
  // Also the middle of every gap between blocked columns, nearest to x first.
  const edges = [...blocked.flat(), 0, vw].map((v) => Math.min(Math.max(v, 0), vw)).sort((a, b) => a - b);
  for (let i = 0; i + 1 < edges.length; i++) if (edges[i + 1] - edges[i] > 24) xs.push((edges[i] + edges[i + 1]) / 2);
  const ordered = [...xs.filter(free).sort((a, b) => Math.abs(a - x) - Math.abs(b - x)), ...xs];
  for (const fy of ys) for (const fx of ordered) {
    const px = Math.round(near(fx, vw)), py = Math.round(vh * fy);
    if (plain(px, py)) return { vw, vh, px, py, column: free(px) };
  }
  return { vw, vh };
}`;

/**
 * Trace only (`WWT_INPUT_TRACE`): document scroll and what is under (x, y) — the hit element and the
 * scroll containers above it (`tag#id.class`, scroll top / range) — from the isolated world.
 */
const WHEEL_TRACE_FN = `(x, y) => {
  const se = document.scrollingElement || document.documentElement;
  const name = (el) => el ? (el.tagName || "?").toLowerCase() + (el.id ? "#" + el.id : "") + (typeof el.className === "string" && el.className ? "." + el.className.trim().split(/\\s+/).slice(0, 2).join(".") : "") : null;
  const out = { sy: Math.round(se.scrollTop), max: Math.round(se.scrollHeight - se.clientHeight), vh: innerHeight };
  if (x === null) return out;
  let el = document.elementFromPoint(x, y);
  out.hit = name(el);
  const chain = [];
  for (; el && el !== se && el !== document.body && el !== document.documentElement; el = el.parentElement) {
    const st = getComputedStyle(el);
    if (/(auto|scroll|overlay)/.test(st.overflowY + st.overflowX) && el.scrollHeight > el.clientHeight + 1) chain.push(name(el) + ":" + Math.round(el.scrollTop) + "/" + Math.round(el.scrollHeight - el.clientHeight));
    if (st.position === "fixed") chain.push(name(el) + ":fixed");
  }
  out.chain = chain;
  return out;
}`;

/** Isolated-world scroll position of the top document; with `dy`, scrolls it first (fallback). */
const DOC_SCROLL_FN = `(dy) => {
  const se = document.scrollingElement || document.documentElement;
  if (dy) se.scrollTop = se.scrollTop + dy;
  return se.scrollTop;
}`;

/** Time source (injectable for tests). */
export interface InputClock {
  /** Epoch ms. */
  now(): number;
  /** Waits `ms`. */
  sleep(ms: number): Promise<void>;
}

/** Timer slack: the OS timer may fire this late (Windows default tick ≈ 15.6 ms). */
const TIMER_SLACK_MS = 16;

/**
 * Sleeps `ms` precisely: a timer for all but the last {@link TIMER_SLACK_MS},
 * then yields with `setImmediate` until the deadline. Coarse timers otherwise
 * stretch every 8–22 ms gap (measured on Windows: click +732 ms instead of ≈ +430 ms).
 */
function preciseSleep(ms: number): Promise<void> {
  const end = performance.now() + ms;
  return new Promise((resolve) => {
    const spin = () => (performance.now() >= end ? resolve() : setImmediate(spin));
    if (ms > TIMER_SLACK_MS) setTimeout(spin, ms - TIMER_SLACK_MS);
    else spin();
  });
}

/** Real clock. */
export const systemClock: InputClock = {
  now: () => Date.now(),
  sleep: preciseSleep,
};

/** Options of {@link InputHumanizer}. */
export interface InputHumanizerOptions {
  /** Where every sent input is recorded. */
  log: AgentInputLog;
  /** `direct` disables humanizing. Default: `process.env.WWT_INPUT`. */
  mode?: "human" | "direct";
  /** See {@link WheelMode}. Default: `process.env.WWT_WHEEL_MODE` (else `human`). */
  wheelMode?: WheelMode;
  /** Timing overrides. */
  timing?: Partial<HumanizerTiming>;
  /** Clock. */
  clock?: InputClock;
  /** RNG in [0,1). */
  random?: () => number;
  /** Input trace (`WWT_INPUT_TRACE`): each wheel request with the page's scroll before/after. Default from the environment. */
  trace?: InputTrace;
  /** Timer for the wheel idle flush (tests pass a no-op and call `flush`). */
  setTimer?: (fn: () => void, ms: number) => { cancel(): void };
  /**
   * Checked before every piece is sent (`isAgentInControl`). `false`
   * stops the gesture; the SDK request fails with `sendError(BTWIN_TASK_SPACE_USER_IN_CONTROL)`.
   * Can also be set later with {@link InputHumanizer.setShouldContinue}.
   */
  shouldContinue?: (targetId: string) => boolean;
  /** See {@link InputHumanizer.setShouldPause}. */
  shouldPause?: (targetId: string) => boolean;
}

interface Point {
  x: number;
  y: number;
}

interface TargetState {
  queue: Promise<unknown>;
  /** Tab target for logging and the gate. */
  tabTargetId?: string;
  sessionId?: string;
  send?: RawSend;
  pos?: Point;
  /** Last pointer position actually sent to Chrome (not just planned). */
  sentPos?: Point;
  /** Send time of the last command (gaps are measured send-to-send, as the page sees them). */
  lastSentAt: number;
  lastMouseAt: number;
  releaseNotBefore: number;
  lastReleaseAt: number;
  lastKeyDownAt: number;
  lastKeyUpAt: number;
  lastKeyKind?: "down" | "up";
  keyDownAt: Map<string, number>;
  /** Interrupt generation: bumped by `interrupt()`; a request runs with the value it was queued under. */
  epoch: number;
  /** Generation of the request now running. */
  runEpoch: number;
  /** Buttons pressed by the agent and not yet released. */
  heldButtons: Set<string>;
  /** Keys down by the agent and not yet up (params of the keyDown, for the release). */
  heldKeys: Map<string, Record<string, unknown>>;
  carryX: number;
  carryY: number;
  wheelAt?: { x: number; y: number; modifiers: unknown };
  lastWheelAt: number;
  /** When the previous wheel request finished (burst detection). */
  lastWheelReqEndAt: number;
  wheelTimer?: { cancel(): void };
  /** Isolated world used by `wheelMode: 'jump'` (recreated after a navigation). */
  jumpContextId?: number;
  /**
   * A pointer point the SDK sent outside the viewport, the document scroll done for it, and the
   * shift applied to that point's events (move, press, release) until `until`.
   */
  offView?: { x: number; y: number; dx: number; dy: number; until: number };
  /** SDK wheel point on the viewport edge → plain point used instead, while the SDK keeps sending it. */
  wheelRemap?: { x: number; y: number; to: Point; until: number };
  /** Viewport size last read from the page (CSS px). */
  viewportSeen?: { w: number; h: number; at: number };
  /** `wheelMode: 'fast'`: ticks sent so far in the current motion (acceleration ramp). */
  burstTicks: number;
  /** The SDK wheel motion in progress: its first step's deltas and steps seen (see {@link sdkMotionEnds}). */
  sdkMotion?: { fx: number; fy: number; n: number };
  /** Wheel ticks sent but not yet acked by Chrome (send time, settle promise). */
  wheelUnacked: Set<{ at: number; done: Promise<unknown> }>;
  /** The last wheel ack was slow (blocking wheel handler on the page). */
  wheelAckSlow: boolean;
  /** Until when slow acks on this page count as slow frames, not a blocking handler (see `wheelProbeFastMs`). */
  wheelFrameSlowUntil: number;
  /** A main-thread probe is out (see `wheelProbeFastMs`). */
  wheelProbing: boolean;
  /** No new probe before this (after an answer that was not fast). */
  wheelProbeNotBefore: number;
  /** Trace only: how the last wheel request waited for its last tick (slow page, motion end, mid-step, none). */
  wheelLastWait?: string;
  /** Trace only: px the last wheel request moved without wheel events (wheelMode jump). */
  wheelLastJump?: number;
  wheelLastWhy?: string;
}

const BUTTON_BITS: Record<string, number> = { left: 1, right: 2, middle: 4, back: 8, forward: 16 };

function dist(a: Point, b: Point): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

/**
 * Humanizer. One instance per mux (Chrome connection); state is per target.
 */
export class InputHumanizer implements InputDispatcher {
  /** Effective mode. */
  readonly mode: "human" | "direct";
  /** Effective wheel mode. */
  readonly wheelMode: WheelMode;
  /** Effective timing. */
  readonly timing: HumanizerTiming;
  private readonly log: AgentInputLog;
  private readonly trace?: InputTrace;
  private readonly clock: InputClock;
  private readonly random: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => { cancel(): void };
  private readonly targets = new Map<string, TargetState>();
  private shouldContinue?: (targetId: string) => boolean;
  private shouldPause?: (targetId: string) => boolean;

  /**
   * Sets (or clears) the per-piece pause hook (co-work, `WWT_COWORK=1`): checked with the tab
   * target id before every piece except releases; while it returns `true` the piece waits
   * (polling every `pausePollMs`, no error, the SDK request stays pending) and then goes on with
   * the rest of the gesture. A take-over (`shouldContinue` false) or {@link interrupt} during the
   * wait still stops the request. Default: none (no pauses).
   */
  setShouldPause(fn: ((targetId: string) => boolean) | undefined): void {
    this.shouldPause = fn;
  }

  /** Sets (or clears) the per-piece gate (see {@link InputHumanizerOptions.shouldContinue}). */
  setShouldContinue(fn: ((targetId: string) => boolean) | undefined): void {
    this.shouldContinue = fn;
  }

  constructor(options: InputHumanizerOptions) {
    this.log = options.log;
    this.mode = options.mode ?? (process.env[WWT_INPUT_ENV] === "direct" ? "direct" : "human");
    this.wheelMode = options.wheelMode ?? wheelModeFromEnv();
    this.timing = { ...DEFAULT_HUMANIZER_TIMING, ...timingFromEnv(), ...(options.timing ?? {}) };
    this.clock = options.clock ?? systemClock;
    this.trace = options.trace ?? inputTraceFromEnv();
    this.random = options.random ?? Math.random;
    this.shouldContinue = options.shouldContinue;
    this.shouldPause = options.shouldPause;
    this.setTimer =
      options.setTimer ??
      ((fn, ms) => {
        const t = setTimeout(fn, ms);
        t.unref?.();
        return { cancel: () => clearTimeout(t) };
      });
  }

  /** Last pointer position the page saw for `targetId` (CSS px), if any. */
  lastPosition(targetId: string): Point | undefined {
    const p = this.targets.get(targetId)?.pos;
    return p ? { ...p } : undefined;
  }

  dispatch(request: InputRequest, send: RawSend): Promise<CdpReply> {
    const st = this.state(request.targetId);
    st.sessionId = request.sessionId;
    st.tabTargetId = request.tabTargetId ?? request.targetId;
    st.send = send;
    const epoch = st.epoch;
    return this.enqueue(st, () => {
      st.runEpoch = epoch;
      return this.run(st, request, send);
    });
  }

  /**
   * Stops the agent input of a target now (co-work, `WWT_COWORK=1`: the user started using the
   * page). Every request queued before this call fails with {@link INPUT_INTERRUPTED_CODE} at
   * its next piece (pieces already sent stay sent; releases are never cut), pending wheel deltas
   * are dropped, and once those requests have stopped, any button or key the agent still holds is
   * released where the pointer is. Requests sent after this call run normally. Resolves with what
   * was released. Same release path as a take-over; the default modes never call it.
   */
  interrupt(targetId: string): Promise<InterruptResult> {
    const st = this.targets.get(targetId);
    if (!st) return Promise.resolve({ buttons: [], keys: [] });
    st.epoch++;
    st.carryX = 0;
    st.carryY = 0;
    st.wheelTimer?.cancel();
    st.wheelTimer = undefined;
    return this.enqueue(st, async () => {
      const out: InterruptResult = { buttons: [], keys: [] };
      if (!st.send) return out;
      const where = st.sentPos ?? st.pos;
      for (const button of [...st.heldButtons]) {
        if (!where) break;
        const params = { type: "mouseReleased", x: where.x, y: where.y, button, buttons: 0, clickCount: 1 };
        await this.sendLogged(targetId, st.send, st.sessionId, "Input.dispatchMouseEvent", params, true, true);
        st.heldButtons.delete(button);
        st.lastMouseAt = st.lastSentAt;
        st.lastReleaseAt = st.lastSentAt;
        out.buttons.push(button);
      }
      for (const [id, down] of [...st.heldKeys]) {
        const up: Record<string, unknown> = { type: "keyUp" };
        for (const k of ["key", "code", "windowsVirtualKeyCode", "nativeVirtualKeyCode", "modifiers", "location"]) if (down[k] !== undefined) up[k] = down[k];
        await this.sendLogged(targetId, st.send, st.sessionId, "Input.dispatchKeyEvent", up, true, true);
        st.heldKeys.delete(id);
        st.keyDownAt.delete(id);
        st.lastKeyUpAt = st.lastSentAt;
        st.lastKeyKind = "up";
        out.keys.push(String(down.key ?? id));
      }
      return out;
    });
  }

  hasPending(targetId: string): boolean {
    const st = this.targets.get(targetId);
    return !!st && (st.carryX !== 0 || st.carryY !== 0);
  }

  wheelSlow(targetId: string): boolean {
    const st = this.targets.get(targetId);
    if (!st) return false;
    if (st.wheelAckSlow) return true;
    for (const u of st.wheelUnacked) if (this.clock.now() - u.at > this.timing.wheelSlowAckMs) return true;
    return false;
  }

  flush(targetId: string): Promise<void> {
    const st = this.targets.get(targetId);
    if (!st || !this.hasPending(targetId)) return Promise.resolve();
    return this.enqueue(st, async () => {
      await this.flushWheel(st, targetId);
    });
  }

  forget(targetId: string): void {
    const st = this.targets.get(targetId);
    st?.wheelTimer?.cancel();
    this.targets.delete(targetId);
  }

  // ---------------------------------------------------------------- internals

  private state(targetId: string): TargetState {
    let st = this.targets.get(targetId);
    if (!st) {
      st = {
        queue: Promise.resolve(),
        lastSentAt: 0,
        lastMouseAt: 0,
        releaseNotBefore: 0,
        lastReleaseAt: 0,
        lastKeyDownAt: 0,
        lastKeyUpAt: 0,
        keyDownAt: new Map(),
        epoch: 0,
        runEpoch: 0,
        heldButtons: new Set(),
        heldKeys: new Map(),
        carryX: 0,
        carryY: 0,
        lastWheelAt: 0,
        lastWheelReqEndAt: 0,
        burstTicks: 0,
        wheelUnacked: new Set(),
        wheelAckSlow: false,
        wheelFrameSlowUntil: 0,
        wheelProbing: false,
        wheelProbeNotBefore: 0,
      };
      this.targets.set(targetId, st);
    }
    return st;
  }

  /**
   * Serializes input per target. A request holds the queue until it finishes or
   * for at most `queueHoldMs`: its pieces are all sent well within that (≤ ~1 s);
   * what can last longer is waiting for Chrome's ack (blocked by a dialog, a busy
   * renderer, a new window), and that must not stall later input.
   */
  private enqueue<T>(st: TargetState, fn: () => Promise<T>): Promise<T> {
    const next = st.queue.then(fn, fn);
    const hold = this.timing.queueHoldMs;
    st.queue = Promise.race([next.catch(() => undefined), new Promise<void>((r) => setTimeout(r, hold).unref?.())]);
    return next;
  }

  private rand([lo, hi]: Range): number {
    return lo + this.random() * (hi - lo);
  }

  private randInt([lo, hi]: Range): number {
    return Math.floor(lo + this.random() * (hi - lo + 1));
  }

  private async waitUntil(deadline: number): Promise<void> {
    const ms = deadline - this.clock.now();
    if (ms > 0) await this.clock.sleep(ms);
  }

  private async sendLogged(
    targetId: string,
    send: RawSend,
    sessionId: string | undefined,
    method: string,
    params: Record<string, unknown>,
    synthesized: boolean,
    ungated = false,
  ): Promise<CdpReply> {
    const tabTargetId = this.targets.get(targetId)?.tabTargetId ?? targetId;
    // Releases are never gated: the ownership ledger already counted them as sent,
    // so dropping one at a take-over would leave a key or button pressed.
    const gst = this.targets.get(targetId);
    // Co-work pause: hold this piece while the user is using the page (never a release).
    if (!ungated && this.shouldPause) {
      while (this.shouldPause(tabTargetId)) {
        if (gst && gst.runEpoch !== gst.epoch) break;
        if (this.shouldContinue && !this.shouldContinue(tabTargetId)) break;
        await this.clock.sleep(this.timing.pausePollMs);
      }
    }
    if (!ungated && gst && gst.runEpoch !== gst.epoch) {
      // interrupt(): this request was queued before it; stop here, drop carried wheel deltas.
      gst.carryX = 0;
      gst.carryY = 0;
      gst.wheelTimer?.cancel();
      gst.wheelTimer = undefined;
      return { error: { code: -32000, message: INPUT_INTERRUPTED_MESSAGE }, transportError: { message: INPUT_INTERRUPTED_MESSAGE, error_code: INPUT_INTERRUPTED_CODE } };
    }
    if (!ungated && this.shouldContinue && !this.shouldContinue(tabTargetId)) {
      // The user took over between pieces: stop here, drop carried wheel deltas.
      const st = this.targets.get(targetId);
      if (st) {
        st.carryX = 0;
        st.carryY = 0;
        st.wheelTimer?.cancel();
        st.wheelTimer = undefined;
      }
      return { error: { code: -32000, message: USER_CONTROL_MESSAGE }, transportError: { message: USER_CONTROL_MESSAGE, error_code: USER_CONTROL_CODE } };
    }
    const record: AgentInputRecord = {
      targetId: tabTargetId,
      kind: kindOf(method, params),
      type: method === "Input.insertText" ? "insertText" : String(params.type ?? ""),
      sentAt: this.clock.now(),
      synthesized,
    };
    this.state(targetId).lastSentAt = record.sentAt;
    const x = num(params.x);
    const y = num(params.y);
    if (x !== undefined) record.x = x;
    if (y !== undefined) record.y = y;
    if (method === "Input.dispatchMouseEvent" && x !== undefined && y !== undefined) this.state(targetId).sentPos = { x, y };
    if (typeof params.key === "string") record.key = params.key;
    if (typeof params.code === "string") record.code = params.code;
    this.log.append(record);
    let reply: CdpReply;
    try {
      reply = await send(method, params, sessionId);
    } catch (err) {
      reply = { error: { code: -32000, message: err instanceof Error ? err.message : String(err) } };
    }
    this.log.ack(record, this.clock.now());
    return reply;
  }

  private async run(st: TargetState, req: InputRequest, send: RawSend): Promise<CdpReply> {
    const { method, params, sessionId, targetId } = req;
    if (this.mode === "direct") return this.sendLogged(targetId, send, sessionId, method, params, false);

    const type = String(params.type ?? "");
    const isWheel = method === "Input.dispatchMouseEvent" && type === "mouseWheel";
    const isRelease = type === "mouseReleased" || type === "keyUp";
    if (st.runEpoch !== st.epoch && !isRelease) {
      // Queued before an interrupt(): do not start it (no waits, no pieces).
      return { error: { code: -32000, message: INPUT_INTERRUPTED_MESSAGE }, transportError: { message: INPUT_INTERRUPTED_MESSAGE, error_code: INPUT_INTERRUPTED_CODE } };
    }
    if (!isWheel && (st.carryX !== 0 || st.carryY !== 0)) {
      const r = await this.flushWheel(st, targetId);
      if (r?.error) return r;
    }
    if (method === "Input.dispatchMouseEvent") {
      if (isWheel) return this.wheel(st, req, send);
      if (this.timing.offViewScroll) {
        const fixed = await this.intoView(st, req, send, type);
        if (fixed) return this.mouse(st, fixed, send, type);
      }
      return this.mouse(st, req, send, type);
    }
    if (method === "Input.dispatchKeyEvent") return this.key(st, req, send, type);
    if (method === "Input.insertText") return this.text(st, req, send);
    return this.sendLogged(targetId, send, sessionId, method, params, false);
  }

  /** Initial pointer position for a target never touched: near the viewport centre. */
  private async initialPosition(send: RawSend, sessionId: string | undefined, toward: Point): Promise<Point> {
    let w = 0;
    let h = 0;
    try {
      const r = await send("Page.getLayoutMetrics", {}, sessionId);
      const vp = (r.result?.cssLayoutViewport ?? r.result?.layoutViewport) as { clientWidth?: number; clientHeight?: number } | undefined;
      w = num(vp?.clientWidth) ?? 0;
      h = num(vp?.clientHeight) ?? 0;
    } catch {
      /* fall through */
    }
    if (w > 0 && h > 0) {
      return {
        x: Math.round(w / 2 + (this.random() - 0.5) * w * 0.3),
        y: Math.round(h / 2 + (this.random() - 0.5) * h * 0.3),
      };
    }
    // Unknown viewport: start a few hundred px away from the target.
    const angle = this.random() * Math.PI * 2;
    const r = 150 + this.random() * 150;
    return { x: Math.max(1, Math.round(toward.x + Math.cos(angle) * r)), y: Math.max(1, Math.round(toward.y + Math.sin(angle) * r)) };
  }

  /**
   * Moves the pointer along a trajectory to `to`. The last point is `final`
   * (exact target); it is the SDK's own command when `finalIsOwn`.
   */
  private async trajectory(
    st: TargetState,
    req: InputRequest,
    send: RawSend,
    to: Point,
    base: Record<string, unknown>,
    finalIsOwn: boolean,
    points: Range,
  ): Promise<CdpReply> {
    const { targetId, sessionId } = req;
    const t = this.timing;
    const from = st.pos ?? (await this.initialPosition(send, sessionId, to));
    const pressed = (num(base.buttons) ?? 0) !== 0;
    const finalParams: Record<string, unknown> = { ...base, type: "mouseMoved", x: to.x, y: to.y };
    if (pressed && finalParams.force === undefined) finalParams.force = t.force;
    if (dist(from, to) < 0.5) {
      await this.waitUntil(st.lastMouseAt + this.rand(t.moveGapMs));
      const r = await this.sendLogged(targetId, send, sessionId, "Input.dispatchMouseEvent", finalParams, !finalIsOwn);
      st.lastMouseAt = st.lastSentAt;
      st.pos = { ...to };
      return r;
    }
    const n = this.randInt(points);
    const mid = { x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 };
    const off = Math.min(t.controlOffsetPx, dist(from, to) * t.controlOffsetPerPx);
    const ctrl = {
      x: mid.x + (this.random() * 2 - 1) * off,
      y: mid.y + (this.random() * 2 - 1) * off,
    };
    // Intermediate points are sent on schedule without waiting for Chrome's ack
    // (a real mouse does not wait; acks are frame-aligned and would stretch the
    // gaps). The pipe keeps them in order; the last point waits for all of them.
    // Gap before each point. Chrome delivers at most one mousemove per frame
    // (~16.7 ms), so a short path (18 points × ~10 ms) can reach the page as
    // fewer than 15 mousemoves (G5). Full trajectories therefore last at least
    // `minMoveMs`, stretching gaps within the 8–22 ms range.
    const gaps = Array.from({ length: n }, () => this.rand(t.moveGapMs));
    if (points === t.movePoints && n > 1) {
      const body = gaps.slice(1).reduce((a, b) => a + b, 0);
      if (body < t.minMoveMs) {
        const k = t.minMoveMs / body;
        for (let i = 1; i < n; i++) gaps[i] = Math.min(t.moveGapMs[1], gaps[i] * k);
      }
    }
    let failed: CdpReply | undefined;
    const inflight: Promise<CdpReply>[] = [];
    for (let i = 1; i <= n; i++) {
      let s = i / n;
      s = s * s * (3 - 2 * s);
      const last = i === n;
      let params: Record<string, unknown>;
      if (last) {
        params = finalParams;
      } else {
        const bx = (1 - s) * (1 - s) * from.x + 2 * (1 - s) * s * ctrl.x + s * s * to.x;
        const by = (1 - s) * (1 - s) * from.y + 2 * (1 - s) * s * ctrl.y + s * s * to.y;
        const x = Math.max(0, Math.round(bx + (this.random() * 2 - 1) * t.jitterPx));
        const y = Math.max(0, Math.round(by + (this.random() * 2 - 1) * t.jitterPx));
        params = { ...finalParams, x, y };
      }
      await this.waitUntil(st.lastMouseAt + gaps[i - 1]);
      if (failed) break;
      const p = this.sendLogged(targetId, send, sessionId, "Input.dispatchMouseEvent", params, !(last && finalIsOwn));
      st.lastMouseAt = st.lastSentAt;
      st.pos = { x: params.x as number, y: params.y as number };
      void p.then((r) => {
        if (r.error && !failed) failed = r;
      });
      inflight.push(p);
    }
    // Await only the last point: intermediates were fire-and-forget and the pipe
    // keeps order, so a press can follow as soon as the final move is in flight.
    // Waiting for every ack (old behaviour) added up to `moveAckWaitMs` after a
    // full trajectory — enough, with the 250 ms delayed-popup E2E case, to miss
    // `page.waitForEvent("popup")`'s 3 s budget under human input.
    // Still cap the last ack: a window that just lost its frames (new popup,
    // occluded) can hold it for seconds; acks of earlier points still land in the log.
    const lastReply = inflight[inflight.length - 1];
    if (!lastReply) return failed ?? { result: {} };
    let ackTimer: NodeJS.Timeout | undefined;
    const reply = await Promise.race([
      lastReply,
      new Promise<undefined>((r) => (ackTimer = setTimeout(() => r(undefined), t.moveAckWaitMs))),
    ]);
    clearTimeout(ackTimer);
    if (!reply) return failed ?? { result: {} };
    return failed ?? reply;
  }

  private async mouse(st: TargetState, req: InputRequest, send: RawSend, type: string): Promise<CdpReply> {
    const { params, targetId, sessionId } = req;
    const t = this.timing;
    const x = num(params.x);
    const y = num(params.y);
    if (x === undefined || y === undefined) return this.sendLogged(targetId, send, sessionId, req.method, params, false);
    const to = { x, y };
    const moveBase: Record<string, unknown> = {
      button: params.button ?? "none",
      buttons: params.buttons ?? 0,
      modifiers: params.modifiers ?? 0,
    };

    if (type === "mouseMoved") {
      const own = { ...params };
      if ((num(params.buttons) ?? 0) !== 0) {
        // Drag / drawing: the SDK's points are the shape; send them 1:1 (D-INPUT).
        return this.pressedMove(st, req, send, own, false);
      }
      return this.trajectory(st, req, send, to, own, true, t.movePoints);
    }

    if (type === "mousePressed") {
      const bit = BUTTON_BITS[String(params.button ?? "left")] ?? 1;
      const buttonsAfter = num(params.buttons) ?? bit;
      if (!st.pos || dist(st.pos, to) >= 0.5) {
        const before = { ...moveBase, button: "none", buttons: buttonsAfter & ~bit };
        const r = await this.trajectory(st, req, send, to, before, false, t.movePoints);
        if (r.error) return r;
      }
      let deadline = st.lastMouseAt + this.rand(t.moveGapMs);
      if (st.lastReleaseAt) deadline = Math.max(deadline, st.lastReleaseAt + this.rand(t.repressMs));
      await this.waitUntil(deadline);
      const own = { ...params };
      if (own.force === undefined) own.force = t.force;
      const r = await this.sendLogged(targetId, send, sessionId, req.method, own, false);
      if (!r.error) st.heldButtons.add(String(params.button ?? "left"));
      const now = st.lastSentAt;
      st.lastMouseAt = now;
      st.pos = { ...to };
      st.releaseNotBefore = now + this.rand(t.pressMs);
      return r;
    }

    if (type === "mouseReleased") {
      let deadline = st.releaseNotBefore;
      if (!st.pos || dist(st.pos, to) >= 0.5) {
        const bit = BUTTON_BITS[String(params.button ?? "left")] ?? 1;
        const held = { ...moveBase, type: "mouseMoved", x: to.x, y: to.y, button: params.button ?? "left", buttons: (num(params.buttons) ?? 0) | bit };
        // One straight move while the button is held (no curve that would draw).
        const r = await this.pressedMove(st, req, send, held, true);
        if (r.error) {
          // Cut by a take-over: still release the button where the pointer is.
          const cut = r.transportError?.error_code === USER_CONTROL_CODE || r.transportError?.error_code === INPUT_INTERRUPTED_CODE;
          if (cut && (st.sentPos ?? st.pos)) {
            const where = (st.sentPos ?? st.pos) as Point;
            const at = { ...params, x: where.x, y: where.y };
            await this.sendLogged(targetId, send, sessionId, req.method, at, true, true);
            st.heldButtons.delete(String(params.button ?? "left"));
            st.lastMouseAt = st.lastSentAt;
            st.lastReleaseAt = st.lastSentAt;
          }
          return r;
        }
        deadline = Math.max(deadline, st.lastMouseAt + this.rand(t.moveGapMs));
      }
      await this.waitUntil(deadline);
      const r = await this.sendLogged(targetId, send, sessionId, req.method, params, false, true);
      st.heldButtons.delete(String(params.button ?? "left"));
      const now = st.lastSentAt;
      st.lastMouseAt = now;
      st.lastReleaseAt = now;
      st.pos = { ...to };
      return r;
    }

    // Other mouse types: as is.
    return this.sendLogged(targetId, send, sessionId, req.method, params, false);
  }

  /** One move with a button held: as sent, after an 8–22 ms gap, with `force`. */
  private async pressedMove(st: TargetState, req: InputRequest, send: RawSend, params: Record<string, unknown>, synthesized: boolean): Promise<CdpReply> {
    const own: Record<string, unknown> = { ...params, type: "mouseMoved" };
    if (own.force === undefined) own.force = this.timing.force;
    await this.waitUntil(st.lastMouseAt + this.rand(this.timing.moveGapMs));
    const r = await this.sendLogged(req.targetId, send, req.sessionId, "Input.dispatchMouseEvent", own, synthesized);
    st.lastMouseAt = st.lastSentAt;
    st.pos = { x: own.x as number, y: own.y as number };
    return r;
  }

  private keyId(params: Record<string, unknown>): string {
    return String(params.code || params.key || params.windowsVirtualKeyCode || params.text || "");
  }

  private async key(st: TargetState, req: InputRequest, send: RawSend, type: string): Promise<CdpReply> {
    const { params, targetId, sessionId } = req;
    const t = this.timing;
    if (type === "keyDown" || type === "rawKeyDown") {
      let deadline = 0;
      if (st.lastKeyKind === "up") deadline = st.lastKeyUpAt + this.rand(t.keyGapMs);
      else if (st.lastKeyKind === "down") deadline = st.lastKeyDownAt + this.rand(t.chordGapMs);
      await this.waitUntil(deadline);
      const r = await this.sendLogged(targetId, send, sessionId, req.method, params, false);
      const now = st.lastSentAt;
      if (!r.error) st.heldKeys.set(this.keyId(params), { ...params });
      st.keyDownAt.set(this.keyId(params), now);
      st.lastKeyDownAt = now;
      st.lastKeyKind = "down";
      return r;
    }
    if (type === "keyUp") {
      const id = this.keyId(params);
      const downAt = st.keyDownAt.get(id) ?? st.lastKeyDownAt;
      let deadline = downAt ? downAt + this.rand(t.keyHoldMs) : 0;
      if (st.lastKeyKind === "up") deadline = Math.max(deadline, st.lastKeyUpAt + this.rand(t.releaseGapMs));
      await this.waitUntil(deadline);
      const r = await this.sendLogged(targetId, send, sessionId, req.method, params, false, true);
      st.keyDownAt.delete(id);
      st.heldKeys.delete(id);
      st.lastKeyUpAt = st.lastSentAt;
      st.lastKeyKind = "up";
      return r;
    }
    // `char` and anything else: right away.
    return this.sendLogged(targetId, send, sessionId, req.method, params, false);
  }

  private async text(st: TargetState, req: InputRequest, send: RawSend): Promise<CdpReply> {
    const { params, targetId, sessionId } = req;
    const text = typeof params.text === "string" ? params.text : "";
    const single = [...text].length === 1;
    if (single) {
      const last = Math.max(st.lastKeyUpAt, st.lastKeyDownAt);
      await this.waitUntil(last ? last + this.rand(this.timing.keyGapMs) : 0);
    }
    const r = await this.sendLogged(targetId, send, sessionId, req.method, params, false);
    st.lastKeyUpAt = st.lastSentAt;
    st.lastKeyKind = "up";
    return r;
  }

  private async wheel(st: TargetState, req: InputRequest, send: RawSend): Promise<CdpReply> {
    if (!this.trace) return this.wheelInner(st, req, send);
    // Trace: the page's scroll before / after this SDK wheel request and what was under the point used.
    const t0 = this.clock.now();
    const before = (await this.isolatedEval(st, req, send, `(${WHEEL_TRACE_FN})(null, null)`).catch(() => undefined)) as { sy?: number } | undefined;
    const reply = await this.wheelInner(st, req, send);
    const at = st.wheelAt;
    const after = (await this.isolatedEval(st, req, send, `(${WHEEL_TRACE_FN})(${at ? at.x : "null"}, ${at ? at.y : "null"})`).catch(() => undefined)) as
      | Record<string, unknown>
      | undefined;
    this.trace.write({
      t: t0,
      src: "wheel",
      sid: req.sessionId?.slice(0, 8),
      sdk: [num(req.params.x), num(req.params.y)],
      at: at ? [at.x, at.y] : null,
      dy: num(req.params.deltaY),
      carry: st.carryY,
      wait: st.wheelLastWait,
      jump: st.wheelLastJump,
      why: st.wheelLastWhy,
      frameSlow: st.wheelFrameSlowUntil > this.clock.now(),
      syBefore: before?.sy,
      ...after,
      ms: this.clock.now() - t0,
    });
    return reply;
  }

  private async wheelInner(st: TargetState, req: InputRequest, send: RawSend): Promise<CdpReply> {
    const { params, targetId, sessionId } = req;
    const t = this.timing;
    const start = this.clock.now();
    st.wheelLastWait = undefined;
    let x = num(params.x) ?? st.pos?.x ?? 0;
    let y = num(params.y) ?? st.pos?.y ?? 0;
    if (t.wheelPlainPoint) {
      const p = await this.plainWheelPoint(st, req, send, x, y);
      x = p.x;
      y = p.y;
    }
    const to = { x, y };
    // Same pointer position = continuation of one scroll (SDK scroll-into-view
    // re-measures between steps and often exceeds wheelBurstWindowMs). A new
    // gesture moves the wheel point; only then use the slower first-notch gap.
    // Keeps scroll-before-click inside page.waitForEvent("popup")'s 3 s budget.
    const sameWheelPoint = !!st.wheelAt && st.wheelAt.x === x && st.wheelAt.y === y;
    const inBurst =
      sameWheelPoint || (st.lastWheelReqEndAt > 0 && start - st.lastWheelReqEndAt <= t.wheelBurstWindowMs);
    // jump / fast: the same motion, bounded in time (inBurst above has no time limit at the same point).
    const sinceLastWheel = st.lastWheelReqEndAt > 0 ? start - st.lastWheelReqEndAt : Number.POSITIVE_INFINITY;
    const inMotion = sinceLastWheel <= t.wheelBurstWindowMs || (sameWheelPoint && sinceLastWheel <= t.wheelMotionWindowMs);
    st.wheelTimer?.cancel();
    st.wheelTimer = undefined;

    // Carried remainder from another position goes out first, where it belongs.
    if ((st.carryX !== 0 || st.carryY !== 0) && st.wheelAt && (st.wheelAt.x !== x || st.wheelAt.y !== y)) {
      const r = await this.flushWheel(st, targetId);
      if (r?.error) return r;
    }
    if (st.pos && dist(st.pos, to) >= 0.5) {
      const base = { button: "none", buttons: 0, modifiers: params.modifiers ?? 0 };
      const r = await this.trajectory(st, req, send, to, base, false, t.wheelMovePoints);
      if (r.error) return r;
    } else if (!st.pos) {
      st.pos = { ...to };
    }

    st.wheelAt = { x, y, modifiers: params.modifiers ?? 0 };
    st.carryX += num(params.deltaX) ?? 0;
    st.carryY += num(params.deltaY) ?? 0;
    if (!inMotion) {
      st.burstTicks = 0;
      // A frame-slow verdict holds for one gesture: the page may have changed since (E2E wheel trap: a plain page, then
      // goto a page whose handler blocks). The first tick of a gesture is awaited anyway; the probe answers meanwhile.
      st.wheelFrameSlowUntil = 0;
    }
    // wheelMode 'jump': keep tail tick(s) of 100 as wheel events, move the rest without wheel events.
    let jumpY = 0;
    if (this.wheelMode === "jump" && inMotion && Math.abs(st.carryY) >= t.wheelJumpMinPx && Math.abs(st.carryX) < t.wheelStep) {
      const tail = Math.max(1, Math.trunc(t.wheelJumpTailTicks)) * t.wheelStep * Math.sign(st.carryY);
      jumpY = st.carryY - tail;
      st.carryY = tail;
    }
    if (this.trace) st.wheelLastWhy = `${inMotion ? "m" : "-"}${st.wheelFrameSlowUntil > start ? "f" : "-"},${st.wheelUnacked.size}`;
    const unitsX = Math.trunc(st.carryX / t.wheelStep);
    const unitsY = Math.trunc(st.carryY / t.wheelStep);
    const units = Math.max(Math.abs(unitsX), Math.abs(unitsY));
    let reply: CdpReply = { result: {} };
    const dyIn = num(params.deltaY) ?? 0;
    const dxIn = num(params.deltaX) ?? 0;
    const motionStart = !inMotion || !st.sdkMotion;
    if (motionStart) st.sdkMotion = { fx: dxIn, fy: dyIn, n: 1 };
    else st.sdkMotion!.n++;
    const motionEnd = !motionStart && sdkMotionEnds(st.sdkMotion!, dxIn, dyIn);
    if (motionEnd) st.sdkMotion = undefined;
    const fast = this.wheelMode === "fast" && inMotion;
    if (units > 0) {
      // fast: the whole request as ticks (bounded by the budget below), not capped at wheelMaxTicks
      const ticks = t.wheelCoalesce && inBurst ? 1 : fast ? Math.min(units, 64) : Math.min(units, t.wheelMaxTicks);
      const gaps: number[] = [];
      for (let i = 0; i < ticks; i++) {
        if (fast) {
          gaps.push(this.fastGap(st.burstTicks + i, ticks - i));
        } else {
          // Cross-request same-point continuation (scroll-into-view) uses the short
          // gap; ticks inside one SDK request keep the normal burst spacing (G5/D-INPUT).
          const gapRange =
            i === 0 && !inBurst
              ? t.wheelGapMs
              : i === 0 && sameWheelPoint
                ? t.wheelSamePointGapMs
                : t.wheelBurstGapMs;
          gaps.push(this.rand(gapRange));
        }
      }
      const firstWait = st.lastWheelAt ? Math.max(0, st.lastWheelAt + gaps[0] - this.clock.now()) : 0;
      const total = firstWait + gaps.slice(1).reduce((a, b) => a + b, 0);
      const allowed = Math.max(0, t.wheelBudgetMs - (this.clock.now() - start) - 20);
      const scale = total > allowed && total > 0 ? allowed / total : 1;
      let sentX = 0;
      let sentY = 0;
      // Ticks go out on schedule without waiting for Chrome's ack (each wheel ack
      // takes ~45 ms on Chrome 157/158). Do not await even the last tick:
      // the pipe keeps order, and awaiting acks serialized every SDK scroll step so
      // scroll-into-view before a click burned the 3 s page.waitForEvent("popup")
      // budget under human input.
      let failed: CdpReply | undefined;
      // Backpressure: at most `wheelMaxInflight` ticks may wait for Chrome's ack (ordinary pages ack in
      // ~17–45 ms, so this rarely waits). On a slow page (blocking wheel handler) only one, and the
      // request waits for its last tick, so no backlog outlives the SDK step (E2E "wheel trap").
      const stallUntil = this.clock.now() + t.wheelStallWaitMs;
      // Waits go in 5 ms slices; also bounded by a slice count (a clock whose sleep does not advance).
      let slices = Math.ceil(t.wheelStallWaitMs / 5);
      // A slow page whose main thread answers at once has slow frames, not a blocking handler (wheelProbeFastMs).
      const frameSlow = (): boolean => st.wheelFrameSlowUntil > this.clock.now();
      const stale = (): boolean => {
        for (const u of st.wheelUnacked) if (this.clock.now() - u.at > t.wheelSlowAckMs) return true;
        return false;
      };
      // Probe only while a tick is overdue: a blocking handler is running then (between ticks its page is idle).
      const probe = (): void => {
        if (stale() && !frameSlow()) this.probeMainThread(st, req, send);
      };
      const slow = (): boolean => {
        probe();
        return !frameSlow() && (st.wheelAckSlow || stale());
      };
      // A frame-slow page keeps wheelMaxInflight, like an ordinary page. Trying more did not help: 6 still ran out of the 3 s,
      // 16 fell full e2e 64 → 53/81 (a page drew no frame for seconds, 16 ticks waited in Chrome and the next press
      // behind them, then "the user has control").
      const cap = (): number => (slow() ? 1 : t.wheelMaxInflight);
      for (let i = 0; i < ticks; i++) {
        const ux = Math.round((unitsX * (i + 1)) / ticks) - Math.round((unitsX * i) / ticks);
        const uy = Math.round((unitsY * (i + 1)) / ticks) - Math.round((unitsY * i) / ticks);
        if (st.lastWheelAt) await this.waitUntil(st.lastWheelAt + gaps[i] * scale);
        while (st.wheelUnacked.size >= cap() && this.clock.now() < stallUntil && slices-- > 0) {
          await Promise.race([[...st.wheelUnacked][0].done, this.clock.sleep(5)]);
        }
        if (failed) break;
        const p: Record<string, unknown> = { ...params, type: "mouseWheel", x, y, deltaX: ux * t.wheelStep, deltaY: uy * t.wheelStep };
        const sent = this.sendLogged(targetId, send, sessionId, req.method, p, i !== ticks - 1);
        const entry = { at: this.clock.now(), done: sent };
        st.wheelUnacked.add(entry);
        void sent.then((r) => {
          st.wheelUnacked.delete(entry);
          st.wheelAckSlow = this.clock.now() - entry.at > t.wheelSlowAckMs;
          if (r.error && !failed) failed = r;
        });
        st.lastWheelAt = st.lastSentAt;
        st.lastMouseAt = st.lastWheelAt;
        sentX += ux * t.wheelStep;
        sentY += uy * t.wheelStep;
        if (i === ticks - 1) reply = failed ?? { result: {} };
      }
      st.burstTicks += ticks;
      // Frame-slow page: a step inside an SDK motion waits like a human mid-motion step (at most
      // wheelHumanStepAckMs), in fast mode too. A full wait there is one frame (~250 ms) per step: twelve steps are the
      // SDK's whole 3 s. The motion's first and last steps still wait fully (the SDK measures after them).
      const frameSlowStep = frameSlow() && inMotion && !motionEnd && !t.wheelAwaitLast;
      const humanAwait = (t.wheelAwaitLastHuman && this.wheelMode === "human") || frameSlowStep;
      const fullWait =
        !frameSlowStep &&
        (t.wheelAwaitLast || (t.wheelAwaitLastFast && this.wheelMode === "fast") || (humanAwait && (motionEnd || !inMotion)) || slow());
      st.wheelLastWait =
        (fullWait ? (slow() ? "slow" : motionEnd ? "end" : !inMotion ? "start" : "full") : humanAwait ? "step" : "none") +
        (inMotion ? "" : `@${Math.round(sinceLastWheel)}`);
      if (fullWait || humanAwait) {
        // Human mid-motion steps wait at most wheelHumanStepAckMs (BUG-33); the rest up to stallUntil.
        const stepUntil = Math.min(stallUntil, this.clock.now() + t.wheelHumanStepAckMs);
        let until = fullWait ? stallUntil : stepUntil;
        const last = [...st.wheelUnacked].at(-1);
        let settled = false;
        if (last) void last.done.then(() => (settled = true));
        await null; // an already-acked tick settles here, before any wait
        while (last && !settled && this.clock.now() < until && slices-- > 0) {
          probe();
          // The page turned out frame-slow during this wait: a mid-motion step stops waiting like one (see frameSlowStep).
          if (until !== stepUntil && frameSlow() && inMotion && !motionEnd && !t.wheelAwaitLast) {
            until = stepUntil;
            st.wheelLastWait += ">step";
          }
          await Promise.race([last.done, this.clock.sleep(5)]);
        }
      }
      if (failed) reply = failed;
      st.carryX -= sentX;
      st.carryY -= sentY;
      if (Math.abs(st.carryX) < 1e-9) st.carryX = 0;
      if (Math.abs(st.carryY) < 1e-9) st.carryY = 0;
    }
    st.wheelLastJump = jumpY !== 0 ? Math.round(jumpY) : undefined;
    if (jumpY !== 0 && !reply.error) await this.jumpScroll(st, req, send, x, y, jumpY);
    st.lastWheelReqEndAt = this.clock.now();
    if (st.carryX !== 0 || st.carryY !== 0) {
      st.wheelTimer = this.setTimer(() => {
        st.wheelTimer = undefined;
        void this.flush(targetId).catch(() => undefined);
      }, t.wheelFlushMs);
    }
    return reply;
  }

  /**
   * `wheelMode: 'fast'`: gap before the `n`-th tick of a motion; `left` ticks remain in this
   * request (the last two ease out). Upper → lower bound over `wheelFastRampTicks`, ±1.5 ms.
   */
  private fastGap(n: number, left: number): number {
    const [lo, hi] = this.timing.wheelFastGapMs;
    const ramp = Math.max(1, this.timing.wheelFastRampTicks);
    let g = hi - (hi - lo) * Math.min(1, n / ramp);
    if (left <= 2) g = Math.max(g, lo + (hi - lo) * (left === 1 ? 0.75 : 0.4));
    g += (this.random() * 2 - 1) * 1.5;
    return Math.min(hi + 1.5, Math.max(lo - 1.5, g));
  }

  /**
   * A click point outside the viewport (E2E ":has-text routes a trusted
   * click into a same-origin iframe"). The SDK scrolls an iframe into view, then scrolls inside it
   * and adds the iframe's box to the point inside it. When the outer scroll fell short — the wheel
   * point ended up over the iframe as it slid in, and the iframe (already scrolled) took the rest —
   * the iframe hangs above the viewport and the press goes to a negative y: it lands on nothing,
   * silently. Here the top document is wheeled by the shortfall at a point that scrolls it (no
   * iframe or nested scroller under it; a direct scroll if there is none or the wheel did not move
   * it), and that point's move / press / release are shifted by the distance actually scrolled
   * (the iframe moves with the document). Returns the rewritten request, or `undefined`.
   */
  private async intoView(st: TargetState, req: InputRequest, send: RawSend, type: string): Promise<InputRequest | undefined> {
    const x = num(req.params.x);
    const y = num(req.params.y);
    if (x === undefined || y === undefined) return undefined;
    const now = this.clock.now();
    const o = st.offView;
    if (o && now <= o.until && Math.abs(o.x - x) < 0.5 && Math.abs(o.y - y) < 0.5) {
      return { ...req, params: { ...req.params, x: x + o.dx, y: y + o.dy } };
    }
    // Cheap: a point inside [0, 1e5) on both axes can still be below the viewport, so ask the page
    // only when it is negative or the previous answer said "outside" (the SDK clamps the rest).
    const buttons = num(req.params.buttons) ?? 0;
    if (type === "mouseReleased" || (type === "mouseMoved" && buttons !== 0)) return undefined;
    if (x >= 0 && y >= 0) return undefined;
    const info = await this.isolatedEval(st, req, send, `(${OFFVIEW_FN})(${x}, ${y})`) as
      | { inside: boolean; need?: number; sy?: number; wx?: number; wy?: number }
      | undefined;
    if (!info || info.inside || !info.need) return undefined;
    const before = info.sy ?? 0;
    if (info.wx !== undefined && info.wy !== undefined) {
      const ticks = Math.round(info.need / this.timing.wheelStep);
      if (ticks !== 0) {
        const wheelReq: InputRequest = {
          ...req,
          params: { type: "mouseWheel", x: info.wx, y: info.wy, deltaX: 0, deltaY: ticks * this.timing.wheelStep, modifiers: req.params.modifiers ?? 0 },
        };
        const r = await this.wheel(st, wheelReq, send);
        if (r.error) return undefined;
        if (st.carryX !== 0 || st.carryY !== 0) await this.flushWheel(st, req.targetId);
        await this.clock.sleep(50);
      }
    }
    let after = (await this.isolatedEval(st, req, send, `(${DOC_SCROLL_FN})(0)`)) as number | undefined;
    if (typeof after !== "number") return undefined;
    if (Math.abs(after - before) < 1) {
      after = (await this.isolatedEval(st, req, send, `(${DOC_SCROLL_FN})(${info.need})`)) as number | undefined;
      if (typeof after !== "number") return undefined;
    }
    const dy = before - after;
    if (Math.abs(dy) < 1) return undefined;
    st.offView = { x, y, dx: 0, dy, until: this.clock.now() + 3000 };
    return { ...req, params: { ...req.params, x, y: y + dy } };
  }

  /**
   * `wheelPlainPoint`: the SDK scrolls an off-screen target into view by wheeling at the target's
   * point clamped to the viewport edge. Whatever sits there takes the ticks first: a nested scroll
   * box (E2E fixture `#inner-scroll` took 12–13 ticks, ~400 ms, before the page moved — Chrome keeps
   * a wheel gesture latched to it after it reaches its end) or an iframe sliding in under it (a
   * negative-y click on Windows). The document is what the SDK means to scroll there, so the
   * ticks go to a nearby point over plain document content instead (found from an isolated world,
   * once per gesture; the pointer moves there like any wheel move). Other points are kept.
   */
  private async plainWheelPoint(st: TargetState, req: InputRequest, send: RawSend, x: number, y: number): Promise<Point> {
    const now = this.clock.now();
    const r = st.wheelRemap;
    if (r && now <= r.until && Math.abs(r.x - x) < 0.5 && Math.abs(r.y - y) < 0.5) {
      r.until = now + 1000;
      return r.to;
    }
    // Viewport size from Page.getLayoutMetrics (not page-visible), re-read after 2 s (a resized window).
    let vp = st.viewportSeen;
    if (!vp || now - vp.at > 2000) {
      const lm = await send("Page.getLayoutMetrics", {}, req.sessionId);
      const css = (lm.result?.cssLayoutViewport ?? lm.result?.cssVisualViewport) as { clientWidth?: number; clientHeight?: number } | undefined;
      // Unknown size is remembered too (w/h 0: only points at 0 count as an edge) so it is not asked per request.
      vp = st.viewportSeen = css?.clientWidth && css.clientHeight ? { w: css.clientWidth, h: css.clientHeight, at: now } : { w: 0, h: 0, at: now };
    }
    // clientWidth/Height leave out scrollbars, so an SDK point clamped to innerWidth/Height - 1 is at or past them.
    const edge = x <= 0.5 || y <= 0.5 || (vp.w > 0 && (x >= vp.w - 1.5 || y >= vp.h - 1.5));
    if (!edge) return { x, y };
    const info = (await this.isolatedEval(st, req, send, `(${PLAIN_POINT_FN})(${x}, ${y})`)) as { vw?: number; vh?: number; px?: number; py?: number } | undefined;
    if (info?.px === undefined || info.py === undefined) return { x, y };
    st.wheelRemap = { x, y, to: { x: info.px, y: info.py }, until: now + 1000 };
    return st.wheelRemap.to;
  }

  /**
   * One main-thread probe for a page whose wheel ticks are overdue (see `HumanizerTiming.wheelProbeFastMs`); not
   * awaited. `0` from the isolated world: nothing runs in the page's own world and the page cannot see it. Only the
   * evaluate is timed (the world is made first if needed). The page counts as frame-slow when the answer came within
   * `wheelProbeFastMs` while a tick that was overdue at the start is still unacked. After any other answer the page is
   * not probed again for `wheelFrameSlowMs / 3`.
   */
  private probeMainThread(st: TargetState, req: InputRequest, send: RawSend): void {
    const t = this.timing;
    if (t.wheelProbeFastMs <= 0 || st.wheelProbing || this.clock.now() < st.wheelProbeNotBefore) return;
    const overdue = [...st.wheelUnacked].filter((u) => this.clock.now() - u.at > t.wheelSlowAckMs);
    if (overdue.length === 0) return;
    st.wheelProbing = true;
    void (async () => {
      let fast = false;
      let ms: number | undefined;
      try {
        if (st.jumpContextId === undefined) await this.isolatedEval(st, req, send, "0");
        if (st.jumpContextId === undefined) return;
        const t0 = this.clock.now();
        const r = await send("Runtime.evaluate", { contextId: st.jumpContextId, expression: "0", returnByValue: true }, req.sessionId);
        ms = this.clock.now() - t0;
        if (r.error || r.result?.exceptionDetails) st.jumpContextId = undefined; // context gone (navigation)
        fast =!r.error && !r.result?.exceptionDetails && ms <= t.wheelProbeFastMs && overdue.some((u) => st.wheelUnacked.has(u));
      } catch {
        /* no verdict */
      } finally {
        st.wheelProbing = false;
        if (fast) st.wheelFrameSlowUntil = this.clock.now() + t.wheelFrameSlowMs;
        else st.wheelProbeNotBefore = this.clock.now() + t.wheelFrameSlowMs / 3;
        this.trace?.write({ t: this.clock.now(), src: "wheelProbe", sid: req.sessionId?.slice(0, 8), ms, frameSlow: fast });
      }
    })();
  }

  /** Evaluates `expression` in the target's isolated world (made once; remade after navigation). */
  private async isolatedEval(st: TargetState, req: InputRequest, send: RawSend, expression: string): Promise<unknown> {
    const sessionId = req.sessionId;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (st.jumpContextId === undefined) {
        const tree = await send("Page.getFrameTree", {}, sessionId);
        const frameId = (tree.result?.frameTree as { frame?: { id?: string } } | undefined)?.frame?.id;
        if (!frameId) return undefined;
        const w = await send("Page.createIsolatedWorld", { frameId, worldName: "wwt-scroll" }, sessionId);
        const id = w.result?.executionContextId;
        if (typeof id !== "number") return undefined;
        st.jumpContextId = id;
      }
      const r = await send("Runtime.evaluate", { contextId: st.jumpContextId, expression, returnByValue: true }, sessionId);
      if (!r.error && !r.result?.exceptionDetails) return (r.result?.result as { value?: unknown } | undefined)?.value;
      st.jumpContextId = undefined;
    }
    return undefined;
  }

  /** `wheelMode: 'jump'`: moves the scroller under (x, y) by `dy` px from an isolated world. */
  private async jumpScroll(st: TargetState, req: InputRequest, send: RawSend, x: number, y: number, dy: number): Promise<void> {
    const sessionId = req.sessionId;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (st.jumpContextId === undefined) {
        const tree = await send("Page.getFrameTree", {}, sessionId);
        const frameId = (tree.result?.frameTree as { frame?: { id?: string } } | undefined)?.frame?.id;
        if (!frameId) return;
        const w = await send("Page.createIsolatedWorld", { frameId, worldName: "wwt-scroll" }, sessionId);
        const id = w.result?.executionContextId;
        if (typeof id !== "number") return;
        st.jumpContextId = id;
      }
      const r = await send(
        "Runtime.evaluate",
        { contextId: st.jumpContextId, expression: `(${JUMP_FN})(${x}, ${y}, ${dy})`, returnByValue: true },
        sessionId,
      );
      if (!r.error && !r.result?.exceptionDetails) return;
      st.jumpContextId = undefined; // context gone (navigation): make a new world once
    }
  }

  /** Sends the carried wheel remainder as one event. Call inside the target queue. */
  private async flushWheel(st: TargetState, targetId: string): Promise<CdpReply | undefined> {
    st.wheelTimer?.cancel();
    st.wheelTimer = undefined;
    if ((st.carryX === 0 && st.carryY === 0) || !st.send || !st.wheelAt) {
      st.carryX = 0;
      st.carryY = 0;
      return undefined;
    }
    await this.waitUntil(st.lastWheelAt + this.rand(this.timing.wheelGapMs));
    const params = {
      type: "mouseWheel",
      x: st.wheelAt.x,
      y: st.wheelAt.y,
      modifiers: st.wheelAt.modifiers,
      deltaX: st.carryX,
      deltaY: st.carryY,
    };
    st.carryX = 0;
    st.carryY = 0;
    const sent = this.sendLogged(targetId, st.send, st.sessionId, "Input.dispatchMouseEvent", params, true);
    if (st.wheelFrameSlowUntil > this.clock.now()) {
      // Frame-slow page: the remainder is not awaited (one frame, ~250 ms), else the SDK's next wheel step waits for it
      // in the queue. It counts toward the ticks in flight like any tick.
      const entry = { at: this.clock.now(), done: sent };
      st.wheelUnacked.add(entry);
      void sent.then(() => st.wheelUnacked.delete(entry));
      st.lastWheelAt = st.lastSentAt;
      return { result: {} };
    }
    const r = await sent;
    st.lastWheelAt = st.lastSentAt;
    return r;
  }
}

/** Environment variable with a JSON object of {@link HumanizerTiming} overrides. */
export const WWT_INPUT_TIMING_ENV = "WWT_INPUT_TIMING";

/** Reads {@link WWT_INPUT_TIMING_ENV}; ignores invalid JSON and unknown keys. */
export function timingFromEnv(env: Readonly<Record<string, string | undefined>> = process.env): Partial<HumanizerTiming> {
  const raw = env[WWT_INPUT_TIMING_ENV];
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (!(k in DEFAULT_HUMANIZER_TIMING)) continue;
      const def = (DEFAULT_HUMANIZER_TIMING as unknown as Record<string, unknown>)[k];
      const okRange = Array.isArray(def) && Array.isArray(v) && v.length === 2 && v.every((n) => typeof n === "number" && n >= 0) && v[0] <= v[1];
      const okNum = typeof def === "number" && typeof v === "number" && v >= 0;
      const okBool = typeof def === "boolean" && typeof v === "boolean";
      if (okRange || okNum || okBool) out[k] = v;
    }
    return out as Partial<HumanizerTiming>;
  } catch {
    return {};
  }
}

function kindOf(method: string, params: Record<string, unknown>): AgentInputKind {
  if (method === "Input.insertText") return "text";
  if (method === "Input.dispatchKeyEvent") return "key";
  return params.type === "mouseWheel" ? "wheel" : "mouse";
}
