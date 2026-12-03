/**
 * Control that went to the person only because the BrowserTwin extension went away comes back when it does (the extension was turned off, the stall watcher handed the Space over (`source: "system"`), and
 * turning the extension on again did not give it back).
 *
 * A hand-off from `agent` to the person with `source: "system"` (the stall watcher) that falls into the time the
 * extension was gone (see `CdpExtensionBridge.downSince`) is remembered as "waiting for the extension". When the bridge
 * reports the extension back:
 * - the Space still waits with the person and the person has done nothing in it since (no input, no control change):
 *   it is given back to the agent (`giveBack(…, "system")`, so `resumePending` is set like any give-back);
 * - the person took control, gave it back themselves, or used the page: nothing is returned.
 * While waiting, {@link ExtensionReturn.noteOf} tells the agent why control is with the person and that it comes back by
 * itself (the worker adds it to the "user in control" error).
 *
 * @module
 */

import type { ControlEvent, SpaceControl, SpaceId, SpaceRegistry, Unsubscribe } from "@wwt/protocol";

/** What the module needs from the extension bridge. */
export interface ExtensionLifecycle {
  /** Epoch ms since which the extension has been gone, or undefined. */
  readonly downSince?: number;
  onAvailability(listener: (available: boolean) => void): Unsubscribe;
}

/** Options of {@link attachExtensionReturn}. */
export interface ExtensionReturnOptions {
  registry: Pick<SpaceRegistry, "get" | "events">;
  control: Pick<SpaceControl, "giveBack">;
  bridge: ExtensionLifecycle;
  /** Epoch ms of the person's last input in a Space (`UiAttachment.lastUserInputAt`). */
  lastUserInputAt?(spaceId: SpaceId): number | undefined;
  /**
   * How long before the loss was noticed a hand-off still counts as caused by it (default 20 s): the stall watcher's
   * clock starts with the command that hung, before the bridge noticed anything.
   */
  slackMs?: number;
  log?(message: string): void;
}

/** Handle of {@link attachExtensionReturn}. */
export interface ExtensionReturn {
  /** Why the Space is with the person, when it is because of the extension; for the agent's error text. */
  noteOf(spaceId: SpaceId): string | undefined;
  /** Spaces waiting for the extension (tests, diagnostics). */
  waiting(): SpaceId[];
  dispose(): void;
}

/** What the agent is told while a Space waits for the extension. */
export const EXTENSION_WAIT_NOTE =
  "BrowserTwin's browser extension is off, so control of this task space went to the user. It is waiting for the extension: " +
  "when the extension is on again (chrome://extensions) the space comes back to the agent by itself, unless the user takes it. " +
  "Do not take control back yourself; tell the user the extension is off, then end this round.";

/** See the module comment. */
export function attachExtensionReturn(o: ExtensionReturnOptions): ExtensionReturn {
  const pending = new Map<SpaceId, { at: number }>();
  const slack = o.slackMs ?? 20_000;
  const offs: Unsubscribe[] = [];

  offs.push(
    o.registry.events.on("control", (e: ControlEvent) => {
      const caused = e.from === "agent" && e.to === "agentDelegatedToUser" && e.source === "system" && o.bridge.downSince !== undefined && e.at >= o.bridge.downSince - slack;
      if (caused) {
        pending.set(e.spaceId, { at: e.at });
        o.log?.(`extension return: space ${e.spaceId} went to the person while the extension was gone; waiting for it`);
      } else if (pending.has(e.spaceId)) {
        pending.delete(e.spaceId); // any other change of control (the person took it, gave it back, the agent took it) ends the wait
      }
    }),
    o.registry.events.on("closed", ({ spaceId }) => void pending.delete(spaceId)),
    o.bridge.onAvailability((available) => {
      if (!available || pending.size === 0) return;
      for (const [spaceId, wait] of [...pending]) {
        pending.delete(spaceId);
        const space = o.registry.get(spaceId);
        const touched = (o.lastUserInputAt?.(spaceId) ?? 0) >= wait.at;
        if (!space || space.ownership !== "agentDelegatedToUser" || touched) {
          o.log?.(`extension return: space ${spaceId} is not given back (${!space ? "gone" : touched ? "the person used it" : `it is ${space.ownership}`})`);
          continue;
        }
        o.log?.(`extension return: the extension is back, giving space ${spaceId} back to the agent`);
        void o.control.giveBack(spaceId, "system").catch((error) => o.log?.(`extension return: give-back of ${spaceId} failed: ${(error as Error)?.message ?? error}`));
      }
    }),
  );

  return {
    noteOf: (spaceId) => (pending.has(spaceId) ? EXTENSION_WAIT_NOTE : undefined),
    waiting: () => [...pending.keys()],
    dispose: () => {
      for (const off of offs.splice(0)) off();
      pending.clear();
    },
  };
}
