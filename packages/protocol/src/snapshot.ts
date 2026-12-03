/**
 * I6 — SnapshotEngine.
 *
 * The snapshot engine (`packages/snapshot`) turns a page into
 * the text + refs format that `btwinRuntime.snapshot()` returns.
 * The daemon's SdkHostService owns CDP sessions and calls
 * {@link SnapshotEngine.capture} with a {@link SnapshotContext}; the engine
 * never opens or closes sessions itself.
 *
 * Frozen: only optional fields may be added. Changes go through the interface owners.
 *
 * @module
 */

/** Snapshot range, as accepted by `btwinRuntime.snapshot({ scope })`. */
export type SnapshotScope = "full_page" | "only_within_viewport" | "subtree";

/** All accepted {@link SnapshotScope} values, in documentation order. */
export const SNAPSHOT_SCOPES: readonly SnapshotScope[] = [
  "full_page",
  "only_within_viewport",
  "subtree",
] as const;

/**
 * Options of `btwinRuntime.snapshot(options?)`. Passed through unchanged
 * from the SDK to the engine. Unknown keys are ignored by the engine.
 */
export interface SnapshotOptions {
  /** Range to capture. Default `'full_page'`. */
  scope?: SnapshotScope;
  /**
   * `backendNodeId` of the subtree root, required when `scope === 'subtree'`.
   * Frame-local, so the same value can exist in several frames (OOPIF ids start at 1).
   * Resolution (golden `frames subtree_1`): if a node with
   * this id exists in the main frame, use it; otherwise, if exactly one child frame has
   * it, use that one; if several child frames have it, reject with `BTWIN_SNAPSHOT_FAILED`
   * (ambiguity) instead of picking one.
   */
  root?: number;
  /** Include action markers. Currently has no visible effect on the output. */
  includeActionMarks?: boolean;
  /** Only interactive nodes, flattened under their nearest `root`. */
  interactiveOnly?: boolean;
  /** Add `loc=` hints, only when the locator is unique and resolves to the same node. */
  includeStableLocator?: boolean;
  /**
   * Maximum `content` length in UTF-16 code units. `0` or absent = unlimited.
   * The SDK uses `1` as an ownership probe (`snapshot({ maxResultLength: 1 })`).
   */
  maxResultLength?: number;
}

/**
 * One entry of {@link SnapshotResult.refs}.
 */
export interface SnapshotRef {
  /** 1-based, document order, unique across all frames of this snapshot. Equals `[ref=N]` in the text. */
  refId: number;
  /** CDP `backendNodeId` inside the node's own renderer/frame. May repeat across frames. */
  backendNodeId: number;
  /** Role word, identical to the text line (e.g. `button`, `anchor`, `iframe`). */
  role: string;
  /** Explicit accessible name (`aria-label` family) or `""`. Identical to the text line. */
  name: string;
  /**
   * Stable locator, only when `includeStableLocator` and it is unique and resolves to
   * this node. Forms: `css:<selector>`, `href:<path>`, `role:<role>[name=…]`.
   * Never `unstable` / `ambiguous` (omit instead).
   */
  loc?: string;
  /**
   * Only for nodes inside an iframe (absent on the iframe element's own ref).
   * OOPIF: the frame's target id. Same-process iframe: the CDP frame id.
   */
  frameId?: string;
}

/** Return value of `btwinRuntime.snapshot()` and of {@link SnapshotEngine.capture}. */
export interface SnapshotResult {
  /**
   * Text tree: two-space indentation, one node per line
   * `role ["name"] [meta]`, one `root` line per document, trailing newline.
   */
  content: string;
  /** Refs in `refId` order. */
  refs: SnapshotRef[];
}

/**
 * Sends one CDP command and resolves with its `result` object; rejects with an
 * `Error` carrying `code` (CDP error code) when Chrome answers with `error`.
 *
 * @param method CDP method, e.g. `Page.getAnnotatedPageContent`.
 * @param params CDP params (default `{}`).
 * @param sessionId Flatten-mode session id; omitted = browser target.
 */
export type CdpCall = (
  method: string,
  params?: Record<string, unknown>,
  sessionId?: string,
) => Promise<any>;

