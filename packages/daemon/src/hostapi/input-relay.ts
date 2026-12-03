/**
 * InputRelay: input from an app's live view → CDP input on the
 * streamed tab. App input is user input (T1d):
 *
 * - A press (`mousePressed`, key down / char that is not a modifier or copy,
 *   committed text) while the agent is in control first takes control
 *   (`takeOver(spaceId, 'viewer-input')`): the gate closes before the input
 *   reaches the page.
 * - Hover (`mouseMoved` without a held button) and passive keys never take
 *   over; while the agent is in control they are dropped so they do not
 *   disturb what the agent is doing.
 * - Wheel never takes over (U13): it is relayed and reported with
 *   `noteUserScroll`.
 * - Releases are relayed as they come (they pair a press already relayed).
 *
 * Korean and other IME text: only committed text is accepted
 * (`input.text` → `Input.insertText`, the paste path). There is no composition
 * relay (CDP cannot end a composition with a trusted event).
 *
 * Input goes on the stream's own internal session, not through the SDK path,
 * so the humanizer and the agent gate do not apply. No OS input is generated.
 *
 * @module
 */

import type { AgentInputRecord, SpaceControl, SpaceId, SpaceRegistry } from "@wwt/protocol";

import { imageToViewport } from "./coords.js";
import { invalidParams, notAvailable, spaceNotFound } from "./errors.js";
import { isPassiveKey, virtualKeyCode } from "./keys.js";
import type { Screencaster, StreamView } from "./screencaster.js";

const BUTTON_BIT: Record<string, number> = { left: 1, right: 2, middle: 4 };
const MOUSE_TYPES = new Set(["mousePressed", "mouseReleased", "mouseMoved"]);
const KEY_TYPES = new Set(["keyDown", "keyUp", "rawKeyDown", "char"]);
const BUTTONS = new Set(["none", "left", "middle", "right"]);

/** Dependencies of {@link InputRelay}. */
export interface InputRelayDeps {
  registry: SpaceRegistry;
  control: SpaceControl;
  screencaster: Screencaster;
  onViewerInput?(spaceId: SpaceId, record: AgentInputRecord): void;
  now?(): number;
}

/** Outcome of one relayed input (for tests and diagnostics). */
export interface RelayOutcome {
  /** Sent to the page. */
  sent: boolean;
  /** This input caused the take-over. */
  tookOver: boolean;
}

/** Relays app input to the streamed tab. */
export class InputRelay {
  /** Held mouse buttons per stream (CDP `buttons` bitmask). */
  private readonly held = new Map<string, number>();
  private readonly now: () => number;

