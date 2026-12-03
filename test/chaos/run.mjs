#!/usr/bin/env node
/**
 * Seeded chaos runner.
 *
 * Catalog mode (33-c continuous):
 *   node test/chaos/run.mjs --seed S --cycles K [--per-cycle 12] [--ui rich] [--grid 0|1]
 *
 * Budget mode (legacy short wall-clock):
 *   node test/chaos/run.mjs --seed S --budget-ms MS
 *
 * --soak-2h sets a 2h budget (documented; not default).
 * Local fixtures only. No packages/ edits.
 */
import { writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRng } from "./lib/rng.mjs";
import {
  KINDS,
  pickKind,
  sampleCycleKinds,
  formatKindCatalog,
  listGroups,
  assertCatalogShape,
  cycleSeed,
  kindById,
  EXPECTED_KIND_COUNT,
} from "./lib/kinds.mjs";
import { createChaosServer } from "./lib/server.mjs";
import { createSession, stopSession, runScript, readState, writeState, daemonLog } from "./lib/harness.mjs";
import { executeKind, bootstrapScript, takeOverScript, parseResult } from "./lib/actions.mjs";
import { judgeRun, formatBugReports } from "./lib/judge.mjs";
import { evaluateUxHooks, summarizeUx } from "./lib/ux-hooks.mjs";
import { buildAttemptsTable, formatAttemptsMarkdown } from "./lib/summary.mjs";
import { withRealBrowserLock } from "../lib/realbrowser-lock.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const DEFAULT_BUDGET_MS = 180_000;
const SOAK_2H_MS = 2 * 60 * 60 * 1000;

function parseArgs(argv) {
  const o = {
    seed: undefined,
    budgetMs: null,
    soak2h: false,
    steps: undefined,
    cycles: null,
    perCycle: 12,
    ui: "rich",
    grid: "0",
    headless: false,
    groups: null,
    kinds: null,
    listKinds: false,
    out: null,
    nextBug: 1,
    allowNotImpl: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--seed") o.seed = argv[++i];
    else if (a === "--budget-ms") o.budgetMs = Number(argv[++i]);
    else if (a === "--soak-2h") {
      o.soak2h = true;
      o.budgetMs = SOAK_2H_MS;
    } else if (a === "--steps") o.steps = Number(argv[++i]);
    else if (a === "--cycles") o.cycles = Number(argv[++i]);
    else if (a === "--per-cycle") o.perCycle = Number(argv[++i]);
    else if (a === "--ui") o.ui = argv[++i];
    else if (a === "--grid") o.grid = argv[++i];
    else if (a === "--headless") o.headless = true;
    else if (a === "--groups") o.groups = argv[++i].split(",").map((s) => s.trim()).filter(Boolean);
    else if (a === "--kinds") o.kinds = argv[++i].split(",").map((s) => s.trim()).filter(Boolean);
    else if (a === "--list-kinds") o.listKinds = true;
    else if (a === "--allow-not-impl") o.allowNotImpl = true;
    else if (a === "--out") o.out = argv[++i];
    else if (a === "--next-bug") o.nextBug = Number(argv[++i]);
    else if (a === "--help" || a === "-h") o.help = true;
  }
  // Default: short continuous catalog run when no budget/cycles given
  if (o.cycles == null && o.budgetMs == null && !o.soak2h) {
    o.cycles = 3;
    o.budgetMs = DEFAULT_BUDGET_MS;
  } else if (o.cycles != null && o.budgetMs == null) {
    o.budgetMs = DEFAULT_BUDGET_MS;
  } else if (o.budgetMs == null) {
    o.budgetMs = DEFAULT_BUDGET_MS;
  }
  return o;
}

