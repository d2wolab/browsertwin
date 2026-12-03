/**
 * Option lists of native `<select>` elements (BrowserTwin addition; the compat format shows only the selected
 * text). Read in the isolated world only, one call per document, capped per select.
 * The result fills the `options …` line the renderer reserves under each select ref.
 * @module
 */
import type { CdpCall } from "@wwt/protocol";
import type { RenderedRef } from "./render.js";
import type { LocatorDoc, WorldCache } from "./locator.js";

/** Options listed per select; the rest is counted (`… +N more`). */
export const MAX_OPTIONS = 30;

const OPTIONS_FN = `function(max, ...els) {
  // JSON string literal (quotes, backslashes, controls escaped): an option label cannot forge snapshot text.
  const q = (s) => JSON.stringify(String(s).replace(/[\\s\\u00a0]+/g, " ").trim()).replace(/[\\u007f-\\u009f\\u2028\\u2029]/g, (c) => "\\\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
  return els.map((el) => {
    if (!el || el.localName !== "select") return null;
    const all = [...el.options];
    const parts = all.slice(0, max).map((o) => q(o.label || o.text) + (o.selected ? " (selected)" : "") + (o.disabled ? " (disabled)" : ""));
    if (all.length > max) parts.push("… +" + (all.length - max) + " more");
    return parts.length ? parts.join(", ") : "(none)";
  });
}`;

const GROUP = "wwt-snapshot-opt";

/** refId -> rendered option list, for refs marked `sel`. Docs not in `docs` are skipped. */
export async function computeOptions(cdp: CdpCall, worlds: WorldCache, refs: readonly RenderedRef[], docs: readonly LocatorDoc[]): Promise<Map<number, string>> {
  const out = new Map<number, string>();
  const byDoc = new Map<number, RenderedRef[]>();
  for (const r of refs) {
    if (!r.sel) continue;
    let list = byDoc.get(r.doc);
    if (!list) byDoc.set(r.doc, (list = []));
    list.push(r);
  }
  const docByIndex = new Map(docs.map((d) => [d.doc, d]));
  await Promise.all(
    [...byDoc].map(async ([doc, list]) => {
      const d = docByIndex.get(doc);
      if (!d) return;
      const run = async (ctxId: number) => {
        const objs = await Promise.all(
          list.map((r) =>
            cdp("DOM.resolveNode", { backendNodeId: r.backendNodeId, executionContextId: ctxId, objectGroup: GROUP }, d.sessionId)
              .then((x: { object: { objectId?: string } }) => x.object.objectId)
              .catch(() => undefined),
          ),
        );
        try {
          const res = await cdp(
            "Runtime.callFunctionOn",
            {
              functionDeclaration: OPTIONS_FN,
              executionContextId: ctxId,
              arguments: [{ value: MAX_OPTIONS }, ...objs.map((objectId) => (objectId ? { objectId } : { value: null }))],
              returnByValue: true,
              silent: true,
            },
            d.sessionId,
          );
          const values = (res as { result?: { value?: unknown } }).result?.value;
          if (Array.isArray(values)) values.forEach((v, i) => typeof v === "string" && out.set(list[i]!.refId, v));
        } finally {
          await cdp("Runtime.releaseObjectGroup", { objectGroup: GROUP }, d.sessionId).catch(() => undefined);
        }
      };
      try {
        await run(await worlds.get(cdp, d.sessionId, d.frameId));
      } catch {
        worlds.invalidate(d.sessionId, d.frameId);
        await run(await worlds.get(cdp, d.sessionId, d.frameId));
      }
    }),
  );
  return out;
}
