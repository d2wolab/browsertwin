/**
 * One daemon-internal CDP session per tab, created lazily and shared by the
 * daemon features that need a page session: focus emulation, isolated-world
 * evaluation (work area, D-TAB 2nd plan `window.open`) and snapshots.
 * Never `Runtime.enable`d (I4).
 *
 * @module
 */

import type { CdpMux, InternalSession } from "@wwt/protocol";

/** Lazily attached internal sessions keyed by target id. */
export class TabSessions {
  private readonly sessions = new Map<string, Promise<InternalSession>>();
  private readonly worlds = new Map<string, Promise<number>>();

  constructor(private readonly muxOf: (targetId: string) => CdpMux | undefined) {}

  /** Session for a tab (attaches on first use). */
  get(targetId: string): Promise<InternalSession> {
    let p = this.sessions.get(targetId);
    if (!p) {
      const mux = this.muxOf(targetId);
      if (!mux) return Promise.reject(new Error(`no browser for target ${targetId}`));
      p = mux.internalSession(targetId);
      this.sessions.set(targetId, p);
      p.then(
        (s) =>
          s.onEvent((e) => {
            // Isolated worlds die with the document.
            if (e.method === "Page.frameNavigated" || e.method === "Runtime.executionContextsCleared") this.worlds.delete(targetId);
          }),
        () => this.sessions.delete(targetId),
      );
    }
    return p;
  }

  /** True when a session exists or is being attached. */
  has(targetId: string): boolean {
    return this.sessions.has(targetId);
  }

  /**
   * Evaluates `expression` in a daemon isolated world of the tab's main frame.
   */
  async evaluateIsolated(targetId: string, expression: string, options: { userGesture?: boolean; awaitPromise?: boolean } = {}): Promise<unknown> {
    const session = await this.get(targetId);
    const run = async (contextId: number) =>
      session.send("Runtime.evaluate", {
        expression,
        contextId,
        returnByValue: true,
        awaitPromise: options.awaitPromise ?? false,
        userGesture: options.userGesture ?? false,
      });
    let result: { result?: { value?: unknown }; exceptionDetails?: unknown };
    try {
      result = await run(await this.world(targetId, session));
    } catch {
      // Stale context after a navigation: recreate once.
      this.worlds.delete(targetId);
      result = await run(await this.world(targetId, session));
    }
    if (result?.exceptionDetails) throw new Error(`isolated evaluate failed: ${JSON.stringify(result.exceptionDetails).slice(0, 200)}`);
    return result?.result?.value;
  }

  /** Detaches and forgets a tab's session (tab closed). */
  drop(targetId: string): void {
    const p = this.sessions.get(targetId);
    this.sessions.delete(targetId);
    this.worlds.delete(targetId);
    p?.then((s) => s.detach()).catch(() => {});
  }

  /** Detaches everything. */
  async dispose(): Promise<void> {
    const all = [...this.sessions.keys()];
    for (const t of all) this.drop(t);
  }

  private world(targetId: string, session: InternalSession): Promise<number> {
    let p = this.worlds.get(targetId);
    if (!p) {
      p = session
        .send("Page.createIsolatedWorld", { frameId: targetId, worldName: "wwt-daemon", grantUniveralAccess: false })
        .then((r: { executionContextId: number }) => r.executionContextId);
      this.worlds.set(targetId, p);
      p.catch(() => this.worlds.delete(targetId));
    }
    return p;
  }
}