function help() {
  const shape = assertCatalogShape();
  console.log(`wwt-lite chaos runner

  node test/chaos/run.mjs [options]

Catalog: ${shape.kinds} kinds · ${shape.groups} groups · shape_ok=${shape.ok}

Options:
  --seed N            root PRNG seed (required for repro)
  --cycles K          continuous catalog cycles (default 3)
  --per-cycle N       kinds sampled per cycle (default 12)
  --budget-ms MS      wall-clock cap (default ${DEFAULT_BUDGET_MS})
  --soak-2h           2h budget (long soak; not default)
  --ui / --grid       WWT_UI_STYLE / WWT_GRID
  --groups G-own,…    restrict sample groups
  --kinds id,id       force kinds (skip sampling)
  --list-kinds        print the kind catalog
  --out path.json     write result JSON
`);
}

async function maybeTakeover(session, events, stepRef) {
  const st = readState(session);
  if (!(st.needsTakeover && st.spaceId)) return;
  const r = await runScript(session, `s${stepRef.n}-auto-takeover`, takeOverScript(st.spaceId), { timeoutMs: 30_000 });
  const result = parseResult(r);
  writeState(session, { needsTakeover: false });
  events.push({
    step: stepRef.n++,
    id: "OWN.takeback_spam",
    action: "human.takeover",
    ms: r.ms,
    cli: { ...r, result },
    result,
    auto: true,
  });
}

async function interleaveAgent(ctx, events, stepRef) {
  const kind = { id: "AGENT.snap", group: "G-nav", weight: 1, impl: "agent.snapshot" };
  // Use catalog-shaped synthetic for interleave
  const ev = await executeKind(ctx, { id: "agent.interleave", impl: "agent.snapshot", group: "G-nav" });
  events.push({ step: stepRef.n++, ...ev, id: "agent.interleave" });
  void kind;
}

