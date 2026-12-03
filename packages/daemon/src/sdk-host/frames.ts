/**
 * Out-of-process iframe sessions for the snapshot engine (I6
 * `SnapshotContext.frameSessions`): auto-attach on the daemon's internal page
 * session, flatten mode, iframes only, never paused.
 *
 * @module
 */

import type { InternalSession } from "@wwt/protocol";

/** OOPIF session map of one internal page session. */
export class FrameSessions {
  /** frame id (= OOPIF target id) → flatten session id. */
  readonly map = new Map<string, string>();
  private ready?: Promise<void>;

  constructor(private readonly session: InternalSession) {}

  /** Turns auto-attach on once; resolves when Chrome acknowledged. */
  start(): Promise<void> {
    if (!this.ready) {
      this.session.onEvent((e) => {
        if (e.method === "Target.attachedToTarget") {
          const info = (e.params?.targetInfo ?? {}) as { targetId?: string; type?: string };
          const sid = String(e.params?.sessionId ?? "");
          if (info.type === "iframe" && info.targetId && sid) this.map.set(info.targetId, sid);
        } else if (e.method === "Target.detachedFromTarget") {
          const sid = String(e.params?.sessionId ?? "");
          for (const [frame, s] of this.map) if (s === sid) this.map.delete(frame);
        }
      });
      this.ready = this.session
        .send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true, filter: [{ type: "iframe", exclude: false }, { exclude: true }] })
        .then(
          () => undefined,
          () => undefined,
        );
    }
    return this.ready;
  }
}
