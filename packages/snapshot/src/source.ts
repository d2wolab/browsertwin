/**
 * Where the page tree comes from. S1 (default) = `Page.getAnnotatedPageContent`.
 *
 * S3 (`domWalkSource`, C6) walks the DOM in isolated worlds and produces the same decoded
 * {@link ApcPage} shape. The engine's default source tries APC and falls back to S3 when APC
 * fails on this Chrome ({@link apcWithDomFallback}).
 *
 * @module
 */
import type { CdpCall } from "@wwt/protocol";

import { walkPage } from "./dom-walk.js";
import type { ApcPage } from "./proto/apc.js";

/** Raw payload of one capture: an encoded APC message, or an already decoded tree. */
export interface SourcePayload {
  /** base64 `AnnotatedPageContent` protobuf. */
  content: string;
  /** Decoded tree (sources that do not produce protobuf). When set, `content` is not decoded. */
  page?: ApcPage;
  /** Which source produced it (diagnostics). */
  via?: string;
}

/** What a source may need beyond the page session. */
export interface SourceContext {
  /** Main frame id of the page. */
  mainFrameId(): Promise<string>;
  /** OOPIF frame id → session. */
  frameSessions: ReadonlyMap<string, string>;
}

export interface SnapshotSource {
  readonly name: string;
  fetch(cdp: CdpCall, pageSessionId: string, ctx?: SourceContext): Promise<SourcePayload>;
}

/** S1: one CDP call on the page session; OOPIF content is included by Chrome. */
export const apcSource: SnapshotSource = {
  name: "apc",
  async fetch(cdp, pageSessionId) {
    const r = await cdp("Page.getAnnotatedPageContent", {}, pageSessionId);
    if (!r || typeof r.content !== "string") throw new Error("Page.getAnnotatedPageContent returned no content");
    return { content: r.content };
  },
};

/** S3: isolated-world DOM walk (see `dom-walk.ts`). */
export const domWalkSource: SnapshotSource = {
  name: "dom",
  async fetch(cdp, pageSessionId, ctx) {
    const mainFrameId = ctx ? await ctx.mainFrameId() : (await cdp("Page.getFrameTree", {}, pageSessionId)).frameTree.frame.id;
    const page = await walkPage(cdp, pageSessionId, { mainFrameId, frameSessions: ctx?.frameSessions ?? new Map() });
    return { content: "", page, via: "dom" };
  },
};

/** Errors that mean the page itself is gone or navigating: no fallback, the caller handles them. */
const NOT_APC_FAULT = /session with given id not found|no target with given id|target closed|not attached|detached|websocket is not open|inspected target navigated or closed|not live|aborted/i;

/**
 * Default source: APC (S1), and the DOM walk (S3) when APC fails for a reason other than the page
 * going away — e.g. `Page.getAnnotatedPageContent` missing or answering "Failed to get annotated
 * page content" (Chrome 153). APC is tried on every capture; it costs one failing call when broken.
 */
export function apcWithDomFallback(onFallback?: (reason: string) => void): SnapshotSource {
  let told = false;
  return {
    name: "apc+dom",
    async fetch(cdp, pageSessionId, ctx) {
      try {
        const r = await apcSource.fetch(cdp, pageSessionId, ctx);
        return { ...r, via: "apc" };
      } catch (e) {
        const msg = String((e as Error)?.message ?? e);
        if (NOT_APC_FAULT.test(msg)) throw e;
        // Once per engine (the daemon log gets one line, like the Chrome version warning).
        if (!told) {
          told = true;
          onFallback?.(msg);
        }
        return domWalkSource.fetch(cdp, pageSessionId, ctx);
      }
    },
  };
}
