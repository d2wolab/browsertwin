/**
 * Chaos verdict criteria. Do not "fix" the test when these fire — report BUG.
 */

/**
 * @param {{ events: any[], budgetMs: number, startedAt: number }} run
 */
export function judgeRun(run) {
  const bugs = [];
  let stall = false;
  let crash = false;
  let unexplainedHandoff = false;

  for (const ev of run.events) {
    const cli = ev.cli;
    if (!cli) continue;
    const detail = cli.result || ev.result || {};
    if (cli.timedOut || detail.timedOut) {
      stall = true;
      bugs.push({
        code: null,
        kind: ev.id,
        reason: "stall: CLI timed out (≥ step budget)",
        seed: run.seed,
        step: ev.step,
      });
    }
    if (detail.crashLike || (cli.code !== 0 && cli.code !== null && /fatal|segfault/i.test(detail.stderrTail || ""))) {
      crash = true;
      bugs.push({
        code: null,
        kind: ev.id,
        reason: "crash-like CLI/daemon output",
        seed: run.seed,
        step: ev.step,
        stderr: detail.stderrTail,
      });
    }
  }

  // Heuristic: KILL.chrome* recover must eventually succeed (code 0) within short run
  for (const ev of run.events) {
    const isKillChrome =
      ev.id === "kill.chrome" ||
      ev.id === "KILL.chrome" ||
      ev.id === "KILL.chrome_mid_cmd" ||
      ev.id === "KILL.double_kill" ||
      ev.id === "KILL.recover_assert_meta" ||
      ev.action === "kill.chrome";
    if (isKillChrome && ev.cli && ev.cli.code !== 0 && !ev.cli.timedOut && !ev.skipped) {
      bugs.push({
        code: null,
        kind: ev.id,
        reason: `Chrome kill recovery failed (exit ${ev.cli.code})`,
        seed: run.seed,
        step: ev.step,
        stderr: ev.cli.result?.stderrTail || ev.result?.stderrTail,
        sev: "crash",
      });
    }
  }

  // Bootstrap must succeed (skip if already recorded as stall/crash above)
  const boot = run.events.find((e) => e.id === "bootstrap");
  if (boot && boot.cli && boot.cli.code !== 0 && !bugs.some((b) => b.kind === "bootstrap")) {
    bugs.push({
      kind: "bootstrap",
      reason: `bootstrap exit ${boot.cli.code}`,
      seed: run.seed,
      step: boot.step,
      stderr: boot.cli.result?.stderrTail || boot.result?.stderrTail,
    });
  }

  // Deduplicate identical kind+step+reason
  const seen = new Set();
  const uniq = [];
  for (const b of bugs) {
    const k = `${b.kind}|${b.step}|${b.reason}`;
    if (seen.has(k)) continue;
    seen.add(k);
    uniq.push(b);
  }
  bugs.length = 0;
  bugs.push(...uniq);

  const ok = bugs.length === 0;
  return {
    ok,
    stall,
    crash,
    unexplainedHandoff,
    bugs,
    summary: {
      steps: run.events.length,
      byKind: tally(run.events.map((e) => e.id)),
      durationMs: Date.now() - run.startedAt,
    },
  };
}

function tally(ids) {
  const m = {};
  for (const id of ids) m[id] = (m[id] || 0) + 1;
  return m;
}

/**
 * Assign BUG-n numbers and format inbox lines.
 * @param {any[]} bugs
 * @param {{ seed: number, reproCmd: string, nextBug: number }} meta
 */
export function formatBugReports(bugs, meta) {
  let n = meta.nextBug;
  const lines = [];
  const assigned = [];
  for (const b of bugs) {
    const id = `BUG-${n++}`;
    assigned.push({ ...b, id });
    lines.push(
      [
        `### ${id} (chaos)`,
        `- **seed**: \`${meta.seed}\``,
        `- **kind / step**: \`${b.kind}\` @ step ${b.step}`,
        `- **reason**: ${b.reason}`,
        `- **repro**: \`${meta.reproCmd}\``,
        b.stderr ? `- **stderr tail**:\n\`\`\`\n${String(b.stderr).slice(0, 600)}\n\`\`\`` : null,
      ]
        .filter(Boolean)
        .join("\n"),
    );
  }
  return { assigned, markdown: lines.join("\n\n"), nextBug: n };
}
