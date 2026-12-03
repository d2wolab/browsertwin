/**
 * The host surface recovery uses, and the internal SDK client it acts through.
 * Everything goes through the public `SdkHostService` calls, so gates (ownership, Space boundary) apply
 * to recovery exactly as to a script, and window creation stays `background:true` (no focus steal).
 *
 * @module
 */

import type { SdkErrorResult, SdkHostService, SpaceRegistry } from "@wwt/protocol";

/** What {@link RecoveryManager} and {@link IdleReaper} need from the SDK host (`SdkHost` satisfies it). */
export type RecoveryHost = Pick<
  SdkHostService,
  | "openClient"
  | "closeClient"
  | "useTaskSpace"
  | "createTaskSpace"
  | "createTab"
  | "closeTaskSpace"
  | "completeTaskSpace"
  | "handOffTaskSpace"
  | "setAgentTaskState"
  | "sendCDPMessage"
> & {
  /** Space model (reads only). */
  readonly store: SpaceRegistry;
  /** Resolves when the Chrome of the profile is launched and tracked (shares an in-flight launch). */
  attachBrowser(profileId: string): Promise<void>;
  /** `createTaskSpace` that gives the Space `preferId` when it is free. Without it restored Spaces get new ids. */
  createTaskSpaceWithId?(clientId: string, name: string, profileId: string | undefined, preferId: number): ReturnType<SdkHostService["createTaskSpace"]>;
  /** Keeps automatic ids above these (ids of a previous run's Spaces waiting for a restore). */
  reserveSpaceIds?(ids: Iterable<number>): void;
  /** Makes Space lookups of other clients wait for a running restore (no half-restored Space, no duplicate by name). */
  setRestoreGate?(gate: ((clientId: string) => Promise<void> | undefined) | undefined): void;
};

/** `true` for the error object form of an SDK result. */
export function isSdkError(r: unknown): r is SdkErrorResult {
  return typeof r === "object" && r !== null && "error_code" in r;
}

let counter = 0;

/** One internal client of the host. */
export class RecoveryClient {
  /** Client id on the host. */
  readonly id: string;
  private opened = false;
  private nextCdpId = 1;

  constructor(
    private readonly host: RecoveryHost,
    label: string,
  ) {
    this.id = `wwt-${label}-${++counter}`;
  }

  /** Registers on the host (replies to raw CDP are ignored). */
  open(): this {
    this.host.openClient(this.id, { cdpMessage() {}, cdpSendError() {} }, { pid: process.pid });
    this.opened = true;
    return this;
  }

  /** Unregisters. */
  async close(): Promise<void> {
    if (!this.opened) return;
    this.opened = false;
    await this.host.closeClient(this.id).catch(() => undefined);
  }

  /** Raw CDP command through the host (goes through the same interceptors as a script's). */
  cdp(method: string, params: Record<string, unknown> = {}): void {
    this.host.sendCDPMessage(this.id, JSON.stringify({ id: this.nextCdpId++, method, params }));
  }
}
