// ext/mesh-pace.js: when the rich layer's cloth mesh is drawn (35-e2e-rest: the mesh on the page's main thread
// slowed the agent's wheel acks from ~50 ms to ~300 ms on a Windows PC).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const src = readFileSync(new URL("../ext/mesh-pace.js", import.meta.url), "utf8");
function load() {
  const ctx = vm.createContext({});
  vm.runInContext(src, ctx);
  return ctx.__wwtMeshPace;
}
const { createMeshPace, PACE } = load();

/** Runs frames every `step` ms from `from` to `to`, feeding `costMs` for each drawn one; returns the plans. */
function run(p, from, to, { step = 1000 / 60, costMs = 1 } = {}) {
  const out = [];
  for (let now = from; now < to; now += step) {
    const plan = p.plan(now);
    if (plan.draw) p.cost(costMs);
    out.push({ now, ...plan });
  }
  return out;
}
const drawn = (plans) => plans.filter((x) => x.draw);

test("mesh pace: an idle page draws at 30 fps with the full pointer patch and a running clock (fast PC: unchanged)", () => {
  const p = createMeshPace();
  const plans = run(p, 0, 2000, { costMs: 2 });
  const d = drawn(plans);
  assert.ok(d.length >= 55 && d.length <= 61, `about 60 frames in 2 s, got ${d.length}`);
  assert.ok(d.every((x) => x.patch === 1), "full patch");
  assert.ok(Math.abs(d.at(-1).t - d.at(-1).now / 1000) < 1e-9, "the clock is real time");
  assert.equal(p.level, 0, "2 ms frames never lower the rate");
});

test("mesh pace: agent input fades the patch out, holds the cloth, then fades back in from the same clock (no jump)", () => {
  const p = createMeshPace();
  run(p, 0, 1000);
  p.input(1000);
  const during = run(p, 1000, 1000 + PACE.holdMs - 20);
  const fade = drawn(during).filter((x) => x.patch < 1);
  assert.ok(fade.length >= 3, "the patch fades over a few frames, not at once");
  for (let i = 1; i < fade.length; i++) assert.ok(fade[i].patch <= fade[i - 1].patch, "fading out");
  assert.equal(fade.at(-1).patch, 0, "the last drawn frame has no patch");
  const afterFade = during.filter((x) => x.now > 1000 + PACE.fadeOutMs + 40);
  assert.ok(afterFade.length > 10 && afterFade.every((x) => !x.draw), "nothing is drawn while held");
  assert.ok(p.held);
  const frozenT = afterFade.at(-1).t;
  assert.ok(afterFade.every((x) => x.t === frozenT), "the clock stands still while held");

  const resume = run(p, 1000 + PACE.holdMs + 1, 1000 + PACE.holdMs + 600);
  const r = drawn(resume);
  assert.ok(Math.abs(r[0].t - frozenT) < 0.05, `the cloth goes on from where it stopped (${r[0].t} vs ${frozenT})`);
  assert.ok(r[0].patch < 0.2, "the patch starts faint");
  for (let i = 1; i < r.length; i++) assert.ok(r[i].patch >= r[i - 1].patch, "fading in");
  assert.equal(r.at(-1).patch, 1, "full patch again");
  assert.ok(!p.held);
});

test("mesh pace: input signs keep the hold going; a mousemove alone never starts one", () => {
  const p = createMeshPace();
  run(p, 0, 500);
  p.extend(500); // the person's mouse
  assert.ok(drawn(run(p, 500, 900)).every((x) => x.patch === 1), "no hold from a mousemove");
  p.input(900);
  // a long scroll: ticks every 250 ms for 3 s, mousemoves in between
  for (let at = 900; at < 3900; at += 250) {
    run(p, at, at + 125);
    p.extend(at + 125);
    run(p, at + 125, at + 250);
    p.input(at + 250);
  }
  assert.ok(p.held, "still held during the scroll");
  const after = run(p, 3900, 3900 + PACE.holdMs + 400);
  assert.ok(drawn(after).length > 0, "drawn again once the input stops");
});

test("mesh pace: a slow PC drops to 15 fps, then holds still; it never goes below that", () => {
  const p = createMeshPace();
  run(p, 0, 2000, { costMs: 9.6 }); // measured: 9.6 ms median at 1024x768 on the Windows PC
  assert.equal(p.level, 1, "9.6 ms frames → 15 fps");
  const d = drawn(run(p, 2000, 4000, { costMs: 9.6 }));
  assert.ok(d.length >= 27 && d.length <= 31, `about 30 frames in 2 s, got ${d.length}`);
  assert.equal(p.level, 1, "9.6 ms is under the 12 ms still threshold");

  const q = createMeshPace();
  run(q, 0, 6000, { costMs: 17 });
  assert.equal(q.level, 2);
  assert.ok(q.held, "held still");
  const still = run(q, 6000, 8000, { costMs: 17 });
  assert.ok(still.every((x) => !x.draw && x.patch === 0), "nothing more is drawn");
  q.input(8000);
  assert.ok(run(q, 8000, 9500).every((x) => !x.draw), "input and its end do not restart a still cloth");
});

test("mesh pace: 15 fps goes back to 30 fps after two fast windows; warm-up frames and fading frames are not judged", () => {
  const p = createMeshPace();
  run(p, 0, 2000, { costMs: 8 });
  assert.equal(p.level, 1);
  run(p, 2000, 3000, { costMs: 2 });
  assert.equal(p.level, 1, "one fast window is not enough");
  run(p, 3000, 6000, { costMs: 2 });
  assert.equal(p.level, 0);

  const w = createMeshPace();
  // a slow first moments (page load) only: warm-up then fast
  for (let i = 0; i < PACE.warmup; i++) {
    w.plan(i * 34);
    w.cost(50);
  }
  run(w, PACE.warmup * 34, 4000, { costMs: 2 });
  assert.equal(w.level, 0, "warm-up frames do not count");
});

test("mesh pace: the layer's rest stops the cloth's clock and it goes on from there", () => {
  const p = createMeshPace();
  const before = drawn(run(p, 0, 1000)).at(-1).t;
  p.rest(true, 1000);
  // nothing is drawn at rest (the layer stops its frame loop); 60 s later the clock is where it stopped
  p.rest(false, 61000);
  const after = drawn(run(p, 61000, 61100))[0].t;
  assert.ok(after - before < 0.2, `no jump after a minute at rest: ${before} → ${after}`);
});
