/**
 * Input detection without the extension: a listener
 * script in a daemon-owned isolated world (`Page.addScriptToEvaluateOnNewDocument`
 * with `worldName`, plus `Page.createIsolatedWorld` for the current document),
 * drained every 250 ms with `Runtime.evaluate(contextId)`. No `Runtime.enable`,
 * nothing in the main world, no DOM change. Top frame only.
 *
 * @module
 */

import type { CdpEvent, Unsubscribe } from "@wwt/protocol";

import type { PageInput } from "./input-match.js";

/** World name (shared by every document of the tab). */
export const POLL_WORLD = "wwt-iw";
/** Poll interval. */
export const POLL_INTERVAL_MS = 250;

/** Listener script installed in the isolated world. Same rules as the content script. */
export const POLL_SOURCE = `(() => {
  const g = globalThis;
  if (g.__wwtIw) return;
  const q = [];
  const push = (r) => { q.push(r); if (q.length > 500) q.shift(); };
  g.__wwtIw = { drain() { return q.splice(0, q.length); } };
  const o = { capture: true, passive: true };
  const b = (e, type) => ({ type, at: Date.now(), top: true, x: e.clientX, y: e.clientY });
  let lastWheel = 0;
  window.addEventListener("pointerdown", (e) => { if (!e.isTrusted) return; const r = b(e, "pointerdown"); r.button = e.button; push(r); }, o);
  window.addEventListener("keydown", (e) => { if (!e.isTrusted) return; push({ type: "keydown", at: Date.now(), top: true, key: e.key, code: e.code, mods: (e.ctrlKey ? 1 : 0) | (e.shiftKey ? 2 : 0) | (e.altKey ? 4 : 0) | (e.metaKey ? 8 : 0) }); }, o);
  window.addEventListener("wheel", (e) => { if (!e.isTrusted) return; const n = Date.now(); if (n - lastWheel < 400) return; lastWheel = n; push(b(e, "wheel")); }, o);
  for (const t of ["paste", "drop", "dragstart"]) window.addEventListener(t, (e) => { if (!e.isTrusted) return; push(b(e, t)); }, o);
  document.addEventListener("visibilitychange", () => push({ type: "visibility", at: Date.now(), top: true, state: document.visibilityState }), o);
})()`;

/** Session subset (InternalSession, I4). */
export interface PollSession {
  send(method: string, params?: Record<string, unknown>): Promise<any>;
  onEvent(listener: (event: CdpEvent) => void): Unsubscribe;
}

/** What the poller reports. */
export type PolledRecord = PageInput | { type: "visibility"; at: number; top: true; state: string };

/** Polls one tab. */
export class IsolatedWorldPoller {
  private contextId?: number;
  private timer?: ReturnType<typeof setInterval>;
  private off?: Unsubscribe;
  private busy = false;
  private stopped = false;
  private scriptId?: string;
  /** Diagnostics. */
  readonly errors: string[] = [];

  constructor(
    private readonly session: PollSession,
    private readonly onRecords: (records: PolledRecord[]) => void,
    private readonly intervalMs = POLL_INTERVAL_MS,
  ) {}

  /** Installs the script and starts polling. */
  async start(): Promise<void> {
    this.off = this.session.onEvent((ev) => {
      if (ev.method === "Page.frameNavigated") {
        const f = (ev.params as { frame?: { parentId?: string } })?.frame;
        if (f && !f.parentId) this.contextId = undefined;
      } else if (ev.method === "Page.navigatedWithinDocument") {
        // same document; context unchanged
      }
    });
    await this.session.send("Page.enable");
    const r = await this.session.send("Page.addScriptToEvaluateOnNewDocument", { source: POLL_SOURCE, worldName: POLL_WORLD });
    this.scriptId = r?.identifier;
    await this.ensureContext();
    this.timer = setInterval(() => void this.tick(), this.intervalMs);
    (this.timer as { unref?: () => void }).unref?.();
  }

  /** Stops polling and removes the script for future documents. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.off?.();
    if (this.scriptId) await this.session.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: this.scriptId }).catch(() => {});
  }

  /** One poll (public for tests). */
  async tick(): Promise<void> {
    if (this.busy || this.stopped) return;
    this.busy = true;
    try {
      if (this.contextId === undefined) await this.ensureContext();
      if (this.contextId === undefined) return;
      const r = await this.session.send("Runtime.evaluate", {
        expression: "globalThis.__wwtIw ? globalThis.__wwtIw.drain() : null",
        contextId: this.contextId,
        returnByValue: true,
      });
      if (r?.exceptionDetails) {
        this.contextId = undefined;
        return;
      }
      const v = r?.result?.value;
      if (v === null) {
        // world exists but the script did not run (created before install): run it.
        await this.session.send("Runtime.evaluate", { expression: POLL_SOURCE, contextId: this.contextId });
        return;
      }
      if (Array.isArray(v) && v.length) this.onRecords(v as PolledRecord[]);
    } catch (e) {
      // Context destroyed by navigation, or target gone.
      this.contextId = undefined;
      this.errors.push(String((e as Error).message));
      if (this.errors.length > 50) this.errors.shift();
    } finally {
      this.busy = false;
    }
  }

  private async ensureContext(): Promise<void> {
    try {
      const tree = await this.session.send("Page.getFrameTree");
      const frameId = tree?.frameTree?.frame?.id;
      if (!frameId) return;
      const w = await this.session.send("Page.createIsolatedWorld", { frameId, worldName: POLL_WORLD, grantUniveralAccess: false });
      this.contextId = w?.executionContextId;
      if (this.contextId !== undefined) await this.session.send("Runtime.evaluate", { expression: POLL_SOURCE, contextId: this.contextId });
    } catch (e) {
      this.errors.push(String((e as Error).message));
    }
  }
}