/**
 * Everything the engine may use for one capture. Provided by the daemon.
 * Sessions are daemon-internal (not the SDK client's), already attached with
 * `flatten: true`; the engine must not enable `Runtime` on them (the page must not be affected) and must
 * run every DOM query in an isolated world (`Page.createIsolatedWorld`).
 */
export interface SnapshotContext {
  /** CDP transport bound to the daemon's internal client of the CdpMux. */
  cdp: CdpCall;
  /** Session attached to the page (main frame) target being captured. */
  pageSessionId: string;
  /**
   * Out-of-process iframe sessions keyed by CDP frame id (= OOPIF target id).
   * Same-process frames are reached through `pageSessionId` and are not listed.
   */
  frameSessions: ReadonlyMap<string, string>;
  /** Target id of the captured page (optional addition: logging, cache keys). */
  targetId?: string;
  /** Aborted when the caller gives up (client gone, ownership changed). */
  signal?: AbortSignal;
}

/** Error codes a capture may reject with. */
export type SnapshotErrorCode =
  | "BTWIN_SNAPSHOT_FAILED"
  | "BTWIN_WEB_CONTENTS_UNAVAILABLE"
  | "BTWIN_TASK_SPACE_NOT_SELECTED"
  | "BTWIN_TASK_SPACE_NOT_FOUND"
  | "BTWIN_TASK_SPACE_USER_IN_CONTROL";

/** Shape of a rejected snapshot: a real `Error` whose `error_code` is set. */
export interface SnapshotError extends Error {
  /** Stable error code. */
  error_code: SnapshotErrorCode;
}

/**
 * Builds a {@link SnapshotError}. Engines reject with this so the daemon can
 * forward `message` and `error_code` unchanged to the SDK.
 *
 * @param error_code Stable code.
 * @param message Human readable message (sent to the agent as is).
 */
export function snapshotError(
  error_code: SnapshotErrorCode,
  message: string,
): SnapshotError {
  const error = new Error(message) as SnapshotError;
  error.error_code = error_code;
  return error;
}

/**
 * I6. Produces reference-format snapshots. Implemented by `packages/snapshot`.
 *
 * Requirements: must not activate, focus, or reload anything;
 * capturing the same unchanged page twice yields identical output.
 */
export interface SnapshotEngine {
  /**
   * Captures one snapshot of the page behind `ctx.pageSessionId`.
   *
   * @param ctx CDP access prepared by the daemon.
   * @param opts Options exactly as the SDK passed them to `btwinRuntime.snapshot()`.
   * @returns Text + refs. Rejects with {@link SnapshotError}.
   */
  capture(ctx: SnapshotContext, opts: SnapshotOptions): Promise<SnapshotResult>;
}

/** Factory signature `packages/snapshot` exports as `createSnapshotEngine`. */
export type CreateSnapshotEngine = (options?: SnapshotEngineOptions) => SnapshotEngine;

/** Construction options for {@link CreateSnapshotEngine}. All optional. */
export interface SnapshotEngineOptions {
  /** Decode large APC payloads off the main thread above this many bytes (default engine-defined). */
  workerThresholdBytes?: number;
  /** Diagnostic logger. */
  log?: (level: "debug" | "info" | "warn" | "error", message: string, data?: unknown) => void;
}

/** Indentation unit of the text format. Odd indentation makes the SDK skip compaction. */
export const SNAPSHOT_INDENT = "  ";

/**
 * Role words seen in compat snapshot output. Not exhaustive:
 * the vocabulary follows Chromium AnnotatedPageContent attribute names, so the
 * engine may emit others (e.g. `ordered_list`). Used by grammar tests.
 */
export const SNAPSHOT_OBSERVED_ROLES: readonly string[] = [
  "root",
  "heading",
  "paragraph",
  "text",
  "anchor",
  "button",
  "form",
  "textbox",
  "checkbox",
  "combobox",
  "container",
  "unordered_list",
  "ordered_list",
  "list_item",
  "table",
  "table_row",
  "table_cell",
  "image",
  "svg_root",
  "canvas",
  "dialog",
  "iframe",
] as const;

/** Allowed `loc=` prefixes. */
export const SNAPSHOT_LOCATOR_PREFIXES: readonly string[] = ["css:", "href:", "role:"] as const;
