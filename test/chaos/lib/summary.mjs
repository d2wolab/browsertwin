/**
 * Attempts/defects summary table.
 */
import { KINDS } from "./kinds.mjs";

/**
 * @param {{ events: any[], bugs: any[], seed: number, uxEvents?: any[] }} run
 */
export function buildAttemptsTable(run) {
  const byId = new Map();
  for (const k of KINDS) {
    byId.set(k.id, {
      kind: k.id,
      group: k.group,
      attempts: 0,
      defects: 0,
      skipped: 0,
      top_sev: "",
      last_seed: "",
      note: k.impl ? "" : "not_impl",
    });
  }

  const sevRank = { crash: 5, stall: 4, "false-takeover": 3, misclick: 2, leftover: 1 };

  for (const ev of run.events) {
    if (!ev.id || ev.id === "bootstrap" || ev.id === "agent.interleave") continue;
    const row = byId.get(ev.id);
    if (!row) continue;
    if (ev.skipped) {
      row.skipped += 1;
      row.note = String(ev.skipped);
      continue;
    }
    row.attempts += 1;
    row.last_seed = String(ev.cycleSeed ?? run.seed);
  }

  for (const b of run.bugs || []) {
    const row = byId.get(b.kind);
    if (!row) continue;
    row.defects += 1;
    const sev = b.sev || (String(b.reason).includes("stall") ? "stall" : String(b.reason).includes("crash") ? "crash" : "leftover");
    if (!row.top_sev || (sevRank[sev] || 0) > (sevRank[row.top_sev] || 0)) row.top_sev = sev;
    row.note = b.id || row.note;
    row.last_seed = String(b.seed ?? run.seed);
  }

  const rows = [...byId.values()].filter((r) => r.attempts || r.defects || r.skipped);
  const touched = rows.filter((r) => r.attempts > 0).length;
  const totalAttempts = rows.reduce((a, r) => a + r.attempts, 0);
  const totalDefects = rows.reduce((a, r) => a + r.defects, 0);
  let maxSev = "";
  for (const r of rows) {
    if ((sevRank[r.top_sev] || 0) > (sevRank[maxSev] || 0)) maxSev = r.top_sev;
  }

  const totals = {
    kind: "TOTAL",
    group: "—",
    attempts: totalAttempts,
    defects: totalDefects,
    top_sev: maxSev || "—",
    last_seed: String(run.seed),
    note: `${touched} / ${KINDS.length} kinds_touched/total`,
  };

  return { rows, totals, kindsTotal: KINDS.length, kindsTouched: touched };
}

export function formatAttemptsMarkdown(table) {
  const lines = [
    "| kind | group | attempts | defects | top_sev | last_seed | note |",
    "|---|---|---|---|---|---|---|",
  ];
  for (const r of table.rows.sort((a, b) => b.attempts - a.attempts || a.kind.localeCompare(b.kind))) {
    lines.push(
      `| ${r.kind} | ${r.group} | ${r.attempts} | ${r.defects} | ${r.top_sev || "—"} | ${r.last_seed || "—"} | ${r.note || ""} |`,
    );
  }
  const t = table.totals;
  lines.push(
    `| ${t.kind} | ${t.group} | ${t.attempts} | ${t.defects} | ${t.top_sev} | ${t.last_seed} | ${t.note} |`,
  );
  return lines.join("\n");
}
