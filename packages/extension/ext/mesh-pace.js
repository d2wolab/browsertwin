// wwt-lite companion — pacing of the rich layer's cloth mesh (isolated world; injected before layer.js).
//
// The mesh (layer.js `meshFrame`) redraws a full-viewport canvas on the page's main thread. Measured on a Windows
// PC (end-to-end rest test): 9.6 ms median / 17 ms p90 per frame at 1024x768, i.e. about 30 % of the main
// thread at 30 fps; with it the agent's wheel ticks were acked in 308 ms (median) instead of 52 ms, and clicks far down
// a page ran out of time. So:
//  (a) while the agent's input is in flight (an `aim` from the daemon, the page's trusted wheel/keys), the mesh
//      stops redrawing. The pointer patch fades out first, then the cloth holds still; when the input is over the
//      patch fades back in and the cloth goes on from where it stopped (its clock is frozen while held, so nothing
//      jumps).
//  (b) the cost of each drawn frame is measured; a page where it stays high is drawn at a lower rate, and where it
//      is still too high, the cloth holds still for good (re-measured on the next page). A fast PC never gets there
//      and looks as before.
// Pure logic, no DOM: `plan(now)` says whether to draw and with which clock and patch strength.
(() => {
  "use strict";
  const g = globalThis;
  if (g.__wwtMeshPace) return;

  const PACE = {
    /** Input keeps the mesh held this long after its last sign (ms): covers a click's move-press-release and the gaps between wheel ticks. */
    holdMs: 700,
    /** Pointer patch fade when holding / resuming (ms). */
    fadeOutMs: 180,
    fadeInMs: 300,
    /** Frame rates per level: 0 full, 1 reduced; level 2 holds still. */
    fps: [30, 15],
    /** Frames measured per decision, and frames ignored after a (re)start (JIT, first layout). */
    window: 16,
    warmup: 8,
    /** Median draw cost (ms) above which the level goes down: 30 → 15 fps, 15 fps → still. */
    slowerMs: [6, 12],
    /** Median draw cost (ms) at 15 fps below which it goes back to 30 fps (needs 2 windows in a row). */
    fasterMs: 3,
  };

  function median(a) {
    const s = a.slice().sort((x, y) => x - y);
    return s.length ? s[s.length >> 1] : 0;
  }

  /**
   * One pacer per page. `now` is performance.now() (ms).
   * @returns {{ input(now: number): void, extend(now: number): void, cost(ms: number): void, plan(now: number): { draw: boolean, t: number, patch: number }, readonly level: number, readonly held: boolean }}
   */
  function createMeshPace(opts = {}) {
    const P = { ...PACE, ...opts };
    let inputUntil = -Infinity;
    // clock: mesh seconds = (now - frozenTotal) / 1000 while running; frozen while held.
    let frozenTotal = 0;
    let frozenAt = null; // now when the clock stopped
    let patch = 1; // pointer patch strength 0..1
    let phase = "run"; // run | out | held | in
    let phaseAt = 0;
    let phaseFrom = 1;
    let lastDraw = -Infinity;
    let level = 0;
    let costs = [];
    let skip = P.warmup;
    let fastWindows = 0;

    const busy = (now) => now < inputUntil;
    const clock = (now) => ((frozenAt ?? now) - frozenTotal) / 1000;
    const freeze = (now) => {
      if (frozenAt === null) frozenAt = now;
    };
    const thaw = (now) => {
      if (frozenAt !== null) {
        frozenTotal += now - frozenAt;
        frozenAt = null;
      }
    };
    const restartMeasure = () => {
      costs = [];
      skip = P.warmup;
    };

    return {
      /** The agent's input: hold the mesh now and for `holdMs`. */
      input(now) {
        inputUntil = Math.max(inputUntil, now + P.holdMs);
      },
      /** A weaker sign (trusted mousemove: also the person's): only keeps an existing hold going. */
      extend(now) {
        if (busy(now)) inputUntil = Math.max(inputUntil, now + P.holdMs);
      },
      /** Main-thread cost of one drawn frame (ms). Frames drawn while fading are not judged. */
      cost(ms) {
        if (phase !== "run" || level >= 2) return;
        if (skip > 0) {
          skip--;
          return;
        }
        costs.push(ms);
        if (costs.length < P.window) return;
        const m = median(costs);
        costs = [];
        if (m > P.slowerMs[level]) {
          level++;
          fastWindows = 0;
          restartMeasure();
        } else if (level === 1 && m < P.fasterMs) {
          if (++fastWindows >= 2) {
            level = 0;
            fastWindows = 0;
            restartMeasure();
          }
        } else fastWindows = 0;
      },
      plan(now) {
        const wantHold = busy(now) || level >= 2;
        if (wantHold && (phase === "run" || phase === "in")) {
          phaseFrom = patch;
          phase = "out";
          phaseAt = now;
        } else if (!wantHold && (phase === "held" || phase === "out")) {
          thaw(now);
          phaseFrom = patch;
          phase = "in";
          phaseAt = now;
          restartMeasure();
        }
        if (phase === "out") {
          patch = Math.max(0, phaseFrom - (now - phaseAt) / P.fadeOutMs);
          if (patch === 0) {
            phase = "held";
            freeze(now);
            // the last frame, without the patch, stays on the canvas
            lastDraw = now;
            return { draw: true, t: clock(now), patch: 0 };
          }
        } else if (phase === "in") {
          patch = Math.min(1, phaseFrom + (now - phaseAt) / P.fadeInMs);
          if (patch === 1) phase = "run";
        }
        // held (input, or still for good at level 2): the last frame, without the patch, is on the canvas
        if (phase === "held") return { draw: false, t: clock(now), patch: 0 };
        const fps = P.fps[Math.min(level, P.fps.length - 1)];
        if (now - lastDraw < 1000 / fps - 2) return { draw: false, t: clock(now), patch };
        lastDraw = now;
        return { draw: true, t: clock(now), patch };
      },
      /** The layer's rest (layer.js setRest): the cloth's clock stops while resting, so it goes on without a jump. */
      rest(on, now) {
        if (on) freeze(now);
        else if (phase !== "held") thaw(now);
      },
      get level() {
        return level;
      },
      get held() {
        return phase === "held";
      },
    };
  }

  g.__wwtMeshPace = { createMeshPace, PACE };
})();
