/**
 * "No window left" watcher: with `--no-startup-window` Chrome may
 * stay alive after the user closes the last window. When no `page` target has
 * existed for `graceMs`, `onIdle` runs (the daemon then closes Chrome).
 * Wiring is the composition's job; Space-aware policy is the host's.
 *
 * @module
 */

import type { Unsubscribe } from "@wwt/protocol";

import type { CdpMuxImpl } from "../cdp/mux.js";

/** Options of {@link watchNoPages}. */
export interface NoPagesOptions {
  /** How long zero pages must last (default 30 s). */
  graceMs?: number;
  /** Called once per idle period. */
  onIdle: () => void;
  /** Only start counting after at least one page existed (default `true`). */
  requireSeen?: boolean;
}

/** Watches page targets on `mux`; returns a stop function. */
export function watchNoPages(mux: CdpMuxImpl, options: NoPagesOptions): Unsubscribe {
  const graceMs = options.graceMs ?? 30_000;
  let seen = !(options.requireSeen ?? true);
  let timer: NodeJS.Timeout | undefined;
  const check = () => {
    const pages = mux.targets().filter((t) => t.type === "page").length;
    if (pages > 0) {
      seen = true;
      if (timer) clearTimeout(timer);
      timer = undefined;
      return;
    }
    if (!seen || timer) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (mux.targets().every((t) => t.type !== "page")) options.onIdle();
    }, graceMs);
    timer.unref?.();
  };
  const off = mux.onBrowserEvent((e) => {
    if (e.method === "Target.targetCreated" || e.method === "Target.targetDestroyed" || e.method === "Target.targetInfoChanged") {
      queueMicrotask(check);
    }
  });
  check();
  return () => {
    off();
    if (timer) clearTimeout(timer);
  };
}
