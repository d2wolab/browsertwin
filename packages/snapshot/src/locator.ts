/**
 * Stable locators (`loc=`), computed and verified in an isolated world only (no main-world
 * queries, so the page cannot read or tamper with them). A locator is emitted only when it matches exactly one element across every document
 * of the snapshot and that element is the ref's node.
 *
 * Matching runs through open shadow roots too (css:/href: locators are emitted for open-shadow
 * elements). Candidate order (checked by the compat goldens): `css:tag[name="…"]`, `css:tag[aria-label="…"]`,
 * `href:<path>` (anchors; same-origin URLs as path+query+hash), then `role:<role>[name="…"]`
 * when the (role, name) pair is unique among the snapshot's refs.
 *
 * @module
 */
import type { CdpCall } from "@wwt/protocol";
import type { RenderedRef } from "./render.js";

/**
 * Shared isolated-world helpers. `keysOf(el)` yields the element's own candidate locators in
 * priority order; `index()` walks the document and every open shadow root once and counts how
 * many elements produce each key. A key's count equals how many elements its selector matches,
 * so uniqueness checks are one O(n) walk instead of one query per candidate.
 */
const LIB = `
  const q = (v) => String(v).replace(/["\\\\]/g, "\\\\$&");
  const hrefOf = (el) => {
    let h = el.href;
    try { const u = new URL(h); if (u.origin !== "null" && u.origin === location.origin) h = u.pathname + u.search + u.hash; } catch (e) {}
    return h;
  };
  function keysOf(el) {
    const out = [];
    const tag = el.localName;
    const name = el.getAttribute("name");
    if (name) out.push("css:" + tag + '[name="' + q(name) + '"]');
    const label = el.getAttribute("aria-label");
    if (label) out.push("css:" + tag + '[aria-label="' + q(label) + '"]');
    if ((tag === "a" || tag === "area") && el.hasAttribute("href") && typeof el.href === "string" && el.href) out.push("href:" + hrefOf(el));
    return out;
  }
  function index() {
    const m = new Map();
    let anchors = 0;
    const visit = (root) => {
      for (const el of root.querySelectorAll("*")) {
        for (const k of keysOf(el)) { m.set(k, (m.get(k) || 0) + 1); if (k.charCodeAt(0) === 104) anchors++; }
        if (el.shadowRoot) visit(el.shadowRoot);
      }
    };
    visit(document);
    m.anchors = anchors;
    return m;
  }
  function reachable(el) {
    for (let r = el.getRootNode(); r !== document; r = r.host.getRootNode()) {
      if (!(r instanceof ShadowRoot) || r.mode !== "open") return false;
    }
    return true;
  }
`;

/** Pass 1: candidates of the given elements with their match count in this document. */
const CANDIDATES_FN = `function(...els) {${LIB}
  const m = index();
  const rows = els.map((el) => {
    if (!el || el.nodeType !== 1) return [];
    const own = reachable(el);
    return keysOf(el).map((k) => { const n = m.get(k) || 0; return [k, n, own && n === 1]; });
  });
  return { rows, anchors: m.anchors };
}`;

/** Pass 2 (multi-document snapshots): how many elements each locator matches in this document. */
const COUNT_FN = `function(locs) {${LIB}
  const m = index();
  return locs.map((k) => m.get(k) || 0);
}`;

/** One document reachable for locator work. */
export interface LocatorDoc {
  doc: number;
  sessionId: string;
  frameId: string;
}

/** Caches isolated-world execution contexts per (session, frame). */
export class WorldCache {
  private readonly worlds = new Map<string, Promise<number>>();

  constructor(private readonly worldName = "wwt-snapshot") {}

  get(cdp: CdpCall, sessionId: string, frameId: string): Promise<number> {
    const key = `${sessionId}|${frameId}`;
    let p = this.worlds.get(key);
    if (!p) {
      p = cdp("Page.createIsolatedWorld", { frameId, worldName: this.worldName, grantUniveralAccess: false }, sessionId)
        .then((r: { executionContextId: number }) => r.executionContextId);
      p.catch(() => this.worlds.delete(key));
      this.worlds.set(key, p);
    }
    return p;
  }

  invalidate(sessionId: string, frameId: string): void {
    this.worlds.delete(`${sessionId}|${frameId}`);
  }
}

const GROUP = "wwt-snapshot-loc";

type Cand = [loc: string, count: number, same: boolean];

async function withWorld<T>(cdp: CdpCall, worlds: WorldCache, d: LocatorDoc, fn: (ctxId: number) => Promise<T>): Promise<T> {
  try {
    return await fn(await worlds.get(cdp, d.sessionId, d.frameId));
  } catch (e) {
    // The context dies on navigation; recreate once.
    worlds.invalidate(d.sessionId, d.frameId);
    return fn(await worlds.get(cdp, d.sessionId, d.frameId));
  }
}

/**
 * Computes verified locators for `refs`. Returns refId -> locator. Refs whose document is not
 * in `docs` get no locator.
 */
