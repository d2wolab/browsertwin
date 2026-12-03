/**
 * stall watcher.
 *
 * Watches the SDK commands that actually go to Chrome (marked by the last interceptor of the SDK table, so
 * commands an interceptor answered are never counted) and, when one stays unanswered past the limit of its kind,
 * either records that the Space *would have been* handed over (`observe`) or actually hands it over (`on`, T6).
 *
 * | kind | commands | limit | reason key (contract list only) |
 * |---|---|---|---|
 * | `input` | `Input.*` | 8 s | `manual_takeover` |
 * | `immediate` | `DOM.*`, `Page.getFrameTree`, `Page.captureScreenshot`, `Runtime.evaluate`/`callFunctionOn` without `awaitPromise` | 8 s | `manual_takeover` |
 * | `navigation` | `Page.navigate`, `Page.reload`, `Page.navigateToHistoryEntry` | 12 s | `manual_takeover` |
 * | `permission` | `Runtime.evaluate`/`callFunctionOn` with `awaitPromise` whose source calls a permission API | 3 s | from the API (`notifications`, `location`, …) |
 *
 * Other `awaitPromise` evaluations and everything else are not watched. Exclusions: the selected Space is not
 * `agent`, a JS dialog is open on the tab, the Space is in the post-return 30 s cooldown, and for `permission`
 * the permission is not in the `prompt` state (read in an isolated world, when the name can be queried).
 *
 * `on` never auto-`takeOver`s back; only the user (toolbar / app) or the agent's `takeOverTaskSpace` does.
 *
 * @module
 */

import type { InterceptContext } from "@wwt/protocol";

/** `off` (nothing), `observe` (record only), `on` (actual T6 hand-off). */
export type StallMode = "off" | "observe" | "on";

export type StallKind = "input" | "immediate" | "navigation" | "permission";

/** Limits in ms. */
export const STALL_LIMITS_MS: Readonly<Record<StallKind, number>> = { input: 8000, immediate: 8000, navigation: 12000, permission: 3000 };
/** No second T6 for a Space within this time after the user gives back. */
export const STALL_COOLDOWN_MS = 30_000;

/** What happened / would have happened. */
export interface StallRecord {
  spaceId: number;
  targetId?: string;
  kind: StallKind;
  method: string;
  /** How long the command had been unanswered. */
  ms: number;
  /** Contract reason key the hand-off uses / would use. */
  reason: string;
  /**
   * `would_handoff` — observe mode (ownership unchanged).
   * `handoff` — `on` mode, T6 ran (or was attempted).
   * `suppressed` — cooldown blocked a second T6 (task log only).
   */
  action: "would_handoff" | "handoff" | "suppressed";
  /** Present when `action === "suppressed"`. */
  suppressed?: "cooldown";
}

