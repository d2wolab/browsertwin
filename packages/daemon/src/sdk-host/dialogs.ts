/**
 * DialogTracker — remembers JS dialogs that are open per tab so a new script
 * process that attaches and sends `Page.enable` gets a synthetic
 * `Page.javascriptDialogOpening`. Dialogs never change
 * ownership.
 *
 * `beforeunload`: the SDK leaves
 * the page without showing the "leave site?" dialog when the agent navigates.
 * When {@link DialogTrackerOptions.autoAcceptBeforeUnload} says so for the tab
 * (its Space is agent-controlled), the daemon accepts it immediately with
 * `Page.handleJavaScriptDialog({accept:true})` on the session that reported it.
 * While the user has control nothing is touched: Chrome shows its dialog.
 * `alert/confirm/prompt` are never answered by the daemon.
 *
 * Limitation: only dialogs seen on some session with the Page domain enabled
 * are known (the SDK enables Page on every session it uses).
 *
 * @module
 */

import type { CdpEvent, CdpMux, Unsubscribe } from "@wwt/protocol";

/** Options. */
export interface DialogTrackerOptions {
  /** True when a `beforeunload` dialog of this tab should be accepted by the daemon. */
  autoAcceptBeforeUnload?: (targetId: string) => boolean;
  log?: (message: string, error?: unknown) => void;
}

/** Tracks open dialogs of one browser. */
export class DialogTracker {
  private readonly open = new Map<string, Record<string, unknown>>();
  private readonly accepting = new Set<string>();
  private readonly off: Unsubscribe;

  constructor(
    private readonly mux: CdpMux,
    private readonly options: DialogTrackerOptions = {},
  ) {
    this.off = mux.onBrowserEvent((e) => this.onEvent(e));
  }

  /** Params of the open dialog of a tab, if any. */
  get(targetId: string): Record<string, unknown> | undefined {
    return this.open.get(targetId);
  }

  /** Stops listening. */
  dispose(): void {
    this.off();
  }

  /** Forgets a tab. */
  forget(targetId: string): void {
    this.open.delete(targetId);
    this.accepting.delete(targetId);
  }

  private onEvent(e: CdpEvent): void {
    if (!e.sessionId) {
      if (e.method === "Target.targetDestroyed") this.forget(String(e.params?.targetId ?? ""));
      return;
    }
    if (e.method !== "Page.javascriptDialogOpening" && e.method !== "Page.javascriptDialogClosed") return;
    const targetId = this.mux.sessionTarget(e.sessionId);
    if (!targetId) return;
    if (e.method === "Page.javascriptDialogClosed") {
      this.open.delete(targetId);
      this.accepting.delete(targetId);
      return;
    }
    if (e.params?.type === "beforeunload" && this.options.autoAcceptBeforeUnload?.(targetId)) {
      // Several sessions with Page enabled report the same dialog: answer once.
      if (this.accepting.has(targetId)) return;
      this.accepting.add(targetId);
      void this.mux.browserCall("Page.handleJavaScriptDialog", { accept: true }, e.sessionId).catch((error) => {
        this.accepting.delete(targetId);
        this.options.log?.(`auto-accept beforeunload on ${targetId} failed`, error);
      });
      return;
    }
    this.open.set(targetId, { ...(e.params ?? {}) });
  }
}
