/**
 * ChangeTracker — what changed in a Space while the agent did not have control
 *, reported on give-back as `ControlEvent.changes`.
 *
 * Changes are reduced to their net effect: a tab opened and closed again during
 * the same user turn appears in neither list; several navigations of one tab
 * collapse to `{from: first.from, to: last.to}` and vanish if they end where
 * they started; navigations of tabs closed or opened during the turn are dropped
 * (a newly opened tab appears in `openedTabs` only).
 * Downloads are not tracked (no CDP signal without `Browser.setDownloadBehavior`
 * events, which the SDK owns).
 *
 * @module
 */

import type { ControlChanges, NavigationChange, SpaceId } from "@wwt/protocol";

interface Recording {
  activeAtStart?: string;
  opened: string[];
  closed: string[];
  navigations: Map<string, NavigationChange>;
}

/** Per-Space change recording between take-over and give-back. */
export class ChangeTracker {
  private readonly recordings = new Map<SpaceId, Recording>();

  /** Starts recording (no-op if already recording). */
  begin(spaceId: SpaceId, activeTargetId: string | undefined): void {
    if (this.recordings.has(spaceId)) return;
    this.recordings.set(spaceId, { activeAtStart: activeTargetId, opened: [], closed: [], navigations: new Map() });
  }

  /** Whether a Space is being recorded. */
  recording(spaceId: SpaceId): boolean {
    return this.recordings.has(spaceId);
  }

  /** A tab was opened. */
  opened(spaceId: SpaceId, targetId: string): void {
    const r = this.recordings.get(spaceId);
    if (r && !r.opened.includes(targetId)) r.opened.push(targetId);
  }

  /** A tab was closed. */
  closed(spaceId: SpaceId, targetId: string): void {
    const r = this.recordings.get(spaceId);
    if (!r) return;
    const i = r.opened.indexOf(targetId);
    if (i >= 0) r.opened.splice(i, 1);
    else if (!r.closed.includes(targetId)) r.closed.push(targetId);
    r.navigations.delete(targetId);
  }

  /** A tab's main URL changed. */
  navigated(spaceId: SpaceId, targetId: string, from: string, to: string): void {
    const r = this.recordings.get(spaceId);
    if (!r) return;
    const prev = r.navigations.get(targetId);
    r.navigations.set(targetId, { targetId, from: prev ? prev.from : from, to });
  }

  /** Stops recording and returns the net changes (empty changes when nothing was recorded). */
  end(spaceId: SpaceId, activeTargetId: string | undefined): ControlChanges {
    const r = this.recordings.get(spaceId);
    this.recordings.delete(spaceId);
    const out: ControlChanges = {
      activeChanged: !!r && r.activeAtStart !== activeTargetId,
      // A tab opened during the turn is reported in openedTabs only: its first URL is not a navigation
      //.
      navigated: r ? [...r.navigations.values()].filter((n) => n.from !== n.to && !r.opened.includes(n.targetId)) : [],
      openedTabs: r ? [...r.opened] : [],
      closedTabs: r ? [...r.closed] : [],
    };
    if (activeTargetId !== undefined) out.activeTargetId = activeTargetId;
    return out;
  }

  /** Forgets a Space. */
  drop(spaceId: SpaceId): void {
    this.recordings.delete(spaceId);
  }
}
