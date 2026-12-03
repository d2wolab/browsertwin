/**
 * One daemon-internal CDP session per tab, shared by the overlay and the
 * isolated-world poller (never `Runtime.enable`d, separate from SDK sessions).
 *
 * @module
 */

import type { CdpMux, InternalSession } from "@wwt/protocol";

/** Cache of internal sessions keyed by target id. */
export class UiSessions {
  private readonly map = new Map<string, Promise<InternalSession>>();

  constructor(private readonly mux: Pick<CdpMux, "internalSession">) {}

  /** Session of a tab (attached on first use). */
  get(targetId: string): Promise<InternalSession> {
    let p = this.map.get(targetId);
    if (!p) {
      p = this.mux.internalSession(targetId);
      p.catch(() => this.map.delete(targetId));
      this.map.set(targetId, p);
    }
    return p;
  }

  /** Detaches sessions whose tab fails `keep`. */
  prune(keep: (targetId: string) => boolean): void {
    for (const [t, p] of this.map) {
      if (keep(t)) continue;
      this.map.delete(t);
      void p.then((s) => s.detach()).catch(() => {});
    }
  }

  /** Detaches everything. */
  async closeAll(): Promise<void> {
    const all = [...this.map.values()];
    this.map.clear();
    await Promise.all(all.map((p) => p.then((s) => s.detach()).catch(() => {})));
  }
}
