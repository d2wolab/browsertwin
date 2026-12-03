/**
 * `@wwt/snapshot` — snapshot engine (I6) for BrowserTwin.
 *
 * `createSnapshotEngine()` returns an {@link SnapshotEngine} whose `capture()` produces the
 * `btwinRuntime.snapshot()` text + refs format from `Page.getAnnotatedPageContent`, or from an isolated-world DOM walk when APC fails.
 *
 * @module
 */
export { createSnapshotEngine, cutNotice, DEFAULT_SNAPSHOT_MAX_CHARS, DEFAULT_WORKER_THRESHOLD } from "./engine.js";
export type { WwtSnapshotEngine, WwtSnapshotEngineOptions } from "./engine.js";
export { apcSource, apcWithDomFallback, domWalkSource } from "./source.js";
export type { SnapshotSource, SourceContext, SourcePayload } from "./source.js";
export { WALKER, walkPage } from "./dom-walk.js";
export { decodeApc, ApcDecodeError } from "./proto/apc.js";
export type { ApcNode, ApcPage, Rect } from "./proto/apc.js";
export { renderApc, applyLocators, normalizeText, quoteAgent, urlAgent, CONTROL_CHARS, RenderError } from "./render.js";
export type { RenderOptions, RenderResult, RenderedRef, DocInfo, SnapshotFormat } from "./render.js";
export { computeHidden, HIDDEN_FN, MAX_HIDDEN_NODES } from "./hidden.js";
export { roleOf } from "./roles.js";
