/**
 * Minimized Space windows come back before the agent works in them.
 *
 * A minimized window draws nothing: `Page.captureScreenshot` waited ~15 s for a frame (Windows) and a
 * click took 330 ms longer. Before the agent's screenshot, and before its input when the window was not checked
 * within {@link CHECK_EVERY_MS}, the window's state is read (`Browser.getWindowForTarget`); a minimized one is set back
 * to normal without taking the foreground:
 * - macOS: `Browser.setWindowBounds { windowState: "normal" }` (deminiaturize). Chrome may activate its app for it;
 *   {@link WindowRestoreOptions.beforeRestore} arms the FocusGuard, which gives the foreground back, so the window ends
 *   up behind the app the person is using.
 * - Windows: Chrome's restore uses `SW_RESTORE`, which activates; {@link WindowRestoreOptions.restore} is the place for
 *   a `SW_SHOWNOACTIVATE` helper. Until then the same CDP call is used.
 *
 * `WWT_RESTORE_MINIMIZED=0` turns it off.
 *
 * @module
 */

import type { CdpMux, InterceptContext, InterceptDecision } from "@wwt/protocol";

/** An input to a tab is preceded by a state check at most this often (ms); screenshots always check. */
export const CHECK_EVERY_MS = 1000;
/** After a restore, the first frame is waited for this long at most (ms). */
export const AFTER_RESTORE_MS = 250;

/** `WWT_RESTORE_MINIMIZED=0` turns it off. */
export function restoreMinimizedEnabled(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  return env.WWT_RESTORE_MINIMIZED !== "0";
}

/** Options. */
export interface WindowRestoreOptions {
  mux: Pick<CdpMux, "browserCall"> & { tabTargetOf?(sessionId: string): string | undefined };
  /** Called right before a restore (the FocusGuard's `expect`). */
  beforeRestore?(): void;
  /** Restores a window without activating it (default: `Browser.setWindowBounds { windowState: "normal" }`). */
  restore?(windowId: number): Promise<void>;
  now?: () => number;
  log?(message: string): void;
}

/** See the module comment. */
export class WindowRestore {
  private readonly checked = new Map<string, number>();
  private readonly now: () => number;
  /** Counters (tests, diagnostics). */
  readonly stats = { checks: 0, restored: 0 };

  constructor(private readonly o: WindowRestoreOptions) {
    this.now = o.now ?? Date.now;
  }

  /** Interceptor for the SDK's `Page.captureScreenshot` and `Input.*`: restores first, then lets the command go. */
  async intercept(ctx: InterceptContext): Promise<InterceptDecision | undefined> {
    const sid = ctx.command.sessionId;
    if (!sid) return undefined;
    const tab = this.o.mux.tabTargetOf?.(sid) ?? ctx.targetId;
    if (!tab) return undefined;
    const shot = ctx.command.method === "Page.captureScreenshot";
    if (!shot && this.now() - (this.checked.get(tab) ?? 0) < CHECK_EVERY_MS) return undefined;
    this.checked.set(tab, this.now());
    if (this.checked.size > 200) this.checked.delete(this.checked.keys().next().value as string);
    try {
      await this.ensureNormal(tab);
    } catch (e) {
      this.o.log?.(`window-restore: ${tab}: ${(e as Error).message}`);
    }
    return undefined;
  }

  /** Restores the window of `targetId` if it is minimized; resolves `true` when it did. */
  async ensureNormal(targetId: string): Promise<boolean> {
    this.stats.checks++;
    const w = (await this.o.mux.browserCall("Browser.getWindowForTarget", { targetId })) as { windowId?: number; bounds?: { windowState?: string } };
    if (w?.bounds?.windowState !== "minimized" || typeof w.windowId !== "number") return false;
    this.o.beforeRestore?.();
    if (this.o.restore) await this.o.restore(w.windowId);
    else await this.o.mux.browserCall("Browser.setWindowBounds", { windowId: w.windowId, bounds: { windowState: "normal" } });
    this.stats.restored++;
    this.o.log?.(`window-restore: window ${w.windowId} (${targetId}) was minimized; restored without focus`);
    // The page draws its first frame again shortly after.
    await new Promise((r) => setTimeout(r, AFTER_RESTORE_MS));
    return true;
  }
}
