# Chaos suite

Seeded random stress against a **local fixture HTTP server** and an isolated `wwt-browser` daemon.  
**No real-service or public diagnostic sites.** Product code under `packages/` is not modified.

## Quick start

```bash
# Continuous catalog run weighted sample N kinds × K cycles
node test/chaos/run.mjs --seed 42 --cycles 3 --per-cycle 12 --ui rich --grid 0
```

Headful (DISPLAY) and Xvfb:

```bash
DISPLAY=:1 node test/chaos/run.mjs --seed 7 --cycles 3 --per-cycle 12 --ui rich --grid 1
xvfb-run -a node test/chaos/run.mjs --seed 11 --cycles 3 --per-cycle 12 --ui minimal --grid 0
```

List the catalog (130 kinds · 16 groups):

```bash
node test/chaos/run.mjs --list-kinds
```

## Flags

| Flag | Meaning |
|------|---------|
| `--seed N` | Root PRNG seed (cycle seeds = `hash(seed, cycle)`) |
| `--cycles K` | Continuous catalog cycles (**default 3**) |
| `--per-cycle N` | Weighted sample size per cycle (**default 12**) |
| `--budget-ms MS` | Wall-clock cap (**default 180000**) |
| `--soak-2h` | Set budget to **2 hours** (long soak). **Not** for default smoke |
| `--ui rich\|minimal` | `WWT_UI_STYLE` |
| `--grid 0\|1` | `WWT_GRID` |
| `--headless` | `WWT_HEADLESS=1` |
| `--groups G-own,…` | Sample only these groups |
| `--kinds id,id` | Force kind list (skip sampling) |
| `--out path.json` | Result JSON (includes attempts/defects table) |
| `--next-bug N` | Starting `BUG-n` when formatting failures |

## Coverage

**Base:** human interruption (mouse/key/wheel + handOff/takeOver), Chrome kill + recover, fixture network modes (slow/offline/flaky/redirect-loop), weird pages (huge DOM, iframe, shadow, mutating, alerts, canvas, scroll), Space races, input fuzzing, short default budget + documented `--soak-2h`.

**Window/tab:** window resize/move/minimize/restore, tab create/switch/close/reorder, zoom, back/forward/reload — injected **between** agent commands via the seeded schedule.

**Catalog:** `kinds.json` / `--list-kinds` = **130 kinds · 16 groups**. Continuous `--cycles` prints an attempts/defects table. UX hooks **U9–U14** run on tagged kinds. Unimplemented → `skipped:not_impl`.

## Repro & bugs

Every run prints a `repro` command and writes JSON under `results/`.

On **real** product failures (crash, stall ≥ step timeout, Chrome kill not recovering, bootstrap failure), the runner exits non-zero and emits `BUG-<n>` markdown. **Do not** weaken the suite to hide those — file the report with the seed and a repro.

Expected script errors (e.g. fuzz bad-ref, empty goto) are **not** counted as bugs by themselves.

## Layout

```
test/chaos/
  run.mjs           # entry
  README.md
  lib/
    rng.mjs         # mulberry32 seed
    kinds.mjs       # kind registry
    server.mjs      # local fixture HTTP only
    harness.mjs     # daemon / CLI / Chrome pid
    actions.mjs     # agent + chaos scripts
    judge.mjs       # verdict + BUG formatting
  fixtures/         # reserved
  results/          # JSON outputs (gitignored except .gitignore)
```

## Notes

- Uses `withRealBrowserLock` so it does not collide with other real-Chrome tests.
- Isolates via `--server-name` + temporary `WWT_DATA_ROOT`.
- Linux advisory smoke: one short **headful** seed and one **Xvfb** seed, mixing rich/grid on/off.
