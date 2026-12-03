/**
 * The SDK's element probes run in an isolated world instead of the page's main world.
 *
 * The SDK (`packages/sdk`) resolves selectors and locators of the top frame (and of an OOPIF
 * session's own frame) with `Runtime.evaluate` **without** a `contextId`, i.e. in the page's main world, where its
 * `__btwinQueryAllOpenShadow` helper calls `document.querySelectorAll` — a page that wraps those prototypes sees the
 * driver. This interceptor sends exactly those expressions to an isolated world the daemon
 * creates for the session's frame (`Page.createIsolatedWorld`, cached per session and re-created after a navigation),
 * on the SDK's own session so result objects belong to it.
 *
 * Scope, narrowed on purpose:
 * - Only `Runtime.evaluate` from SDK clients with no `contextId`/`uniqueContextId` whose expression is an element
 *   probe of the SDK's element resolver ({@link isElementProbe}). A script's own `page.evaluate` never matches.
 * - Results stay main-world objects. A probe that returns an element (`returnByValue: false`) is resolved to the same
 *   DOM node in the main world (`DOM.describeNode` → `DOM.resolveNode`, no script runs there), and an array of
 *   elements is rebuilt there with a literal array function (no DOM API calls). So every later SDK call on those
 *   objects (`this.value = …`, events, page-defined element properties) runs exactly as before.
 * - Values (`returnByValue: true`: counts, centers, diagnostics) come straight from the isolated world. They only read
 *   the DOM. Known difference: a page-defined JS property on an element (e.g. a custom element's `value` getter) is not
 *   visible there; the probes use it only for the text of `input[type=button|submit]` (native) and in diagnostics text.
 * - Anything unexpected (world cannot be made, result shape not convertible) falls back to the original main-world
 *   command, so behaviour is never worse than before.
 *
 * @module
 */

import type { InterceptContext, InterceptDecision } from "@wwt/protocol";

/** Name of the daemon's probe world (not visible to the page). */
export const PROBE_WORLD_NAME = "wwt-probe";

const XPATH_PROBE =
  /^document\.evaluate\("(?:[^"\\]|\\.)*", document, null, XPathResult\.(?:FIRST_ORDERED_NODE_TYPE|ORDERED_NODE_SNAPSHOT_TYPE), null\)\.(?:singleNodeValue|snapshotLength)$/;

/**
 * `true` for an element-resolver probe of the SDK: CSS, text, href, nth, cssText locators and their count, find,
 * center, actionable and diagnostic forms all embed the `__btwinQueryAllOpenShadow` helper; raw XPath selectors use one
 * of two fixed `document.evaluate(...)` forms.
 */
export function isElementProbe(expression: unknown): boolean {
  if (typeof expression !== "string") return false;
  return expression.includes("function __btwinQueryAllOpenShadow(selector)") || XPATH_PROBE.test(expression.trim());
}

interface RemoteObject {
  type?: string;
  subtype?: string;
  objectId?: string;
  value?: unknown;
}

const CONTEXT_GONE = /Cannot find context with specified id|Execution context was destroyed|uniqueContextId not found/i;

/** Per-mux probe world cache and the interceptor body. */
export class ProbeWorlds {
  private readonly worlds = new Map<string, Promise<number | undefined>>();

  /** Forgets every cached world. */
  clear(): void {
    this.worlds.clear();
  }

  /** Forgets the world of one session (detached session). */
  forget(sessionId: string): void {
    this.worlds.delete(sessionId);
  }

  /** Interceptor for `Runtime.evaluate`. */
  async intercept(ctx: InterceptContext): Promise<InterceptDecision | undefined> {
    const sid = ctx.command.sessionId;
    const params = (ctx.command.params ?? {}) as Record<string, unknown>;
    if (!sid || !ctx.targetId) return undefined;
    if (params.contextId !== undefined || params.uniqueContextId !== undefined) return undefined;
    if (!isElementProbe(params.expression)) return undefined;

    let reply: Record<string, unknown> | undefined;
    for (let attempt = 0; attempt < 2 && reply === undefined; attempt++) {
      const contextId = await this.world(ctx, sid, attempt > 0);
      if (contextId === undefined) return undefined; // no world: main world as before
      try {
        reply = (await ctx.forward("Runtime.evaluate", { ...params, contextId }, sid)) as Record<string, unknown>;
      } catch (error) {
        if (!CONTEXT_GONE.test(String((error as Error)?.message ?? error))) return undefined;
        this.worlds.delete(sid); // navigated: make a new world once
      }
    }
    if (!reply) return undefined;
    if (params.returnByValue === true || reply.exceptionDetails) return { kind: "respond", result: reply };

    const result = (reply.result ?? {}) as RemoteObject;
    const group = typeof params.objectGroup === "string" ? params.objectGroup : undefined;
    let keep = false;
    try {
      const converted = await this.toMainWorld(ctx, sid, result, group);
      if (converted) {
        keep = converted === result; // handed to the SDK as is (primitives, null, an array of nulls)
        return { kind: "respond", result: { ...reply, result: converted } };
      }
    } finally {
      if (result.objectId && !keep) void ctx.forward("Runtime.releaseObject", { objectId: result.objectId }, sid).catch(() => undefined);
    }
    return undefined; // not convertible: run the original in the main world
  }