async function runOnce(args) {
  const rootRng = createRng(args.seed);
  const seed = rootRng.seed;
  const startedAt = Date.now();
  let daemonLogText = "";
  const deadline = startedAt + args.budgetMs;
  const shape = assertCatalogShape();

  const server = createChaosServer();
  const { baseUrl, port } = await server.listen(0);
  const session = createSession({
    seed,
    uiStyle: args.ui,
    grid: args.grid,
    headless: args.headless,
  });

  const events = [];
  const uxEvents = [];
  const stepRef = { n: 0 };
  let fatal = null;
  const cycles = args.cycles ?? 1;

  const reproCmd = `node test/chaos/run.mjs --seed ${seed} --cycles ${cycles} --per-cycle ${args.perCycle} --budget-ms ${Math.min(args.budgetMs, 180_000)} --ui ${args.ui} --grid ${args.grid}${args.headless ? " --headless" : ""}`;

  console.log(
    JSON.stringify({
      phase: "start",
      seed,
      cycles,
      perCycle: args.perCycle,
      budgetMs: args.budgetMs,
      soak2h: args.soak2h,
      ui: args.ui,
      grid: args.grid,
      headless: args.headless,
      baseUrl,
      serverName: session.serverName,
      catalog: { kinds: shape.kinds, groups: shape.groups, ok: shape.ok, expected: EXPECTED_KIND_COUNT },
      repro: reproCmd,
    }),
  );

  try {
    const boot = await runScript(session, "bootstrap", bootstrapScript(baseUrl), { timeoutMs: 120_000 });
    const bootParsed = parseResult(boot);
    if (bootParsed.space?.spaceId) writeState(session, { spaceId: bootParsed.space.spaceId });
    events.push({
      step: stepRef.n++,
      id: "bootstrap",
      ms: boot.ms,
      cli: { ...boot, result: bootParsed },
      result: bootParsed,
    });
    if (boot.timedOut || boot.code !== 0) {
      fatal = { reason: "bootstrap failed", code: boot.code, stderr: boot.stderr };
    }

    if (!fatal) {
      const pre = await executeKind(
        { session, baseUrl, server, rng: rootRng, step: stepRef.n },
        { id: "WIN.new_window", group: "G-win", impl: "win.new", weight: 1 },
      );
      events.push({ step: stepRef.n++, ...pre });
    }

    for (let c = 0; c < cycles && !fatal && Date.now() < deadline; c++) {
      const cSeed = cycleSeed(seed, c);
      const cRng = createRng(cSeed);
      let cycleKinds;
      if (args.kinds?.length) {
        cycleKinds = args.kinds.map((id) => kindById(id)).filter(Boolean);
      } else {
        cycleKinds = sampleCycleKinds(cRng, args.perCycle, {
          groups: args.groups,
          preferImpl: !args.allowNotImpl,
        });
      }

      console.log(JSON.stringify({ phase: "cycle", cycle: c, cycleSeed: cSeed, kinds: cycleKinds.map((k) => k.id) }));

      for (const kind of cycleKinds) {
        if (Date.now() >= deadline) break;
        await maybeTakeover(session, events, stepRef);

        // Soft-limit chrome kills in short continuous runs
        if (
          kind.id.startsWith("KILL.") &&
          events.filter((e) => String(e.id).startsWith("KILL.")).length >= 1 &&
          args.budgetMs < 600_000
        ) {
          events.push({
            step: stepRef.n++,
            id: kind.id,
            skipped: "kill-cap-short-run",
            cycle: c,
            cycleSeed: cSeed,
          });
          continue;
        }

        try {
          const ctx = { session, baseUrl, server, rng: cRng, step: stepRef.n };
          const evStart = Date.now();
          const ev = await executeKind(ctx, kind);
          ev.at = evStart;
          ev.cycle = c;
          ev.cycleSeed = cSeed;
          events.push({ step: stepRef.n++, ...ev });

          const ux = evaluateUxHooks(kind, ev);
          for (const u of ux) {
            uxEvents.push({ ...u, kind: kind.id, step: ev.step ?? stepRef.n - 1, cycle: c });
            if (u.status === "fail") {
              // surfaced via judge if also stall/crash; record note on event
              ev.uxFail = u;
            }
          }

          process.stdout.write(
            JSON.stringify({
              phase: "step",
              cycle: c,
              step: events.at(-1).step,
              id: ev.id,
              action: ev.action,
              ms: ev.ms,
              code: ev.cli?.code,
              timedOut: ev.cli?.timedOut,
              skipped: ev.skipped,
            }) + "\n",
          );

          // Interleave a light agent command between chaos injects (33-b spirit)
          if (!ev.skipped && Date.now() < deadline) {
            await interleaveAgent(ctx, events, stepRef);
          }
        } catch (e) {
          fatal = { reason: String(e && e.message || e), kind: kind.id };
          events.push({ step: stepRef.n++, id: kind.id, error: fatal.reason, cycle: c, cycleSeed: cSeed });
          break;
        }
      }
    }

    // Budget-fill mode: if cycles done early and budget remains, keep sampling
    while (!fatal && Date.now() < deadline && args.cycles == null) {
      await maybeTakeover(session, events, stepRef);
      const kind = pickKind(rootRng, { groups: args.groups, preferImpl: true });
      const ev = await executeKind({ session, baseUrl, server, rng: rootRng, step: stepRef.n }, kind);
      events.push({ step: stepRef.n++, ...ev });
      const ux = evaluateUxHooks(kind, ev);
      for (const u of ux) uxEvents.push({ ...u, kind: kind.id, step: events.at(-1).step });
      if (Date.now() >= deadline) break;
    }
  } finally {
    // stopSession removes the data root and the daemon log with it: keep the text for the result folder.
    daemonLogText = daemonLog(session);
    await stopSession(session);
    await server.close();
  }

  const verdict = judgeRun({ events, budgetMs: args.budgetMs, startedAt, seed });
  // UX hard fails (stall/crash already in judge); add UX fail notes as defects when status=fail
  for (const u of uxEvents.filter((x) => x.status === "fail")) {
    if (!verdict.bugs.some((b) => b.kind === u.kind && String(b.reason).includes(u.uxId))) {
      verdict.ok = false;
      verdict.bugs.push({
        kind: u.kind,
        reason: `UX ${u.uxId} fail: ${u.note}`,
        seed,
        step: u.step,
        sev: "misclick",
      });
    }
  }
  if (fatal) {
    verdict.ok = false;
    verdict.bugs.push({
      kind: fatal.kind || "bootstrap",
      reason: fatal.reason,
      seed,
      step: 0,
      stderr: fatal.stderr,
      sev: "crash",
    });
  }

  const bugFmt = formatBugReports(verdict.bugs, { seed, reproCmd, nextBug: args.nextBug });
  const attemptsTable = buildAttemptsTable({ events, bugs: bugFmt.assigned, seed, uxEvents });
  const attemptsMd = formatAttemptsMarkdown(attemptsTable);
  const uxSummary = summarizeUx(uxEvents);

  const result = {
    seed,
    ok: verdict.ok,
    catalog: shape,
    cycles,
    perCycle: args.perCycle,
    soak2h: args.soak2h,
    budgetMs: args.budgetMs,
    durationMs: Date.now() - startedAt,
    ui: args.ui,
    grid: args.grid,
    headless: args.headless,
    baseUrl: `http://127.0.0.1:${port}`,
    summary: verdict.summary,
    attemptsTable,
    attemptsMarkdown: attemptsMd,
    uxSummary,
    uxEvents: uxEvents.slice(0, 200),
    bugs: bugFmt.assigned,
    bugMarkdown: bugFmt.markdown,
    repro: reproCmd,
    events: events.map((e) => ({
      step: e.step,
      id: e.id,
      action: e.action,
      ms: e.ms,
      code: e.cli?.code,
      timedOut: e.cli?.timedOut,
      skipped: e.skipped,
      killed: e.killed,
      at: e.at ? new Date(e.at).toISOString() : undefined,
      crashLoopRetry: e.crashLoopRetry,
      quick: e.quick,
      sinceLastKillMs: e.sinceLastKillMs,
      goneMs: e.goneMs,
      stderrTail: e.cli && e.cli.code ? String(e.cli.stderr ?? "").slice(-400) : undefined,
      error: e.error,
      cycle: e.cycle,
      cycleSeed: e.cycleSeed,
      auto: e.auto,
    })),
  };

  const outPath =
    args.out ||
    join(here, "results", `catalog-seed-${seed}-c${cycles}-ui${args.ui}-grid${args.grid}.json`);
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, JSON.stringify(result, null, 2));
  if (daemonLogText) writeFileSync(outPath.replace(/\.json$/, "") + ".daemon.log", daemonLogText);

  console.log("\n" + attemptsMd + "\n");
  console.log(
    JSON.stringify({
      phase: "done",
      ok: result.ok,
      bugs: result.bugs.length,
      kinds: shape.kinds,
      groups: shape.groups,
      kindsTouched: attemptsTable.kindsTouched,
      attempts: attemptsTable.totals.attempts,
      defects: attemptsTable.totals.defects,
      ux: uxSummary,
      out: outPath,
      durationMs: result.durationMs,
    }),
  );
  if (!result.ok) {
    console.error(bugFmt.markdown || "FAIL");
    return { result, exitCode: 1 };
  }
  return { result, exitCode: 0 };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    help();
    process.exit(0);
  }
  if (args.listKinds) {
    console.log(formatKindCatalog());
    const shape = assertCatalogShape();
    if (!shape.ok) {
      console.error("CATALOG SHAPE MISMATCH", shape);
      process.exit(2);
    }
    process.exit(0);
  }

  const { exitCode } = await withRealBrowserLock(
    { owner: "wwt-lite chaos", timeoutMs: Math.max(args.budgetMs + 120_000, 300_000) },
    async () => runOnce(args),
  );
  process.exitCode = exitCode;
}

main().catch((e) => {
  console.error(e);
  process.exit(2);
});
