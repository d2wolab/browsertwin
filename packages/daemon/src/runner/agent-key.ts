/**
 * Agent keys: which agent (or shell) a script run comes from, so `taskSpace("<name>")` reopens a space by name only
 * for the caller that made it. First match wins:
 * 1. `BTWIN_AGENT_ID` / `WWT_AGENT_ID` (the CLI sends a hash of it, never the value);
 * 2. the `--session` id;
 * 3. the CLI's nearest ancestor process that is not a shell: `proc:<pid>:<start time>`. An agent that runs each
 *    command in a fresh shell (Claude Code's Bash) keeps one key for its whole session; a person's terminal keys by
 *    the terminal app.
 * Only the pid and the start time go into a key. Command lines, environment values and process names are not stored
 * (names only decide whether a process is a shell). When the process table cannot be read (no `ps`, PowerShell
 * missing or slower than {@link procTableTimeoutMs} twice on Windows), the caller has no key: it can open spaces by id, and a name match never reopens.
 *
 * @module
 */

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";

/** One process: parent, start time (opaque text), executable name. */
export interface ProcInfo {
  ppid: number;
  start: string;
  name: string;
}

/** Process table by pid. */
export type ProcTable = Map<number, ProcInfo>;

/** Processes skipped while walking up: shells and command wrappers. */
const PASS_THROUGH = /^(-?(sh|bash|zsh|fish|dash|ksh|mksh|tcsh|csh|nu|elvish|xonsh|pwsh|powershell|cmd)|env|sudo|doas|nohup|timeout|xargs|script|btwin|wwt-browser|btwin-cli)(\.exe)?$/i;

/** Hash for an explicit agent id (the value itself is never kept). */
export function hashAgentId(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

/**
 * Key from the ancestry of `pid` (the CLI process itself): its nearest ancestor that is not a shell or wrapper.
 * @returns `proc:<pid>:<start>`, or undefined when the table has no usable ancestor.
 */
export function agentKeyFromTable(pid: number, table: ProcTable, maxDepth = 16): string | undefined {
  let current = table.get(pid);
  for (let depth = 0; current && depth < maxDepth; depth += 1) {
    const parentPid = current.ppid;
    if (!parentPid || parentPid <= 1) return undefined;
    const parent = table.get(parentPid);
    if (!parent) return undefined;
    const base = parent.name.split(/[\\/]/).pop() ?? parent.name;
    // (a start time can be missing on Windows for a process that has just started; such a process is no key)
    if (!PASS_THROUGH.test(base)) return parent.start ? `proc:${parentPid}:${parent.start}` : undefined;
    current = parent;
  }
  return undefined;
}

/** Parses `ps -A -o pid=,ppid=,lstart=,comm=` (lstart is five words: `Mon Nov 23 10:08:01 2026`). */
export function parsePs(text: string): ProcTable {
  const table: ProcTable = new Map();
  for (const line of text.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+\s+\S+\s+\d+\s+[\d:]+\s+\d{4})\s+(.+?)\s*$/.exec(line);
    if (m) table.set(Number(m[1]), { ppid: Number(m[2]), start: m[3].replace(/\s+/g, " "), name: m[4] });
  }
  return table;
}

/**
 * Parses the tab-separated PowerShell listing: pid, parent pid, creation time (ISO), name. A row without a creation
 * time is kept (start ""): Windows can list a process that has just started without one, and dropping the row broke
 * the walk up through the fresh `cmd.exe` wrappers of a CLI call (the caller then had no key).
 */
export function parseWindows(text: string): ProcTable {
  const table: ProcTable = new Map();
  for (const line of text.split(/\r?\n/)) {
    const [pid, ppid, start, name] = line.split("\t");
    if (/^\d+$/.test(pid ?? "") && /^\d+$/.test(ppid ?? "") && name) table.set(Number(pid), { ppid: Number(ppid), start: start ?? "", name });
  }
  return table;
}

const WINDOWS_SCRIPT =
  "Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate,Name | ForEach-Object { \"$($_.ProcessId)`t$($_.ParentProcessId)`t$(if ($_.CreationDate) { $_.CreationDate.ToString('o') })`t$($_.Name)\" }";

/**
 * Time allowed for one read of the process table (ms). Windows reads it through PowerShell, which took 0.5–2.0 s
 * on an idle Windows 11 PC and more under load; with 3 s the read timed out for a whole end-to-end run there, every caller
 * lost its key, and each `taskSpace("<name>")` opened "<name> (2)" instead of reopening. A late key is
 * better than none, so Windows gets longer and {@link readProcTable} tries twice.
 */
export function procTableTimeoutMs(platform: NodeJS.Platform = process.platform): number {
  return platform === "win32" ? 15_000 : 3000;
}

