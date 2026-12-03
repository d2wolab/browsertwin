/**
 * Pure rules of user-input detection: which page
 * events count as a take-over and whether an event was caused by the agent
 * (matched against the AgentInputLog, I4).
 *
 * @module
 */

import { AGENT_INPUT_MATCH, type AgentInputRecord, type UserInputKind } from "@wwt/protocol";

/** Raw page event as seen by the content script or the isolated-world poller. */
export interface PageInput {
  type: "pointerdown" | "keydown" | "wheel" | "paste" | "drop" | "dragstart";
  /** Epoch ms in the page process. */
  at: number;
  /** Top frame. Coordinates of subframe events are frame-relative and not compared. */
  top: boolean;
  x?: number;
  y?: number;
  button?: number;
  key?: string;
  code?: string;
  /** 1 ctrl, 2 shift, 4 alt, 8 meta. */
  mods?: number;
}

/** Keys that never count as a take-over on their own. */
export const MODIFIER_KEYS: ReadonlySet<string> = new Set([
  "Shift",
  "Control",
  "Alt",
  "AltGraph",
  "Meta",
  "OS",
  "Super",
  "Hyper",
  "CapsLock",
  "NumLock",
  "ScrollLock",
  "Fn",
  "FnLock",
]);

/** Classification of one page input. */
export interface InputClass {
  /** Kind reported in `userInput`, or `null` when ignored entirely. */
  kind: UserInputKind | null;
  /** Whether an unmatched event of this kind is a take-over (wheel is not, U13). */
  takeover: boolean;
}

/** Copy shortcut: Ctrl+C / ⌘+C (with or without Shift), Ctrl+Insert. */
export function isCopyShortcut(input: PageInput): boolean {
  const mods = input.mods ?? 0;
  const ctrlOrMeta = (mods & 1) !== 0 || (mods & 8) !== 0;
  if (!ctrlOrMeta || (mods & 4) !== 0) return false;
  const k = (input.key ?? "").toLowerCase();
  return k === "c" || input.code === "KeyC" || input.key === "Insert";
}

/** Which inputs are a take-over. */
export function classifyInput(input: PageInput): InputClass {
  switch (input.type) {
    case "pointerdown":
      return input.button === undefined || input.button === 0 || input.button === 1 || input.button === 2
        ? { kind: "pointer", takeover: true }
        : { kind: null, takeover: false }; // back/forward mouse buttons show up as navigation instead
    case "keydown":
      if (input.key !== undefined && MODIFIER_KEYS.has(input.key)) return { kind: null, takeover: false };
      if (isCopyShortcut(input)) return { kind: null, takeover: false };
      return { kind: "key", takeover: true };
    case "wheel":
      return { kind: "wheel", takeover: false };
    case "paste":
      return { kind: "paste", takeover: true };
    case "drop":
      return { kind: "drop", takeover: true };
    case "dragstart":
      return { kind: "drag", takeover: true };
    default:
      return { kind: null, takeover: false };
  }
}

/** Matching windows. */
export interface MatchOptions {
  /** Coordinate tolerance (CSS px). */
  pixelTolerance: number;
  /** Grace after `ackAt`. */
  afterAckMs: number;
  /** Grace after `ackAt` for page events that fire asynchronously (wheel, paste, drop, dragstart). */
  asyncAfterAckMs: number;
  /** Slack before `sentAt` (clock granularity between processes). */
  beforeSentMs: number;
  /** Window of a record that was never acked. */
  pendingMaxMs: number;
}

/** Defaults (±2 px, 150 ms after the reply). */
export const DEFAULT_MATCH: MatchOptions = {
  pixelTolerance: AGENT_INPUT_MATCH.pixelTolerance,
  afterAckMs: AGENT_INPUT_MATCH.afterAckMs,
  asyncAfterAckMs: 1000,
  beforeSentMs: 5,
  pendingMaxMs: 2000,
};

/** How far back to query the log for one event. */
export const MATCH_LOOKBACK_MS = 3000;

function inWindow(r: AgentInputRecord, at: number, o: MatchOptions, afterAck = o.afterAckMs): boolean {
  if (at < r.sentAt - o.beforeSentMs) return false;
  const end = r.ackAt !== undefined ? r.ackAt + afterAck : r.sentAt + Math.max(o.pendingMaxMs, afterAck);
  return at <= end;
}

/** Keys whose DOM `key` is a name, not a character; IME/dead/unknown keys excluded (their name says nothing). */
function isNamedKey(key: string | undefined): boolean {
  return key !== undefined && [...key].length > 1 && key !== "Process" && key !== "Unidentified" && key !== "Dead";
}

const isKeyDown = (r: AgentInputRecord) => r.kind === "key" && (r.type === "keyDown" || r.type === "rawKeyDown");

function near(a: number | undefined, b: number | undefined, tol: number): boolean {
  if (a === undefined || b === undefined) return true;
  return Math.abs(a - b) <= tol;
}

/**
 * The agent record that explains this page event, if any.
 *
 * Chrome acks a CDP `mouseWheel`
 * before the page's asynchronous wheel event, and the native paste shortcut
 * fires `paste` after an asynchronous clipboard read, so those use the longer
 * {@link MatchOptions.asyncAfterAckMs}. A keydown whose key/code does not match
 * (SDK key names vs DOM `key` with modifiers, IME, dead keys) still counts as
 * the agent's when an agent keyDown is in the strict window: a human key landing
 * inside that window is far less likely than a naming mismatch.
 */
export function findAgentMatch(input: PageInput, records: readonly AgentInputRecord[], o: MatchOptions = DEFAULT_MATCH): AgentInputRecord | undefined {
  switch (input.type) {
    case "pointerdown":
      return records.find(
        (r) =>
          inWindow(r, input.at, o) &&
          r.kind === "mouse" &&
          r.type === "mousePressed" &&
          (!input.top || (near(input.x, r.x, o.pixelTolerance) && near(input.y, r.y, o.pixelTolerance))),
      );
    case "keydown": {
      const keys = records.filter((r) => isKeyDown(r) && inWindow(r, input.at, o));
      const exact = keys.find((r) => (r.key === undefined && r.code === undefined) || (r.key !== undefined && r.key === input.key) || (r.code !== undefined && r.code === input.code));
      if (exact) return exact;
      // A named key (ArrowDown, Escape, Tab...) is never what an agent's printable keystroke turns into.
      if (isNamedKey(input.key) && keys.every((r) => r.key !== undefined && [...r.key].length === 1)) return undefined;
      return keys[0];
    }
    case "wheel":
      return records.find((r) => (r.kind === "wheel" || r.type === "mouseWheel") && inWindow(r, input.at, o, o.asyncAfterAckMs));
    default:
      // paste / drop / dragstart: caused by a preceding agent key or mouse input.
      return records.find((r) => r.kind !== "wheel" && inWindow(r, input.at, o, o.asyncAfterAckMs));
  }
}