export async function computeLocators(
  cdp: CdpCall,
  worlds: WorldCache,
  refs: readonly RenderedRef[],
  docs: readonly LocatorDoc[],
  stats?: { anchors: number },
): Promise<Map<number, string>> {
  const byDoc = new Map<number, RenderedRef[]>();
  for (const r of refs) {
    if (!r.cand) continue;
    let list = byDoc.get(r.doc);
    if (!list) byDoc.set(r.doc, (list = []));
    list.push(r);
  }
  const docByIndex = new Map(docs.map((d) => [d.doc, d]));
  // Pass 1, per document: candidates of its own refs, counted in that document.
  const cands = new Map<number, Cand[]>(); // refId -> candidates
  await Promise.all([...byDoc].map(async ([doc, list]) => {
    const d = docByIndex.get(doc);
    if (!d) return;
    await withWorld(cdp, worlds, d, async (ctxId) => {
      const objs = await Promise.all(list.map((r) =>
        cdp("DOM.resolveNode", { backendNodeId: r.backendNodeId, executionContextId: ctxId, objectGroup: GROUP }, d.sessionId)
          .then((x: { object: { objectId?: string } }) => x.object.objectId)
          .catch(() => undefined)));
      try {
        const res = await cdp("Runtime.callFunctionOn", {
          functionDeclaration: CANDIDATES_FN,
          executionContextId: ctxId,
          arguments: objs.map((objectId) => (objectId ? { objectId } : { value: null })),
          returnByValue: true,
          silent: true,
          objectGroup: GROUP,
        }, d.sessionId);
        if (res.exceptionDetails) return;
        const rows: Cand[][] = res.result.value?.rows ?? [];
        if (stats) stats.anchors += Number(res.result.value?.anchors) || 0;
        list.forEach((r, i) => cands.set(r.refId, rows[i] ?? []));
      } finally {
        cdp("Runtime.releaseObjectGroup", { objectGroup: GROUP }, d.sessionId).catch(() => {});
      }
    });
  }));

  // Pass 2: count every candidate in the other documents (global uniqueness).
  const elsewhere = new Map<string, number>(); // `${doc}|${loc}` -> count in docs other than `doc`
  if (docs.length > 1) {
    const all = [...new Set([...cands.values()].flat().map((c) => c[0]))];
    if (all.length) {
      const perDoc = await Promise.all(docs.map((d) => withWorld(cdp, worlds, d, async (ctxId) => {
        const res = await cdp("Runtime.callFunctionOn", {
          functionDeclaration: COUNT_FN, executionContextId: ctxId, arguments: [{ value: all }], returnByValue: true, silent: true,
        }, d.sessionId);
        return (res.result?.value ?? []) as number[];
      }).catch(() => all.map(() => -1))));
      for (const d of docs) {
        all.forEach((loc, i) => {
          let n = 0;
          docs.forEach((o, j) => { if (o.doc !== d.doc) { const c = perDoc[j]![i]!; n += c < 0 ? 1 : c; } });
          elsewhere.set(`${d.doc}|${loc}`, n);
        });
      }
    }
  }

  // role:<role>[name="…"] fallback when the pair is unique among refs (it names the node itself).
  const roleCount = new Map<string, number>();
  for (const r of refs) if (r.name) { const k = `${r.role}\u0000${r.name}`; roleCount.set(k, (roleCount.get(k) ?? 0) + 1); }

  const out = new Map<number, string>();
  for (const r of refs) {
    const list = cands.get(r.refId) ?? [];
    let chosen: string | undefined;
    for (const [loc, count, same] of list) {
      if (count === 1 && same && (elsewhere.get(`${r.doc}|${loc}`) ?? 0) === 0) { chosen = loc; break; }
    }
    if (!chosen && r.name && roleCount.get(`${r.role}\u0000${r.name}`) === 1 && (cands.has(r.refId) || r.ua)) {
      chosen = `role:${r.role}[name="${r.name.replace(/["\\]/g, "\\$&")}"]`;
    }
    if (chosen) out.set(r.refId, chosen);
  }
  return out;
}

/**
 * Cost bound for `href:` locators. The SDK checks every locator it receives again in the page: for each `href:`
 * locator it parses every `a[href]` of the document, twice (count, then element), about 1.4 µs per locator and
 * anchor and pass. A page with 8,000 links and 300 href locators therefore spends 7+ s in that check
 * (measured: `page.snapshot()` 9 s against 0.2 s without locators). The work is bounded to `locators × anchors ≤
 * budget` (default 200,000, about half a second) by keeping the `href:` locators of the first refs in ref order and
 * leaving the later ones without `loc=`; refs themselves are unchanged and the other locator kinds are not
 * touched. Pages up to a few hundred links are not affected.
 */
export const DEFAULT_LOCATOR_WORK_BUDGET = 200_000;

/** `locs` without the `href:` locators past the budget (see {@link DEFAULT_LOCATOR_WORK_BUDGET}); `budget` 0 = no bound. */
export function limitHrefLocators(locs: ReadonlyMap<number, string>, refs: readonly RenderedRef[], anchors: number, budget: number): { locs: Map<number, string>; dropped: number } {
  if (budget <= 0 || anchors <= 0) return { locs: new Map(locs), dropped: 0 };
  const allowed = Math.max(1, Math.floor(budget / anchors));
  const out = new Map<number, string>();
  let kept = 0;
  let dropped = 0;
  for (const r of refs) {
    const loc = locs.get(r.refId);
    if (loc === undefined) continue;
    if (loc.startsWith("href:") && ++kept > allowed) {
      dropped++;
      continue;
    }
    out.set(r.refId, loc);
  }
  return { locs: out, dropped };
}