/** Reads the process table, or undefined (no tool, error, timeout). Windows: a failed read is tried once more. */
export async function readProcTable(platform: NodeJS.Platform = process.platform, timeoutMs = procTableTimeoutMs(platform)): Promise<ProcTable | undefined> {
  const first = await readProcTableOnce(platform, timeoutMs);
  return first || platform !== "win32" ? first : readProcTableOnce(platform, timeoutMs);
}

function readProcTableOnce(platform: NodeJS.Platform, timeoutMs: number): Promise<ProcTable | undefined> {
  const [cmd, args, parse] =
    platform === "win32"
      ? (["powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_SCRIPT], parseWindows] as const)
      : (["ps", ["-A", "-o", "pid=,ppid=,lstart=,comm="], parsePs] as const);
  return new Promise((resolve) => {
    try {
      execFile(cmd, [...args], { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, windowsHide: true, env: { ...process.env, LC_ALL: "C", LANG: "C" } }, (error, stdout) => {
        if (error) return resolve(undefined);
        const table = parse(String(stdout));
        resolve(table.size > 0 ? table : undefined);
      });
    } catch {
      resolve(undefined);
    }
  });
}

/** Where a run's key comes from (see the module comment). */
export interface AgentKeySource {
  /** Hash of `BTWIN_AGENT_ID`. */
  agentId?: string;
  /** `--session` id. */
  session?: string;
  /** CLI process id. */
  pid?: number;
}

/**
 * Resolves the key lazily: the process table is read only when a name lookup or a new space needs it.
 * @param read Reads the process table (replaceable in tests).
 */
export function lazyAgentKey(source: AgentKeySource, read: () => Promise<ProcTable | undefined> = () => readProcTable()): () => Promise<string | undefined> {
  if (source.agentId) {
    const key = `id:${source.agentId}`;
    return () => Promise.resolve(key);
  }
  if (source.session) {
    const key = `session:${source.session}`;
    return () => Promise.resolve(key);
  }
  const pid = source.pid;
  if (!pid) return () => Promise.resolve(undefined);
  let memo: Promise<string | undefined> | undefined;
  // A table that was read but gives no key may have been taken while the CLI's own wrappers were still starting
  // (seen on Windows): read once more before the caller goes without a key.
  const resolve = async (): Promise<string | undefined> => {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const table = await read();
      if (!table) return undefined;
      const key = agentKeyFromTable(pid, table);
      if (key) return key;
    }
    return undefined;
  };
  return () => (memo ??= resolve().catch(() => undefined));
}

/** Spaces made through `createTaskSpace`, by agent key. One per host (a test process can run several daemons). */
export class AgentSpaces {
  private readonly made = new Map<number, { key: string; name: string }>();
  /** Told about every record (the recovery journal keeps the key with the Space, so a restart keeps it). */
  onRecord?: (id: number, key: string) => void;

  /** Records a space a run made, or one recovery restored (no key: nothing is recorded, so it never reopens by name). */
  record(id: number, name: string, key: string | undefined): void {
    if (!key) return;
    if (this.made.size > 1024) this.made.delete(this.made.keys().next().value as number);
    this.made.set(id, { key, name });
    try {
      this.onRecord?.(id, key);
    } catch {
      // the journal reports its own failures
    }
  }

  /** Records still waiting for their caller's key (see {@link recordLater}). */
  private readonly pending = new Set<Promise<void>>();

  /**
   * Records a space as soon as the caller's key is known, without making the caller wait for it. On Windows the
   * key needs a process-table read through PowerShell (0.5–2 s); waiting for it made every `taskSpace("<new name>")`
   * take about 2.4 s instead of 0.5 s. Until the record is in, {@link settled} holds back name questions, so the
   * same caller opening the same name from another process still finds its space (and does not open "<name> (2)").
   */
  recordLater(id: number, name: string, key: Promise<string | undefined>): void {
    const p: Promise<void> = key
      .then((k) => this.record(id, name, k), () => undefined)
      .then(() => void this.pending.delete(p));
    this.pending.add(p);
  }

  /** Resolves once every record that was pending when it was called is in. */
  async settled(): Promise<void> {
    if (this.pending.size > 0) await Promise.all([...this.pending]);
  }

  /** Spaces made under `key`, with the name they were made with. */
  mine(key: string | undefined): { id: number; name: string }[] {
    if (!key) return [];
    return [...this.made].filter(([, v]) => v.key === key).map(([id, v]) => ({ id, name: v.name }));
  }
}

const registries = new WeakMap<object, AgentSpaces>();

/** The {@link AgentSpaces} of `host`. */
export function agentSpacesOf(host: object): AgentSpaces {
  let r = registries.get(host);
  if (!r) registries.set(host, (r = new AgentSpaces()));
  return r;
}
