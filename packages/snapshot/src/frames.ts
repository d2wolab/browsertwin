/**
 * Maps snapshot documents (main frame + iframe documents found in APC) to CDP frame ids and
 * the session that owns each document.
 *
 * APC includes OOPIF content inline under the iframe node, with DOM node ids from the OOPIF's
 * renderer. Each iframe element's `frameId` comes from `DOM.describeNode` on the parent
 * document's session; the child document's session is the OOPIF session when the daemon lists
 * one for that frame id, otherwise the parent's session (same-process frame).
 *
 * @module
 */
import type { CdpCall } from "@wwt/protocol";
import type { DocInfo } from "./render.js";

/** Resolved document. */
export interface ResolvedDoc {
  doc: number;
  frameId: string;
  sessionId: string;
  /** True when the document lives in an out-of-process iframe target. */
  oopif: boolean;
}

/**
 * Resolves frame ids/sessions for `wanted` documents (and their ancestors).
 * Documents that cannot be resolved (frame gone, redacted) are left out.
 */
export async function resolveDocs(
  cdp: CdpCall,
  docs: readonly DocInfo[],
  wanted: ReadonlySet<number>,
  pageSessionId: string,
  mainFrameId: string,
  frameSessions: ReadonlyMap<string, string>,
): Promise<Map<number, ResolvedDoc>> {
  const out = new Map<number, ResolvedDoc>();
  out.set(0, { doc: 0, frameId: mainFrameId, sessionId: pageSessionId, oopif: false });
  const need = new Set<number>();
  for (const w of wanted) for (let d = w; d > 0; d = docs[d]!.parent) need.add(d);
  // Resolve level by level (parents first); describeNode calls of one level run in parallel.
  let pending = [...need].sort((a, b) => a - b);
  while (pending.length) {
    const ready = pending.filter((d) => out.has(docs[d]!.parent));
    if (!ready.length) break;
    await Promise.all(ready.map(async (d) => {
      const info = docs[d]!;
      const parent = out.get(info.parent)!;
      try {
        const r = await cdp("DOM.describeNode", { backendNodeId: info.ownerDomId }, parent.sessionId);
        const frameId: string | undefined = r?.node?.frameId;
        if (!frameId) return;
        const oopifSession = frameSessions.get(frameId);
        out.set(d, { doc: d, frameId, sessionId: oopifSession ?? parent.sessionId, oopif: !!oopifSession });
      } catch {
        // Frame owner vanished between APC and now: leave unresolved.
      }
    }));
    // Attempted documents leave the queue; children of a failed one never become ready.
    pending = pending.filter((d) => !ready.includes(d));
  }
  return out;
}