  constructor(private readonly deps: InputRelayDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** `input.mouse`. */
  async mouse(p: Record<string, unknown>): Promise<RelayOutcome> {
    const stream = this.stream(p);
    const type = String(p.type);
    if (!MOUSE_TYPES.has(type)) throw invalidParams("type must be mousePressed, mouseReleased or mouseMoved");
    const button = p.button === undefined ? "none" : String(p.button);
    if (!BUTTONS.has(button)) throw invalidParams("button must be none, left, middle or right");
    const x = num(p, "x");
    const y = num(p, "y");
    const modifiers = mods(p);
    const clickCount = p.clickCount === undefined ? (type === "mouseMoved" ? 0 : 1) : num(p, "clickCount");
    const pt = this.point(stream, x, y);
    let held = this.held.get(stream.id) ?? 0;
    const bit = BUTTON_BIT[button] ?? 0;
    const press = type === "mousePressed";
    const passive = type === "mouseMoved" && held === 0;
    const gate = await this.gate(stream, press ? "take" : passive ? "passive" : "pass");
    if (!gate.relay) return { sent: false, tookOver: false };
    if (press) held |= bit;
    if (type === "mouseReleased") held &= ~bit;
    this.held.set(stream.id, held);
    await this.dispatch(stream, "Input.dispatchMouseEvent", {
      type,
      x: pt.x,
      y: pt.y,
      button,
      buttons: held,
      clickCount,
      modifiers,
    }, { kind: "mouse", type, x: pt.x, y: pt.y });
    return { sent: true, tookOver: gate.tookOver };
  }

  /** `input.wheel`. Never a take-over. */
  async wheel(p: Record<string, unknown>): Promise<RelayOutcome> {
    const stream = this.stream(p);
    const pt = this.point(stream, num(p, "x"), num(p, "y"));
    const deltaX = p.deltaX === undefined ? 0 : num(p, "deltaX");
    const deltaY = p.deltaY === undefined ? 0 : num(p, "deltaY");
    const space = this.space(stream);
    if (space.ownership === "agent") this.deps.control.noteUserScroll(stream.spaceId);
    await this.dispatch(stream, "Input.dispatchMouseEvent", {
      type: "mouseWheel",
      x: pt.x,
      y: pt.y,
      deltaX,
      deltaY,
      modifiers: mods(p),
      buttons: this.held.get(stream.id) ?? 0,
    }, { kind: "wheel", type: "mouseWheel", x: pt.x, y: pt.y });
    return { sent: true, tookOver: false };
  }

  /** `input.key`. */
  async key(p: Record<string, unknown>): Promise<RelayOutcome> {
    const stream = this.stream(p);
    const type = String(p.type);
    if (!KEY_TYPES.has(type)) throw invalidParams("type must be keyDown, keyUp, rawKeyDown or char");
    const key = typeof p.key === "string" ? p.key : "";
    const code = typeof p.code === "string" ? p.code : "";
    if (!key && !code) throw invalidParams("key or code is required");
    const text = typeof p.text === "string" ? p.text : undefined;
    const modifiers = mods(p);
    const down = type !== "keyUp";
    const passive = down && isPassiveKey(key, modifiers);
    const gate = await this.gate(stream, type === "keyUp" ? "pass" : passive ? "passive" : "take");
    if (!gate.relay) return { sent: false, tookOver: false };
    const vk = virtualKeyCode(code, key);
    const params: Record<string, unknown> = { type, key, code, modifiers };
    if (vk !== undefined) {
      params.windowsVirtualKeyCode = vk;
      params.nativeVirtualKeyCode = vk;
    }
    if (text !== undefined && type !== "keyUp" && type !== "rawKeyDown") {
      params.text = text;
      params.unmodifiedText = text;
    } else if (type === "keyDown" && key === "Enter") {
      params.text = "\r";
      params.unmodifiedText = "\r";
    }
    await this.dispatch(stream, "Input.dispatchKeyEvent", params, { kind: "key", type, key, code });
    return { sent: true, tookOver: gate.tookOver };
  }

  /** `input.text`: committed text only (no IME composition relay). */
  async text(p: Record<string, unknown>): Promise<RelayOutcome> {
    const stream = this.stream(p);
    if (typeof p.text !== "string" || p.text.length === 0) throw invalidParams("text must be a non-empty string");
    if (p.text.length > 100_000) throw invalidParams("text is longer than 100000 characters");
    const gate = await this.gate(stream, "take");
    await this.dispatch(stream, "Input.insertText", { text: p.text }, { kind: "text", type: "insertText" });
    return { sent: true, tookOver: gate.tookOver };
  }

  /** Forgets a stopped stream. */
  forget(streamId: string): void {
    this.held.delete(streamId);
  }

  // ------------------------------------------------------------ internals

  private stream(p: Record<string, unknown>): StreamView {
    if (typeof p.streamId !== "string") throw invalidParams("streamId must be a string");
    return this.deps.screencaster.get(p.streamId);
  }

  private space(stream: StreamView) {
    const space = this.deps.registry.get(stream.spaceId);
    if (!space) throw spaceNotFound(stream.spaceId);
    return space;
  }

  private point(stream: StreamView, x: number, y: number) {
    if (!stream.geometry) throw notAvailable("no frame received yet on this stream; coordinates cannot be converted");
    return imageToViewport(stream.geometry, x, y);
  }

  /**
   * - `take`: takes control first when the agent has it.
   * - `passive`: dropped while the agent has control.
   * - `pass`: always relayed.
   */
  private async gate(stream: StreamView, kind: "take" | "passive" | "pass"): Promise<{ relay: boolean; tookOver: boolean }> {
    const space = this.space(stream);
    if (space.ownership !== "agent" || kind === "pass") return { relay: true, tookOver: false };
    if (kind === "passive") return { relay: false, tookOver: false };
    const event = await this.deps.control.takeOver(stream.spaceId, "viewer-input");
    return { relay: true, tookOver: event !== undefined };
  }

  private async dispatch(
    stream: StreamView,
    method: string,
    params: Record<string, unknown>,
    rec: Pick<AgentInputRecord, "kind" | "type"> & Partial<AgentInputRecord>,
  ): Promise<void> {
    const session = stream.session;
    if (!session) throw notAvailable("the stream is switching tabs; retry");
    const record: AgentInputRecord = { targetId: stream.targetId, synthesized: false, sentAt: this.now(), ...rec };
    this.deps.onViewerInput?.(stream.spaceId, record);
    await session.send(method, params);
    record.ackAt = this.now();
  }
}

function num(p: Record<string, unknown>, key: string): number {
  const v = p[key];
  if (typeof v !== "number" || !Number.isFinite(v)) throw invalidParams(`${key} must be a finite number`);
  return v;
}

function mods(p: Record<string, unknown>): number {
  const v = p.modifiers;
  if (v === undefined) return 0;
  if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > 15) throw invalidParams("modifiers must be an integer 0..15");
  return v;
}