/** Permission API in an evaluated source → reason key, and the `permissions.query` name to confirm `prompt` with. */
const PERMISSION_APIS: ReadonlyArray<[RegExp, string, string | undefined]> = [
  [/Notification\s*\.\s*requestPermission\s*\(/, "notifications", "notifications"],
  [/geolocation\s*\.\s*(?:getCurrentPosition|watchPosition)\s*\(/, "location", "geolocation"],
  [/getUserMedia\s*\(/, "permission_prompt", undefined],
  [/clipboard\s*\.\s*read(?:Text)?\s*\(/, "clipboard", "clipboard-read"],
  [/requestMIDIAccess\s*\(/, "midi", "midi"],
  [/bluetooth\s*\.\s*requestDevice\s*\(/, "bluetooth", undefined],
  [/usb\s*\.\s*requestDevice\s*\(/, "usb", undefined],
  [/serial\s*\.\s*requestPort\s*\(/, "serial", undefined],
  [/hid\s*\.\s*requestDevice\s*\(/, "hid", undefined],
  [/getScreenDetails\s*\(/, "window_management", "window-management"],
  [/queryLocalFonts\s*\(/, "local_fonts", "local-fonts"],
  [/requestStorageAccess\s*\(/, "storage_access", "storage-access"],
  [/permissions\s*\.\s*request\s*\(/, "permission_prompt", undefined],
];

/** Kind, reason and permission name of a command, or `undefined` when it is not watched. */
export function classifyStall(method: string, params: Record<string, unknown> | undefined): { kind: StallKind; reason: string; permission?: string } | undefined {
  if (method.startsWith("Input.")) return { kind: "input", reason: "manual_takeover" };
  if (method === "Page.navigate" || method === "Page.reload" || method === "Page.navigateToHistoryEntry") return { kind: "navigation", reason: "manual_takeover" };
  if (method === "Runtime.evaluate" || method === "Runtime.callFunctionOn") {
    const source = method === "Runtime.evaluate" ? params?.expression : params?.functionDeclaration;
    if (params?.awaitPromise === true) {
      if (typeof source !== "string") return undefined;
      for (const [re, reason, permission] of PERMISSION_APIS) if (re.test(source)) return { kind: "permission", reason, ...(permission ? { permission } : {}) };
      return undefined; // ordinary async evaluation: legitimate long waits are common
    }
    return { kind: "immediate", reason: "manual_takeover" };
  }
  if (method.startsWith("DOM.") || method === "Page.getFrameTree" || method === "Page.captureScreenshot") return { kind: "immediate", reason: "manual_takeover" };
  return undefined;
}

/** What the watcher needs from the host. */
export interface StallWatcherDeps {
  mode: StallMode;
  /** Ownership of a Space now (`undefined` when gone). */
  ownership(spaceId: number): string | undefined;
  /** A JS dialog is open on this tab. */
  dialogOpen(targetId: string): boolean;
  /** `permissions.query({name}).state` read in the tab's isolated world; `undefined` when it cannot be read. */
  permissionState?(targetId: string, name: string): Promise<string | undefined>;
  onRecord(record: StallRecord): void;
  /**
   * `on` mode only: perform T6 (`ownership.takeOver(spaceId, "system", reason)`).
   * Must not reclaim control; the stalled Chrome command is left alone.
   */
  handOff?(record: StallRecord): void | Promise<void>;
  /**
   * `on` mode, after a hand-off took effect: ends the client's commands still waiting in that Space now, with the
   * same user-control error a new command gets (instead of the SDK's 15 s limit). Called once per client.
   */
  endPending?(clientId: string, spaceId: number): void;
  now?: () => number;
  /** Check interval (default 250 ms; tests drive {@link StallWatcher.check} directly with 0). */
  intervalMs?: number;
  /** Limit overrides (tests). */
  limits?: Partial<Record<StallKind, number>>;
  cooldownMs?: number;
}

interface Pending {
  clientId: string;
  id: number;
  method: string;
  spaceId: number;
  targetId?: string;
  kind: StallKind;
  reason: string;
  permission?: string;
  at: number;
  done?: boolean;
}

/** The watcher (one per SdkHost). */
export class StallWatcher {
  private readonly pending = new Map<string, Pending>();
  /** Cooldown clock per Space: observe = last record; on = last return-to-agent after a stall hand-off. */
  private readonly lastRecord = new Map<number, number>();
  /** Spaces that received a T6 and are waiting for the user to give back (starts cooldown then). */
  private readonly awaitingReturn = new Set<number>();
  private readonly now: () => number;
  private readonly limits: Record<StallKind, number>;
  private readonly cooldown: number;
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly deps: StallWatcherDeps) {
    this.now = deps.now ?? Date.now;
    this.limits = { ...STALL_LIMITS_MS, ...(deps.limits ?? {}) };
    this.cooldown = deps.cooldownMs ?? STALL_COOLDOWN_MS;
    const every = deps.intervalMs ?? 250;
    if (deps.mode !== "off" && every > 0) {
      this.timer = setInterval(() => void this.check(), every);
      this.timer.unref?.();
    }
  }

  get enabled(): boolean {
    return this.deps.mode !== "off";
  }

  get mode(): StallMode {
    return this.deps.mode;
  }

  /** A command passed every interceptor and goes to Chrome (called by the last interceptor). */
  sent(ctx: InterceptContext): void {
    if (!this.enabled || typeof ctx.command.id !== "number" || ctx.spaceId === undefined) return;
    const c = classifyStall(ctx.command.method, ctx.command.params as Record<string, unknown> | undefined);
    if (!c) return;
    this.pending.set(`${ctx.clientId}\u0000${ctx.command.id}`, {
      clientId: ctx.clientId,
      id: ctx.command.id,
      method: ctx.command.method,
      spaceId: ctx.spaceId,
      ...(ctx.targetId ? { targetId: ctx.targetId } : {}),
      ...c,
      at: this.now(),
    });
  }

  /** A reply (result or error) for a client's command reached the client. */
  replied(clientId: string, payload: string): void {
    if (!this.pending.size) return;
    const id = /^\{"id":(\d+)/.exec(payload)?.[1];
    if (id !== undefined) this.pending.delete(`${clientId}\u0000${id}`);
  }

  /** A client went away: its commands are no longer anyone's. */
  forgetClient(clientId: string): void {
    for (const [k, p] of this.pending) if (p.clientId === clientId) this.pending.delete(k);
  }

  /**
   * Control returned to the agent after a stall T6. Starts the 30 s cooldown.
   * No-op when this Space had no pending stall hand-off.
   */
  noteReturned(spaceId: number): void {
    if (!this.awaitingReturn.delete(spaceId)) return;
    this.lastRecord.set(spaceId, this.now());
  }

  /** Number of watched, unanswered commands (tests, diagnostics). */
  get size(): number {
    return this.pending.size;
  }

  /** Looks for commands past their limit. Each command is judged once. */
  async check(): Promise<void> {
    const now = this.now();
    for (const [key, p] of this.pending) {
      if (p.done) {
        // Never answered (Chrome gone, SDK gave up): forget after a while.
        if (now - p.at > 300_000) this.pending.delete(key);
        continue;
      }
      const ms = now - p.at;
      if (ms < this.limits[p.kind]) continue;
      p.done = true;
      if (this.deps.ownership(p.spaceId) !== "agent") continue;
      if (p.targetId && this.deps.dialogOpen(p.targetId)) continue;
      if (p.kind === "permission" && p.permission && p.targetId && this.deps.permissionState) {
        const state = await this.deps.permissionState(p.targetId, p.permission).catch(() => undefined);
        if (state !== undefined && state !== "prompt") continue;
        if (!this.pending.has(key)) continue; // answered meanwhile
        if (this.deps.ownership(p.spaceId) !== "agent") continue;
      }
      const last = this.lastRecord.get(p.spaceId);
      if (last !== undefined && now - last < this.cooldown) {
        this.deps.onRecord({
          spaceId: p.spaceId,
          ...(p.targetId ? { targetId: p.targetId } : {}),
          kind: p.kind,
          method: p.method,
          ms,
          reason: p.reason,
          action: "suppressed",
          suppressed: "cooldown",
        });
        continue;
      }
      if (this.deps.mode === "on") {
        const record: StallRecord = {
          spaceId: p.spaceId,
          ...(p.targetId ? { targetId: p.targetId } : {}),
          kind: p.kind,
          method: p.method,
          ms,
          reason: p.reason,
          action: "handoff",
        };
        this.awaitingReturn.add(p.spaceId);
        this.deps.onRecord(record);
        try {
          await this.deps.handOff?.(record);
        } catch {
          // fall through: if ownership stayed agent, arm cooldown so we do not loop
        }
        if (this.deps.ownership(p.spaceId) === "agent") {
          this.awaitingReturn.delete(p.spaceId);
          this.lastRecord.set(p.spaceId, now);
        } else {
          this.endPendingOf(p.spaceId);
        }
      } else {
        this.lastRecord.set(p.spaceId, now);
        this.deps.onRecord({
          spaceId: p.spaceId,
          ...(p.targetId ? { targetId: p.targetId } : {}),
          kind: p.kind,
          method: p.method,
          ms,
          reason: p.reason,
          action: "would_handoff",
        });
      }
    }
  }

  /** Ends every watched command still waiting in the Space (one user-control error per client). */
  private endPendingOf(spaceId: number): void {
    const clients = new Set<string>();
    for (const [k, q] of this.pending) {
      if (q.spaceId !== spaceId) continue;
      this.pending.delete(k);
      clients.add(q.clientId);
    }
    for (const c of clients) {
      try {
        this.deps.endPending?.(c, spaceId);
      } catch {
        // a client that went away meanwhile
      }
    }
  }

  dispose(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.pending.clear();
    this.awaitingReturn.clear();
  }
}

/**
 * `WWT_STALL_HANDOFF` → mode.
 * Default `on` (actual T6 hand-off). `observe` records only; `off` disables.
 */
export function stallModeFromEnv(value: string | undefined): StallMode {
  if (value === "off") return "off";
  if (value === "observe") return "observe";
  return "on";
}
