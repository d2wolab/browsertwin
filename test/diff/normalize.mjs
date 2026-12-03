/**
 * Normalisation + comparison of SDK snapshot() text — the single source of truth
 * for "do two snapshots agree?". Used by the golden tests.
 *
 * Rules (applied in this order; every rule is switchable through `options`):
 *  1. Header / footer: lines before the first `root` line and non-grammar lines after it
 *     (the SDK's header and viewport-overflow hint) are dropped from the tree and returned
 *     in `notes`. They are not compared.
 *  2. Empty text: `text ""` (and whitespace-only text) lines are removed, like the SDK does.
 *     Whitespace inside text is collapsed (`\s+` → one space) and trimmed.
 *  3. refId renumbering: `[ref=N]` is rewritten to 1..K by order of appearance. The original
 *     numbers are returned in `refMap` (new → old) so refs[] can be joined back.
 *  4. backendNodeId and frameId never appear in the text; in refs[] they are dropped.
 *  5. `url=` values: the origin of every URL that equals one of `options.origins` (default:
 *     any http(s)://127.0.0.1:PORT / localhost:PORT) is replaced by `<origin>`, so two runs
 *     on different fixture-server ports agree.
 *  6. `loc=`: `locMode` "presence" (default: keep only that a loc exists), "kind" (css/href/role
 *     prefix), "full" (verbatim), "none" (drop).
 *  7. Optional `compact` (default false): collapse an unnamed single-child `container`
 *     the way the SDK's compactSnapshotContent does — only needed when comparing a *raw*
 *     native snapshot with an SDK-post-processed one.
 *
 * Metrics (compareSnapshots): line match rate (LCS / max lines), role-vocabulary match
 * (Jaccard of role sets), ref count difference (|a-b| / max), loc presence difference.
 */

/** @typedef {{locMode?: "presence"|"kind"|"full"|"none", origins?: string[], compact?: boolean, keepEmptyText?: boolean}} NormalizeOptions */

const LOCAL_ORIGIN = /\bhttps?:\/\/(?:127\.0\.0.1|localhost|\[::1\]):\d+/g;
// The reference output quotes names verbatim: inner `"` and `\` are NOT escaped, so names are never JSON-parsed.
// Greedy: the name runs to the last `"` that is followed by nothing or by ` [ref=|loc=|url=…]`.
const LINE = /^((?: {2})*)([a-z][a-z0-9_]*)(?: "(.*)")?(?: \[((?:ref|loc|url)=.*)\])?$/s;

/** @returns {{indent:number, role:string, name?:string, meta?:Record<string,string>}|null} */
function parseLine(line) {
  const m = LINE.exec(line);
  if (!m) return null;
  let meta;
  if (m[4] !== undefined) {
    meta = {};
    for (const part of m[4].split(/, (?=(?:ref|loc|url)=)/)) { const eq = part.indexOf("="); meta[part.slice(0, eq)] = part.slice(eq + 1); }
  }
  return { indent: m[1].length, role: m[2], name: m[3], meta };
}

/**
 * @param {string} content raw or SDK snapshot text
 * @param {NormalizeOptions} [options]
 * @returns {{lines: string[], notes: string[], refMap: number[], refCount: number, locCount: number, roles: string[]}}
 */
export function normalizeSnapshot(content, options = {}) {
  const { locMode = "presence", origins, compact = false, keepEmptyText = false } = options;
  const raw = String(content).replace(/\r\n/g, "\n").split("\n");
  if (raw.length && raw[raw.length - 1] === "") raw.pop();

  const notes = [];
  const parsed = [];
  let started = false;
  for (const line of raw) {
    if (!started) {
      if (/^root(?: |$)/.test(line)) started = true;
      else { if (line.trim()) notes.push(line); continue; }
    }
    const p = parseLine(line);
    if (!p) { notes.push(line); continue; }
    parsed.push(p);
  }

  /** @type {{depth:number, role:string, name?:string, meta?:Record<string,string>}[]} */
  let nodes = parsed.map((p) => ({ depth: p.indent / 2, role: p.role, name: p.name, meta: p.meta }));

  if (!keepEmptyText) {
    nodes = nodes.filter((n) => !(n.role === "text" && (n.name === undefined || n.name.trim() === "") && !n.meta?.ref));
  }
  for (const n of nodes) if (typeof n.name === "string") n.name = n.name.replace(/\s+/g, " ").trim();
  if (compact) nodes = compactContainers(nodes);

  const refMap = [];
  let locCount = 0;
  const roles = new Set();
  const originSet = origins?.length ? new Set(origins.map((o) => o.replace(/\/+$/, ""))) : null;
  const rewriteOrigin = (value) =>
    originSet
      ? [...originSet].reduce((acc, o) => acc.split(o).join("<origin>"), value)
      : value.replace(LOCAL_ORIGIN, "<origin>");

  const lines = nodes.map((n) => {
    roles.add(n.role);
    let out = "  ".repeat(n.depth) + n.role;
    if (n.name !== undefined) out += " \"" + n.name + "\"";
    if (n.meta) {
      const parts = [];
      if (n.meta.ref !== undefined) { refMap.push(Number(n.meta.ref)); parts.push(`ref=${refMap.length}`); }
      if (n.meta.loc !== undefined) {
        locCount++;
        if (locMode === "presence") parts.push("loc");
        else if (locMode === "kind") parts.push(`loc=${n.meta.loc.split(":")[0]}`);
        else if (locMode === "full") parts.push(`loc=${rewriteOrigin(n.meta.loc)}`);
      }
      if (n.meta.url !== undefined) parts.push(`url=${rewriteOrigin(n.meta.url)}`);
      if (parts.length) out += ` [${parts.join(", ")}]`;
    }
    return out;
  });
  return { lines, notes, refMap, refCount: refMap.length, locCount, roles: [...roles].sort() };
}

