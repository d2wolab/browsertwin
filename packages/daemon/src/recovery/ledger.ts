/**
 * Page-label carry-over for restored Spaces.
 *
 * The SDK keeps a script's page labels (`p1`, `p2` …) in a ledger file per Space and browser instance in its
 * state dir (`BTWIN_STATE_DIR`, `packages/sdk/src/page-ledger.ts`):
 * `space-<spaceId>@<instance>.<seq>.json`, where `<instance>` is `browser-host:<pid of the script's parent>`
 * (the daemon) with every character outside `[A-Za-z0-9_-]` replaced by `-`. Every write creates the next
 * numbered version with an exclusive create (`wx`); the highest version that parses is current.
 *
 * A restore reopens the tabs, so they get new CDP target ids, and the SDK's next reconcile would drop every
 * label whose target is gone. {@link remapPageLedger} writes a new version in which each label points at the
 * reopened tab instead (same protocol as the SDK: next sequence number, `wx`, retry on a concurrent write).
 * Labels of tabs that were not reopened are dropped like the SDK's reconcile drops them (they stay in
 * `usedLabels`, so they are never reused). Element refs from old snapshots are dropped: the page was reloaded.
 *
 * Only the fields this module changes are touched; everything else of the SDK's ledger is copied as is.
 * The SDK is not modified.
 *
 * @module
 */

import { readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** SDK ledger instance id of a daemon (`runtimeInstanceId` in the SDK: `browser-host:${process.ppid}` of the script). */
export function ledgerInstanceId(daemonPid: number): string {
  return `browser-host:${daemonPid}`;
}

const scope = (instance: string): string => `@${instance.replace(/[^A-Za-z0-9_-]/g, "-")}`;

/** What to remap. */
export interface LedgerRemap {
  /** SDK state dir. */
  dir: string;
  /** Instance id the old ledger was written under. */
  fromInstance: string;
  /** Instance id the scripts of this daemon use. */
  toInstance: string;
  fromSpaceId: number;
  toSpaceId: number;
  /** Old target id → reopened target id. */
  targets: ReadonlyMap<string, string>;
}

/** Result of {@link remapPageLedger}. */
export interface LedgerRemapResult {
  /** Labels now pointing at a reopened tab. */
  kept: string[];
  /** Labels whose tab was not reopened. */
  dropped: string[];
}

interface VersionFile {
  seq: number;
  path: string;
}

async function versions(dir: string, spaceId: number, instance: string): Promise<VersionFile[]> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return [];
    throw error;
  }
  const pattern = new RegExp(`^space-${spaceId}${scope(instance)}(?:\\.(\\d+))?\\.json$`);
  return names
    .flatMap((name) => {
      const m = pattern.exec(name);
      return m ? [{ seq: m[1] ? Number(m[1]) : 0, path: join(dir, name) }] : [];
    })
    .sort((a, b) => b.seq - a.seq);
}

type Ledger = Record<string, unknown> & {
  browserInstanceId?: unknown;
  spaceId?: unknown;
  pages?: Record<string, Record<string, unknown>>;
  unmanagedTargets?: Record<string, unknown>;
  retainedTargets?: unknown;
};

async function current(dir: string, spaceId: number, instance: string): Promise<{ ledger?: Ledger; files: VersionFile[] }> {
  const files = await versions(dir, spaceId, instance);
  for (const file of files) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readFile(file.path, "utf8"));
    } catch {
      continue; // gone, being written, or truncated: the SDK skips it too
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { files };
    const ledger = parsed as Ledger;
    if (ledger.spaceId !== spaceId) return { files };
    if (typeof ledger.browserInstanceId === "string" && ledger.browserInstanceId !== instance) return { files };
    if (!ledger.pages || typeof ledger.pages !== "object" || Array.isArray(ledger.pages)) return { files };
    return { ledger, files };
  }
  return { files };
}

function remapped(ledger: Ledger, o: LedgerRemap): { ledger: Ledger; result: LedgerRemapResult } {
  const out: Ledger = structuredClone(ledger);
  out.spaceId = o.toSpaceId;
  out.browserInstanceId = o.toInstance;
  const result: LedgerRemapResult = { kept: [], dropped: [] };
  const pages: Record<string, Record<string, unknown>> = {};
  for (const [label, page] of Object.entries(out.pages ?? {})) {
    const next = typeof page?.targetId === "string" ? o.targets.get(page.targetId) : undefined;
    if (!next) {
      result.dropped.push(label);
      continue;
    }
    const copy: Record<string, unknown> = { ...page, targetId: next };
    delete copy.refs; // refs of a snapshot of the page before the reload
    pages[label] = copy;
    result.kept.push(label);
  }
  out.pages = pages;
  if (out.unmanagedTargets && typeof out.unmanagedTargets === "object" && !Array.isArray(out.unmanagedTargets)) {
    const unmanaged: Record<string, unknown> = {};
    for (const [targetId, origin] of Object.entries(out.unmanagedTargets)) {
      const next = o.targets.get(targetId);
      if (next) unmanaged[next] = origin;
    }
    out.unmanagedTargets = unmanaged;
  }
  if (Array.isArray(out.retainedTargets)) {
    out.retainedTargets = out.retainedTargets.flatMap((t) => (typeof t === "string" && o.targets.has(t) ? [o.targets.get(t)!] : []));
  }
  return { ledger: out, result };
}

/**
 * Writes a version of the Space's ledger whose labels point at the reopened tabs.
 * @returns `undefined` when there is no ledger for the old Space (no script labelled pages in it).
 */
export async function remapPageLedger(o: LedgerRemap): Promise<LedgerRemapResult | undefined> {
  const sameFile = o.fromInstance === o.toInstance && o.fromSpaceId === o.toSpaceId;
  for (let attempt = 0; attempt < 8; attempt++) {
    const source = await current(o.dir, o.fromSpaceId, o.fromInstance);
    if (!source.ledger) return undefined;
    const { ledger, result } = remapped(source.ledger, o);
    const dest = sameFile ? source.files : await versions(o.dir, o.toSpaceId, o.toInstance);
    const seq = (dest[0]?.seq ?? 0) + 1;
    const path = join(o.dir, `space-${o.toSpaceId}${scope(o.toInstance)}.${seq}.json`);
    try {
      await writeFile(path, `${JSON.stringify(ledger, null, 2)}\n`, { encoding: "utf8", flag: "wx", mode: 0o600 });
    } catch (error) {
      if ((error as { code?: string }).code === "EEXIST") continue; // a script wrote meanwhile: reload
      throw error;
    }
    // Superseded versions (best effort, like the SDK). A ledger moved from another instance or id is removed there.
    const stale = sameFile ? source.files : [...dest, ...source.files];
    await Promise.all(stale.map((f) => rm(f.path, { force: true }).catch(() => undefined)));
    return result;
  }
  throw new Error(`page ledger of Space ${o.toSpaceId} kept changing; labels not carried over`);
}
