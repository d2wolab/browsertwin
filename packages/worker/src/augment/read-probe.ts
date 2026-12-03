/**
 * Read probes with arguments (`tables`, `pairs`, `text`; sources in `@wwt/protocol` read-probes.ts), run by the
 * daemon in its own isolated world of the tab through the `pageProbe` IPC call (worker-main installs the source).
 * Never the SDK's `page.cdp`: that activates the tab, drops every snapshot ref after each call and is stall-watched.
 *
 * @module
 */
import { refProbeExpression, type ReadProbeKind, type RefProbeArgs } from "@wwt/protocol";

/** Longest wait of one read probe. */
export const READ_PROBE_TIMEOUT_MS = 15_000;

/** `{ value }` or `{ error }` (the daemon's reason). */
export type ReadProbeAnswer = { value: unknown } | { error: string };
type ReadSource = (targetId: string, probe: ReadProbeKind, args: Record<string, unknown>) => Promise<ReadProbeAnswer>;
let source: ReadSource | undefined;

/** Installs (or removes) the read probe source. */
export function setReadProbeSource(s: ReadSource | undefined): void {
  source = s;
}

/**
 * Runs one read probe for `page`; `undefined` when there is no daemon source or the handle has no target id yet
 * (the caller then reads another way).
 */
export async function readProbe(page: unknown, probe: ReadProbeKind, args: Record<string, unknown>): Promise<ReadProbeAnswer | undefined> {
  let target: unknown;
  try {
    target = (page as { targetId?: unknown } | undefined)?.targetId;
  } catch {
    target = undefined;
  }
  if (!source || typeof target !== "string" || !target) return undefined;
  return source(target, probe, args);
}

type CdpLike = { cdp?: (method: string, params?: Record<string, unknown>) => Promise<unknown> };

/**
 * One `ref` lookup (explaining a failed ref, an empty snapshot, a fallback's result) in the daemon's isolated world
 * of the tab. It must not go through the SDK's `page.cdp`: every call of that drops all snapshot refs, so a hint for
 * one stale ref made the other, still valid, refs stale too. Without a daemon source (unit tests, other hosts) it
 * falls back to `page.cdp`. `undefined` on any failure.
 */
export async function refProbe(page: CdpLike, args: RefProbeArgs): Promise<unknown> {
  const answer = await readProbe(page, "ref", args as unknown as Record<string, unknown>);
  if (answer) return "value" in answer ? answer.value : undefined;
  const expression = refProbeExpression(args);
  if (typeof expression !== "string" || typeof page.cdp !== "function") return undefined;
  const tree = (await page.cdp("Page.getFrameTree")) as { frameTree?: { frame?: { id?: string } } };
  const frameId = tree?.frameTree?.frame?.id;
  if (!frameId) return undefined;
  const world = (await page.cdp("Page.createIsolatedWorld", { frameId, worldName: "wwt-refs" })) as { executionContextId?: number };
  if (typeof world?.executionContextId !== "number") return undefined;
  const r = (await page.cdp("Runtime.evaluate", { contextId: world.executionContextId, expression, returnByValue: true })) as { result?: { value?: unknown } };
  return r?.result?.value;
}