function compactContainers(nodes) {
  // Collapse an unnamed, ref-less container that has exactly one child: re-parent the child.
  const out = [];
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    if (n.role === "container" && n.name === undefined && !n.meta) {
      const kids = [];
      for (let j = i + 1; j < nodes.length && nodes[j].depth > n.depth; j++) if (nodes[j].depth === n.depth + 1) kids.push(j);
      if (kids.length === 1) {
        // remove this line, pull its whole subtree one level up
        for (let j = i + 1; j < nodes.length && nodes[j].depth > n.depth; j++) nodes[j] = { ...nodes[j], depth: nodes[j].depth - 1 };
        continue;
      }
    }
    out.push(n);
  }
  return out;
}

/** Longest-common-subsequence length of two string arrays (O(n*m), fine for ≤ ~5k lines). */
export function lcsLength(a, b) {
  if (!a.length || !b.length) return 0;
  let prev = new Uint32Array(b.length + 1);
  let cur = new Uint32Array(b.length + 1);
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) cur[j] = a[i - 1] === b[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], cur[j - 1]);
    [prev, cur] = [cur, prev];
    cur.fill(0);
  }
  return prev[b.length];
}

/**
 * @param {string} expected  e.g. the reference CLI's snapshot content
 * @param {string} actual    e.g. wwt-lite snapshot content
 * @param {NormalizeOptions} [options]
 * @returns {{lineMatchRate:number, roleVocabMatch:number, refCountDiff:number, locPresenceDiff:number,
 *   expectedLines:number, actualLines:number, onlyExpected:string[], onlyActual:string[]}}
 */
export function compareSnapshots(expected, actual, options = {}) {
  const e = normalizeSnapshot(expected, options);
  const a = normalizeSnapshot(actual, options);
  const lcs = lcsLength(e.lines, a.lines);
  const max = Math.max(e.lines.length, a.lines.length);
  const eRoles = new Set(e.roles), aRoles = new Set(a.roles);
  const union = new Set([...eRoles, ...aRoles]);
  const inter = [...eRoles].filter((r) => aRoles.has(r)).length;
  const countSet = (lines) => {
    const m = new Map();
    for (const l of lines) m.set(l, (m.get(l) ?? 0) + 1);
    return m;
  };
  const ec = countSet(e.lines), ac = countSet(a.lines);
  const diffOf = (x, y) => [...x].flatMap(([line, n]) => Array(Math.max(0, n - (y.get(line) ?? 0))).fill(line));
  const maxRefs = Math.max(e.refCount, a.refCount);
  return {
    lineMatchRate: max === 0 ? 1 : lcs / max,
    roleVocabMatch: union.size === 0 ? 1 : inter / union.size,
    refCountDiff: maxRefs === 0 ? 0 : Math.abs(e.refCount - a.refCount) / maxRefs,
    locPresenceDiff: Math.abs(e.locCount - a.locCount),
    expectedLines: e.lines.length,
    actualLines: a.lines.length,
    onlyExpected: diffOf(ec, ac).slice(0, 50),
    onlyActual: diffOf(ac, ec).slice(0, 50),
  };
}

/**
 * Normalises the `refs[]` array of a snapshot result: drops backendNodeId/frameId, renumbers
 * refId through `refMap` (from normalizeSnapshot) and keeps role/name/loc-presence.
 * @param {{refId:number, role?:string, name?:string, loc?:string}[]} refs
 * @param {number[]} refMap new index (1-based) → old refId, from normalizeSnapshot
 */
export function normalizeRefs(refs, refMap) {
  const oldToNew = new Map(refMap.map((old, i) => [old, i + 1]));
  return refs
    .filter((r) => oldToNew.has(r.refId))
    .map((r) => ({ refId: oldToNew.get(r.refId), role: r.role ?? "", name: r.name ?? "", hasLoc: typeof r.loc === "string" && r.loc !== "" }))
    .sort((x, y) => x.refId - y.refId);
}

/**
 * Generic text normalisation for CLI / error-object diffing in tests:
 * product name, version, absolute paths, timestamps, PIDs, Space ids, ports, temp names.
 * @param {string} text
 * @param {{extra?: [RegExp|string, string][]}} [opts]
 */
export function normalizeText(text, opts = {}) {
  let t = String(text).replace(/\r\n/g, "\n");
  const rules = [
    [/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?/g, "<time>"],
    // Marker text (`[<cli>:…]`) stays verbatim (guard/app parse it). Any `<name>-browser` CLI and btwin.
    [/(?<!\[)\b(?:[a-z]+-browser|btwin)(?:\.exe|\.cmd)?\b/g, "<cli>"],
    [/(?<!\[)\b[a-z]+-browserd\b/g, "<cli>"],
    [/\b\d+\.\d+\.\d+(?:\.\d+)?(?:[-+][\w.]+)?\b/g, "<ver>"],
    [/\b(?:[A-Za-z]:)?(?:[\\/][\w.@~-]+){2,}[\\/]?/g, "<path>"],
    [/\bpid[= :]\d+/gi, "pid=<pid>"],
    [/\bspace[ _-]?id[= :]"?\d+"?/gi, "spaceId=<id>"],
    [/\b(?:127\.0\.0\.1|localhost):\d+/g, "<host>"],
    [/\b\d+(?:\.\d+)?ms\b/g, "<ms>"],
  ];
  for (const [re, rep] of [...rules, ...(opts.extra ?? [])]) t = t.replace(re, rep);
  return t;
}
