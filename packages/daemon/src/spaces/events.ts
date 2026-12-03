/**
 * Typed emitter implementing I5 {@link SpaceEvents}. Listeners run synchronously
 * in emit order; a throwing listener is isolated (logged, never breaks the emit).
 *
 * @module
 */

import type { SpaceEventMap, SpaceEvents, Unsubscribe } from "@wwt/protocol";

type AnyListener = (payload: unknown) => void;

/** Event hub of the Space registry. */
export class SpaceEventHub implements SpaceEvents {
  private readonly listeners = new Map<keyof SpaceEventMap, Set<AnyListener>>();

  /** Optional sink for listener errors (default: `console.error`). */
  onListenerError: (event: string, error: unknown) => void = (event, error) => {
    console.error(`[spaces] listener of ${event} threw`, error);
  };

  on<K extends keyof SpaceEventMap>(event: K, listener: (payload: SpaceEventMap[K]) => void): Unsubscribe {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(listener as AnyListener);
    return () => {
      set.delete(listener as AnyListener);
    };
  }

  /** Emits synchronously to every listener. */
  emit<K extends keyof SpaceEventMap>(event: K, payload: SpaceEventMap[K]): void {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const listener of [...set]) {
      try {
        listener(payload);
      } catch (error) {
        this.onListenerError(event, error);
      }
    }
  }
}
