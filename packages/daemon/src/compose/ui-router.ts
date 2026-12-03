/**
 * One OverlayController / InputWatcher for the SdkHost over the per-Chrome UI modules
 * (`createUi` runs once per profile Chrome, after it is launched, while the
 * SdkHost is built once at daemon start). With `uiWiring: "external"` the host only
 * calls `overlay.moveCursor` and subscribes `inputWatcher.on(...)` for the T4a quiet clock.
 *
 * @module
 */

import type { InputWatcher, InputWatcherEventMap, OverlayController, OverlayState, SpaceId, Unsubscribe } from "@wwt/protocol";

import type { UiModules } from "../ui/index.js";

type Listener = { event: keyof InputWatcherEventMap; fn: (payload: never) => void; offs: Map<string, Unsubscribe> };

/** Routes I7 calls to the UI of the Chrome that owns the target / Space. */
export class UiRouter implements OverlayController, InputWatcher {
  private readonly uis = new Map<string, UiModules>();
  private readonly listeners = new Set<Listener>();

  /**
   * @param profileOfTarget Profile (browser key) of a tab target.
   * @param profileOfSpace Profile (browser key) of a Space.
   */
  constructor(
    private readonly profileOfTarget: (targetId: string) => string | undefined,
    private readonly profileOfSpace: (spaceId: SpaceId) => string | undefined,
  ) {}

  /** Registers the UI of a profile's Chrome (replaces an older one). */
  add(profileId: string, ui: UiModules): void {
    this.remove(profileId);
    this.uis.set(profileId, ui);
    for (const l of this.listeners) l.offs.set(profileId, ui.watcher.on(l.event, l.fn as never));
  }

  /** Forgets a profile's UI (its Chrome went away); returns it for disposal. */
  remove(profileId: string): UiModules | undefined {
    const ui = this.uis.get(profileId);
    if (!ui) return undefined;
    this.uis.delete(profileId);
    for (const l of this.listeners) {
      l.offs.get(profileId)?.();
      l.offs.delete(profileId);
    }
    return ui;
  }

  /** The UI of a profile, if its Chrome runs. */
  get(profileId: string): UiModules | undefined {
    return this.uis.get(profileId);
  }

  private byTarget(targetId: string): UiModules | undefined {
    const p = this.profileOfTarget(targetId);
    if (p) return this.uis.get(p);
    return this.uis.size === 1 ? [...this.uis.values()][0] : undefined;
  }

  // ------------------------------------------------------------ OverlayController
  async setSpaceState(spaceId: SpaceId, state: OverlayState, text?: string): Promise<void> {
    const p = this.profileOfSpace(spaceId);
    await (p ? this.uis.get(p) : undefined)?.overlay.setSpaceState(spaceId, state, text);
  }

  async moveCursor(targetId: string, x: number, y: number): Promise<void> {
    await this.byTarget(targetId)?.overlay.moveCursor(targetId, x, y);
  }

  async suspend(targetId: string): Promise<() => Promise<void>> {
    const ui = this.byTarget(targetId);
    return ui?.overlay.suspend ? ui.overlay.suspend(targetId) : async () => {};
  }

  /**
   * Hides the rich in-page layer for captures that bypass CDP interceptors
   * (snapshot engine via `mux.browserCall`). See {@link UiModules.hideForCapture}.
   */
  async hideForCapture(targetId: string): Promise<() => Promise<void>> {
    const ui = this.byTarget(targetId);
    return ui?.hideForCapture ? ui.hideForCapture(targetId) : async () => {};
  }

  forget(targetId: string): void {
    for (const ui of this.uis.values()) ui.overlay.forget(targetId);
  }

  // ------------------------------------------------------------ InputWatcher
  on<K extends keyof InputWatcherEventMap>(event: K, listener: (payload: InputWatcherEventMap[K]) => void): Unsubscribe {
    const l: Listener = { event, fn: listener as (payload: never) => void, offs: new Map() };
    for (const [p, ui] of this.uis) l.offs.set(p, ui.watcher.on(event, listener));
    this.listeners.add(l);
    return () => {
      for (const off of l.offs.values()) off();
      this.listeners.delete(l);
    };
  }

  async watch(spaceId: SpaceId, targetId: string): Promise<void> {
    const p = this.profileOfSpace(spaceId);
    await (p ? this.uis.get(p) : undefined)?.watcher.watch(spaceId, targetId);
  }

  unwatch(targetId: string): void {
    for (const ui of this.uis.values()) ui.watcher.unwatch(targetId);
  }
}
