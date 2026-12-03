/**
 * AgentInputState — what the agent's input commands left behind, per tab.
 *
 * Fed by the `Input.*` interceptor with the SDK's own commands (before the
 * humanizer). At take-over time the controller asks it for
 * - buttons/keys pressed but not released → one `mouseReleased`/`keyUp` each,
 * - the agent command that was cut short (`interrupted`).
 *
 * @module
 */

import type { AgentInputLog, CdpCommand, InterruptedCommand } from "@wwt/protocol";

interface PressedMouse {
  sessionId: string;
  x: number;
  y: number;
  button: string;
  modifiers: number;
}

interface PressedKey {
  sessionId: string;
  key?: string;
  code?: string;
  windowsVirtualKeyCode?: number;
  modifiers: number;
}

/** A release command to send at take-over. */
export interface ReleaseCommand {
  targetId: string;
  sessionId: string;
  method: "Input.dispatchMouseEvent" | "Input.dispatchKeyEvent";
  params: Record<string, unknown>;
}

/** Window in which the last agent input counts as "in progress" when no ack data exists. */
export const INTERRUPT_WINDOW_MS = 1000;

const num = (v: unknown, d = 0) => (typeof v === "number" && Number.isFinite(v) ? v : d);

/** Per-tab agent input bookkeeping. */
export class AgentInputState {
  private readonly mouse = new Map<string, PressedMouse>();
  private readonly keys = new Map<string, Map<string, PressedKey>>();
  private readonly last = new Map<string, InterruptedCommand>();

  constructor(private readonly now: () => number = Date.now) {}

  /** Records one SDK input command sent on `sessionId` to `targetId`. */
  record(targetId: string, command: CdpCommand): void {
    const p = command.params ?? {};
    const sessionId = command.sessionId ?? "";
    this.last.set(targetId, { targetId, method: command.method, at: this.now() });
    if (command.method === "Input.dispatchMouseEvent") {
      const type = String(p.type ?? "");
      if (type === "mousePressed") {
        this.mouse.set(targetId, { sessionId, x: num(p.x), y: num(p.y), button: String(p.button ?? "left"), modifiers: num(p.modifiers) });
      } else if (type === "mouseReleased") {
        this.mouse.delete(targetId);
      } else if (type === "mouseMoved") {
        const m = this.mouse.get(targetId);
        if (m) {
          m.x = num(p.x, m.x);
          m.y = num(p.y, m.y);
        }
      }
      return;
    }
    if (command.method === "Input.dispatchKeyEvent") {
      const type = String(p.type ?? "");
      const id = String(p.code || p.key || p.windowsVirtualKeyCode || "");
      if (!id) return;
      let set = this.keys.get(targetId);
      if (type === "keyDown" || type === "rawKeyDown") {
        if (!set) {
          set = new Map();
          this.keys.set(targetId, set);
        }
        const k: PressedKey = { sessionId, modifiers: num(p.modifiers) };
        if (typeof p.key === "string") k.key = p.key;
        if (typeof p.code === "string") k.code = p.code;
        if (typeof p.windowsVirtualKeyCode === "number") k.windowsVirtualKeyCode = p.windowsVirtualKeyCode;
        set.set(id, k);
      } else if (type === "keyUp") {
        set?.delete(id);
      }
    }
  }

  /** Release commands for every unmatched press in `targetIds` (and clears them). */
  takeReleases(targetIds: readonly string[]): ReleaseCommand[] {
    const out: ReleaseCommand[] = [];
    for (const targetId of targetIds) {
      const m = this.mouse.get(targetId);
      if (m && m.sessionId) {
        out.push({
          targetId,
          sessionId: m.sessionId,
          method: "Input.dispatchMouseEvent",
          params: { type: "mouseReleased", x: m.x, y: m.y, button: m.button, buttons: 0, clickCount: 1, modifiers: m.modifiers },
        });
      }
      this.mouse.delete(targetId);
      const set = this.keys.get(targetId);
      for (const k of set?.values() ?? []) {
        if (!k.sessionId) continue;
        const params: Record<string, unknown> = { type: "keyUp", modifiers: 0 };
        if (k.key !== undefined) params.key = k.key;
        if (k.code !== undefined) params.code = k.code;
        if (k.windowsVirtualKeyCode !== undefined) params.windowsVirtualKeyCode = k.windowsVirtualKeyCode;
        out.push({ targetId, sessionId: k.sessionId, method: "Input.dispatchKeyEvent", params });
      }
      this.keys.delete(targetId);
    }
    return out;
  }

  /**
   * The agent command cut short by a take-over, if any:
   * 1. an AgentInputLog record still waiting for Chrome's answer (newest), else
   * 2. the last SDK input command if it was sent within {@link INTERRUPT_WINDOW_MS}.
   */
  interrupted(targetIds: readonly string[], log?: AgentInputLog): InterruptedCommand | undefined {
    const now = this.now();
    if (log) {
      let pending: InterruptedCommand | undefined;
      for (const targetId of targetIds) {
        for (const r of log.query(targetId, now - 30_000)) {
          if (r.ackAt === undefined && (!pending || r.sentAt >= pending.at)) {
            pending = { targetId, method: methodOfKind(r.kind), at: r.sentAt };
          }
        }
      }
      if (pending) return pending;
    }
    let latest: InterruptedCommand | undefined;
    for (const targetId of targetIds) {
      const l = this.last.get(targetId);
      if (l && now - l.at <= INTERRUPT_WINDOW_MS && (!latest || l.at >= latest.at)) latest = l;
    }
    return latest && { ...latest };
  }

  /** Drops state of a closed tab. */
  forget(targetId: string): void {
    this.mouse.delete(targetId);
    this.keys.delete(targetId);
    this.last.delete(targetId);
  }
}

function methodOfKind(kind: string): string {
  switch (kind) {
    case "mouse":
    case "wheel":
      return "Input.dispatchMouseEvent";
    case "key":
      return "Input.dispatchKeyEvent";
    default:
      return "Input.insertText";
  }
}