  /** The probe world's execution context on `sid` (made once per session; `fresh` re-creates it after a navigation). */
  world(ctx: Pick<InterceptContext, "forward" | "targetId">, sid: string, fresh: boolean): Promise<number | undefined> {
    let w = fresh ? undefined : this.worlds.get(sid);
    if (!w) {
      // The frame id of a page target's main frame (and of an OOPIF target's root frame) is the target id.
      w = ctx
        .forward("Page.createIsolatedWorld", { frameId: ctx.targetId, worldName: PROBE_WORLD_NAME, grantUniveralAccess: true }, sid)
        .then((r: { executionContextId?: unknown }) => (Number.isInteger(r?.executionContextId) ? (r.executionContextId as number) : undefined))
        .catch(() => undefined);
      this.worlds.set(sid, w);
      void w.then((id) => {
        if (id === undefined && this.worlds.get(sid) === w) this.worlds.delete(sid);
      });
    }
    return w;
  }

  /** The main-world counterpart of an isolated-world result, or `undefined` when it cannot be made. */
  private async toMainWorld(ctx: InterceptContext, sid: string, result: RemoteObject, group: string | undefined): Promise<RemoteObject | undefined> {
    if (result.type !== "object") return result; // undefined, primitives
    if (result.subtype === "null") return result;
    if (result.subtype === "node" && result.objectId) return this.node(ctx, sid, result.objectId, group);
    if (result.subtype === "array" && result.objectId) return this.array(ctx, sid, result, group);
    return undefined;
  }

  private async node(ctx: InterceptContext, sid: string, objectId: string, group: string | undefined): Promise<RemoteObject | undefined> {
    const described = (await ctx.forward("DOM.describeNode", { objectId }, sid).catch(() => undefined)) as { node?: { backendNodeId?: number } } | undefined;
    const backendNodeId = described?.node?.backendNodeId;
    if (!Number.isInteger(backendNodeId)) return undefined;
    const resolved = (await ctx.forward("DOM.resolveNode", { backendNodeId, ...(group ? { objectGroup: group } : {}) }, sid).catch(() => undefined)) as
      | { object?: RemoteObject }
      | undefined;
    return resolved?.object?.objectId ? resolved.object : undefined;
  }

  private async array(ctx: InterceptContext, sid: string, isolated: RemoteObject, group: string | undefined): Promise<RemoteObject | undefined> {
    const props = (await ctx.forward("Runtime.getProperties", { objectId: isolated.objectId, ownProperties: true }, sid).catch(() => undefined)) as
      | { result?: { name: string; value?: RemoteObject }[] }
      | undefined;
    if (!props?.result) return undefined;
    const items = props.result.filter((p) => /^(0|[1-9]\d*)$/.test(p.name)).sort((a, b) => Number(a.name) - Number(b.name));
    const length = props.result.find((p) => p.name === "length")?.value?.value;
    if (typeof length !== "number" || items.length !== length || length > 1000) return undefined;
    const args: Record<string, unknown>[] = [];
    let anchor: string | undefined;
    for (const [i, item] of items.entries()) {
      if (Number(item.name) !== i) return undefined;
      const v = item.value ?? {};
      if (v.type === "object" && v.subtype === "null") {
        args.push({ value: null });
        continue;
      }
      if (v.subtype !== "node" || !v.objectId) return undefined;
      const main = await this.node(ctx, sid, v.objectId, group);
      void ctx.forward("Runtime.releaseObject", { objectId: v.objectId }, sid).catch(() => undefined);
      if (!main?.objectId) return undefined;
      anchor ??= main.objectId;
      args.push({ objectId: main.objectId });
    }
    // Only nulls: the isolated array holds no element, it is handed over as is.
    if (!anchor) return isolated;
    // A literal array, no DOM or prototype calls in the main world.
    const names = args.map((_, i) => `a${i}`).join(",");
    const built = (await ctx
      .forward(
        "Runtime.callFunctionOn",
        { objectId: anchor, functionDeclaration: `function(${names}){return [${names}];}`, arguments: args, returnByValue: false, ...(group ? { objectGroup: group } : {}) },
        sid,
      )
      .catch(() => undefined)) as { result?: RemoteObject; exceptionDetails?: unknown } | undefined;
    return built?.result?.objectId && !built.exceptionDetails ? built.result : undefined;
  }
}
