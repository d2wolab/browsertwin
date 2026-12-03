/**
 * Cursor trail: the agent's real mouse path (from the AgentInputLog, written
 * by the humanizer) replayed with a fixed small delay so every
 * display frame can interpolate between two known points.
 *
 * Pure (no timers); the controller samples it once per frame.
 *
 * @module
 */

/** One known cursor position. */
export interface TrailPoint {
  /** Epoch ms (humanizer `sentAt`, or synthetic glide time). */
  t: number;
  x: number;
  y: number;
  /** Button state from this point on (`mousePressed` → true, `mouseReleased` → false). */
  pressed?: boolean;
}

/** Sample at a time. */
export interface TrailSample {
  x: number;
  y: number;
  pressed: boolean;
  /** `true` while the sample lies between two points (the cursor is moving). */
  moving: boolean;
}

/** Ordered points of one tab, bounded. */
export class CursorTrail {
  private points: TrailPoint[] = [];
  private pressed = false;

  constructor(private readonly capacity = 512) {}

  /** Number of points (tests). */
  get size(): number {
    return this.points.length;
  }

  /** Time of the newest point, or -Infinity. */
  lastTime(): number {
    return this.points.length ? this.points[this.points.length - 1].t : -Infinity;
  }

  /** Newest point. */
  last(): TrailPoint | undefined {
    return this.points[this.points.length - 1];
  }

  /** Appends a point; out-of-order points are inserted in time order. */
  add(p: TrailPoint): void {
    const pts = this.points;
    if (!pts.length || p.t >= pts[pts.length - 1].t) pts.push(p);
    else {
      let i = pts.length - 1;
      while (i > 0 && pts[i - 1].t > p.t) i--;
      pts.splice(i, 0, p);
    }
    if (pts.length > this.capacity) pts.splice(0, pts.length - this.capacity);
  }

  /** Smooth glide from the newest point (or `from`) to (x, y), starting at `t0` (used when no log points come). */
  glide(to: { x: number; y: number }, t0: number, opts: { maxMs: number; pxPerMs: number; stepMs: number }, from?: { x: number; y: number }): void {
    const start = from ?? this.last();
    if (!start) {
      this.add({ t: t0, x: to.x, y: to.y });
      return;
    }
    const dist = Math.hypot(to.x - start.x, to.y - start.y);
    if (dist < 0.5) return;
    const total = Math.min(opts.maxMs, Math.max(opts.stepMs * 2, dist / opts.pxPerMs));
    const n = Math.max(2, Math.round(total / opts.stepMs));
    this.add({ t: t0, x: start.x, y: start.y });
    for (let i = 1; i <= n; i++) {
      let k = i / n;
      k = k * k * (3 - 2 * k);
      this.add({ t: t0 + (total * i) / n, x: start.x + (to.x - start.x) * k, y: start.y + (to.y - start.y) * k });
    }
  }

  /** Drops points older than `t` but keeps the one just before it (interpolation base). */
  prune(t: number): void {
    const pts = this.points;
    let i = 0;
    while (i + 1 < pts.length && pts[i + 1].t <= t) {
      if (pts[i].pressed !== undefined) this.pressed = pts[i].pressed!;
      i++;
    }
    if (i > 0) pts.splice(0, i);
  }

  /** Position at time `t` (linear between neighbours; holds at the ends). */
  sample(t: number): TrailSample | undefined {
    const pts = this.points;
    if (!pts.length) return undefined;
    let pressed = this.pressed;
    if (t <= pts[0].t) {
      return { x: pts[0].x, y: pts[0].y, pressed, moving: false };
    }
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      if (p.pressed !== undefined && p.t <= t) pressed = p.pressed;
      const nxt = pts[i + 1];
      if (!nxt) return { x: p.x, y: p.y, pressed, moving: false };
      if (t < nxt.t) {
        const k = nxt.t === p.t ? 1 : (t - p.t) / (nxt.t - p.t);
        return { x: p.x + (nxt.x - p.x) * k, y: p.y + (nxt.y - p.y) * k, pressed, moving: true };
      }
    }
    const l = pts[pts.length - 1];
    return { x: l.x, y: l.y, pressed, moving: false };
  }
}
