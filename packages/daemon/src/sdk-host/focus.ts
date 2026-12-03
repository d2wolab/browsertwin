/**
 * FocusEmulator — focus emulation on exactly one tab per Space window: the tab
 * the agent operates. Turning it on for several tabs of
 * one window would make them all look like the front tab (pages would see an impossible state),
 * so the previous tab is switched off before the next one is switched on.
 * Off for user Spaces and while the user has control.
 *
 * @module
 */

import type { SpaceId } from "@wwt/protocol";

import type { TabSessions } from "../spaces/tab-sessions.js";

/** Upper bound for one focus emulation command; an unanswered command must not block the Space's queue. */
export const FOCUS_COMMAND_TIMEOUT_MS = 3000;

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

/** Per-Space focus emulation owner. */
export class FocusEmulator {
  private readonly current = new Map<SpaceId, string>();
  private readonly chains = new Map<SpaceId, Promise<void>>();

  constructor(
    private readonly sessions: TabSessions,
    private readonly enabled = true,
    private readonly log: (message: string, error?: unknown) => void = (m, e) => console.error(`[focus] ${m}`, e ?? ""),
    private readonly timeoutMs = FOCUS_COMMAND_TIMEOUT_MS,
  ) {}

  /** Tab with emulation in a Space, if any. */
  target(spaceId: SpaceId): string | undefined {
    return this.current.get(spaceId);
  }

  /** Moves emulation of a Space to `targetId` (`undefined` = off). Serialized per Space. */
  set(spaceId: SpaceId, targetId: string | undefined): Promise<void> {
    if (!this.enabled) return Promise.resolve();
    const prevChain = this.chains.get(spaceId) ?? Promise.resolve();
    const next = prevChain.then(async () => {
      const prev = this.current.get(spaceId);
      if (prev === targetId) return;
      if (targetId) this.current.set(spaceId, targetId);
      else this.current.delete(spaceId);
      if (prev && this.sessions.has(prev)) {
        await this.sessions
          .get(prev)
          .then((s) => withTimeout(s.send("Emulation.setFocusEmulationEnabled", { enabled: false }), this.timeoutMs, "focus off"))
          .catch((e) => this.log(`disable on ${prev} failed`, e));
      }
      if (targetId) {
        await this.sessions
          .get(targetId)
          .then((s) => withTimeout(s.send("Emulation.setFocusEmulationEnabled", { enabled: true }), this.timeoutMs, "focus on"))
          .catch((e) => this.log(`enable on ${targetId} failed`, e));
      }
    });
    this.chains.set(spaceId, next);
    return next;
  }

  /** A tab went away. */
  forgetTarget(targetId: string): void {
    for (const [space, t] of this.current) if (t === targetId) this.current.delete(space);
  }

  /** A Space went away. */
  forgetSpace(spaceId: SpaceId): void {
    this.current.delete(spaceId);
    this.chains.delete(spaceId);
  }
}
