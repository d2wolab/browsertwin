/**
 * An agent tab that is behind another tab of its window (on Windows the tab was moved into another
 * window where it was not the active tab; every action failed with "element is not visible in the viewport" and
 * nothing said why).
 *
 * Only when an action's element lookup has FAILED as "not visible" (`obstruction.ts` calls {@link ForegroundRescue.rescue}
 * with that answer) and the tab is not the one in front of its window. Where an action on a hidden tab works (macOS),
 * nothing changes: the tab is never switched "just in case".
 *
 * Decision, by who has the tab that IS in front of that window:
 * - an agent tab of an agent-owned Space (this Space or another): the agent's tab is brought forward inside its own
 *   window (`chrome.tabs.update({ active: true })` through the extension: it switches the tab strip only, the OS window
 *   is neither raised nor focused) and the action goes on. Two agents working in one window switch the tab each time.
 * - anything else (the person's own tab, a tab of a Space that is the person's or with the person, a tab the daemon
 *   does not know): it is the person's view. It is never taken away; the action fails at once with a message that says
 *   what is wrong and what the person can do, and control does not change.
 * Without the extension (or a bridge that cannot tell) nothing is done.
 *
 * @module
 */

import type { ExtensionBridge, ExtensionTabState, SpaceId } from "@wwt/protocol";

/** What the rescue needs from the host. */
export interface ForegroundDeps {
  /** The Chrome's extension bridge (absent or not available: no rescue). */
  bridge(): Pick<ExtensionBridge, "available" | "activateTab"> & { tabState?: ExtensionBridge["tabState"] } | undefined;
  /** Owner Space of a tab, with its ownership (`undefined`: not in any Space the daemon tracks). */
  spaceOfTarget(targetId: string): { id: SpaceId; ownership: string; name?: string } | undefined;
  /** Title of one of our tabs, for the message. */
  titleOf?(targetId: string): string | undefined;
  /** The person's own tab in an agent window (`WWT_USER_TABS`). */
  isUserTab?(spaceId: SpaceId, targetId: string): boolean;
  /** How long the tab gets to show itself after it was brought forward (default 150 ms). */
  settleMs?: number;
  /** Bound of the extension call (default 2500 ms). */
  stateTimeoutMs?: number;
  log?(message: string): void;
}

/** Result of {@link ForegroundRescue.rescue}. */
export type Rescue =
  /** The tab was brought forward; send the same command again. */
  | { activated: true }
  /** The tab stays behind the person's tab: fail with this text. */
  | { text: string };

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Message for an agent tab behind the person's tab. Exported for tests. */
export function hiddenBehindPersonMessage(tabTitle: string | undefined, front: ExtensionTabState["front"]): string {
  const tab = tabTitle ? `The agent's tab "${clip(tabTitle)}"` : "The agent's tab";
  const inFront = front?.title ? `the tab "${clip(front.title)}"` : "another tab";
  return (
    `${tab} is behind ${inFront} in its window, so the page does not show it and the element cannot be reached. ` +
    "That tab is the user's, so BrowserTwin does not switch away from it. " +
    "Tell the user to click the agent's tab in that window (or move it back to its own window), then try again; " +
    "do not retry before they say it is done."
  );
}

const clip = (s: string) => (s.length > 60 ? `${s.slice(0, 57)}...` : s);

/** See the module comment. */
export class ForegroundRescue {
  constructor(private readonly deps: ForegroundDeps) {}

  /**
   * @param targetId The tab the failed action is on.
   * @param opts onlyTell: do not bring the tab forward (an agent tab in front is then left as it is); only the
   *   person's-tab message is given. Used on Windows at the first scroll request, where nothing has failed yet;
   *   	imeoutMs bounds the extension call there (an extension that was just switched off does not answer, and the
   *   action must not lose its own time to the question).
   * @returns What to do, or undefined when this is not the cause (tab in front, no extension, unknown).
   */
  async rescue(targetId: string, opts: { onlyTell?: boolean; timeoutMs?: number } = {}): Promise<Rescue | undefined> {
    const bridge = this.deps.bridge();
    if (!bridge?.available() || typeof bridge.tabState !== "function") return undefined;
    let state: ExtensionTabState | undefined;
    try {
      state = await withTimeout(bridge.tabState(targetId), opts.timeoutMs ?? this.deps.stateTimeoutMs ?? 2500);
    } catch (error) {
      this.deps.log?.(`foreground: tab state of ${targetId} failed: ${(error as Error)?.message ?? error}`);
      return undefined;
    }
    if (!state || state.active) return undefined;
    const front = state.front;
    const owner = front?.targetId ? this.deps.spaceOfTarget(front.targetId) : undefined;
    const agentsOwn = !!front?.targetId && !!owner && owner.ownership === "agent" && !this.deps.isUserTab?.(owner.id, front.targetId);
    if (!agentsOwn) return { text: hiddenBehindPersonMessage(this.deps.titleOf?.(targetId), front) };
    if (opts.onlyTell) return undefined;
    try {
      await bridge.activateTab(targetId);
    } catch (error) {
      this.deps.log?.(`foreground: could not bring ${targetId} forward: ${(error as Error)?.message ?? error}`);
      return undefined;
    }
    await sleep(this.deps.settleMs ?? 150);
    return { activated: true };
  }
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([p, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`no answer within ${ms} ms`)), ms)))]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}
