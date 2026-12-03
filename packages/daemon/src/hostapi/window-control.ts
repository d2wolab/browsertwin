/**
 * WindowControl: `window.show` and `tabs.activate`.
 *
 * `show` is the ONLY place in the daemon that sends a real `Target.activateTarget`
 * to Chrome (the SDK's is intercepted by the host and answered logically). It runs
 * only on an explicit user request: the app's `window.show`, the CLI's
 * `btwin window show`, or a click on the extension's hand-off notification
 * (`createUi({ showWindow })`). Steps:
 *   1. `Browser.getWindowForTarget` → if minimized, `Browser.setWindowBounds{windowState:'normal'}`;
 *   2. `Target.activateTarget` on the chosen tab (activates the tab and raises the window);
 *   3. macOS: activate the Chrome process by pid (foreground fallback, not yet verified).
 *
 * `activateTab` switches the tab inside the window through the extension
 * (`chrome.tabs.update`, no window focus). It is a user action: if the agent is in
 * control it first takes control (T1d, source `viewer-input`).
 *
 * @module
 */

import { execFile } from "node:child_process";

import { HOSTAPI_ERROR } from "@wwt/protocol";
import type { ControlSource, Space, SpaceControl, SpaceId, SpaceRegistry } from "@wwt/protocol";

import type { ForegroundHelper, HostBrowser } from "./deps.js";
import { HostApiError, notAvailable, spaceNotFound, targetNotFound } from "./errors.js";
import { frontTarget } from "./screencaster.js";

/** Dependencies of {@link WindowControl}. */
export interface WindowControlDeps {
  registry: SpaceRegistry;
  control: SpaceControl;
  browser(profileId: string): HostBrowser | undefined;
  foreground?: ForegroundHelper;
  platform?: NodeJS.Platform;
  log?(line: string): void;
}

/** What `show` did (tests, CLI output). */
export interface ShowResult {
  spaceId: SpaceId;
  targetId: string;
  windowId?: number;
  restored: boolean;
}

/** Window and tab front-ing for host API clients. */
export class WindowControl {
  private readonly foreground: ForegroundHelper;

  constructor(private readonly deps: WindowControlDeps) {
    this.foreground = deps.foreground ?? defaultForeground(deps.platform ?? process.platform);
  }

  /**
   * Brings a Space window to the OS foreground (user request only).
   * @param targetId Tab to show (default: the tab the window already shows).
   * @param source Ownership source used if a different tab of an agent-controlled
   *   Space is chosen (a tab switch is a user action, T1). Default `app`.
   */
  async show(spaceId: SpaceId, targetId?: string, source: ControlSource = "app"): Promise<ShowResult> {
    const { space, browser } = this.resolve(spaceId);
    const front = frontTarget(space);
    const target = targetId ?? front;
    if (!target) throw new HostApiError(HOSTAPI_ERROR.TARGET_NOT_FOUND, `Space ${spaceId} has no tab`);
    if (!space.targetIds.includes(target)) throw targetNotFound(target, spaceId);
    if (target !== front && space.ownership === "agent") await this.deps.control.takeOver(spaceId, source);
    let windowId: number | undefined;
    let restored = false;
    try {
      const w = await browser.mux.browserCall("Browser.getWindowForTarget", { targetId: target });
      windowId = typeof w?.windowId === "number" ? w.windowId : undefined;
      if (windowId !== undefined && w?.bounds?.windowState === "minimized") {
        await browser.mux.browserCall("Browser.setWindowBounds", { windowId, bounds: { windowState: "normal" } });
        restored = true;
      }
    } catch (error) {
      this.deps.log?.(`hostapi: window state of ${target} unknown: ${(error as Error).message}`);
    }
    // The one real activateTarget: the user asked for this window.
    await browser.mux.browserCall("Target.activateTarget", { targetId: target });
    try {
      await this.foreground({ profileId: space.profileId, pid: browser.pid });
    } catch (error) {
      this.deps.log?.(`hostapi: foreground helper failed: ${(error as Error).message}`);
    }
    return { spaceId, targetId: target, windowId, restored };
  }

  /** Switches the visible tab inside the Space window without moving focus. */
  async activateTab(spaceId: SpaceId, targetId: string): Promise<void> {
    const { space, browser } = this.resolve(spaceId);
    if (!space.targetIds.includes(targetId)) throw targetNotFound(targetId, spaceId);
    const bridge = browser.bridge;
    if (!bridge || !bridge.available()) {
      throw notAvailable("switching tabs without focus needs the companion extension; use window.show to open the window");
    }
    if (frontTarget(space) === targetId) return;
    if (space.ownership === "agent") await this.deps.control.takeOver(spaceId, "viewer-input");
    await bridge.activateTab(targetId);
  }

  private resolve(spaceId: SpaceId): { space: Space; browser: HostBrowser } {
    const space = this.deps.registry.get(spaceId);
    if (!space) throw spaceNotFound(spaceId);
    const browser = this.deps.browser(space.profileId);
    if (!browser) throw notAvailable(`Chrome of profile ${space.profileId} is not running`);
    return { space, browser };
  }
}

/**
 * Default foreground helper. macOS: `Target.activateTarget` may raise the window
 * without activating the app, so the Chrome process is activated by pid through
 * AppKit (`NSRunningApplication.activateWithOptions`, JXA; no Apple Events to
 * other apps, so no Automation prompt). Not the `open -a "Google Chrome"` of the
 * design note: that can pick the user's own Chrome. Unverified.
 * Other platforms: nothing.
 */
export function defaultForeground(platform: NodeJS.Platform): ForegroundHelper {
  if (platform !== "darwin") return async () => {};
  return ({ pid }) =>
    new Promise<void>((resolve) => {
      if (!pid || !Number.isInteger(pid)) return resolve();
      const script = `ObjC.import('AppKit'); var a = $.NSRunningApplication.runningApplicationWithProcessIdentifier(${pid}); if (a) a.activateWithOptions(3);`;
      execFile("/usr/bin/osascript", ["-l", "JavaScript", "-e", script], { timeout: 3000 }, () => resolve());
    });
}
