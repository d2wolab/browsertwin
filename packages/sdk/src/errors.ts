// Derived from an MIT-licensed SDK (see packages/sdk/LICENSE); modified for BrowserTwin.
/**
 * Shared handling for runtime binding errors.
 *
 * Browser-side failures expose two signals:
 *   - human-readable text (`error` on resolved results, `message` on rejected
 *     Errors), and
 *   - a stable `error_code` such as BTWIN_TASK_SPACE_USER_IN_CONTROL.
 *
 * The code is the durable contract; the wording can drift between builds. Branch
 * on the code (isBtwinUserControlError), not on the message. BTWIN_ERROR_MESSAGES is
 * where btwin owns its wording for the few codes an agent must act on; every
 * other code (and any unknown future code) defers to the native error message.
 *
 * Codes have one spelling, `BTWIN_<MEANING>`, inside the SDK and in errors
 * handed to scripts.
 *
 * Single source of truth — error handling was previously duplicated across
 * helpers.ts and driver/nav.ts.
 */

import { markHardStop } from "./output-sink.js";

/** Stable error codes emitted by the native bindings. */
export const BTWIN_ERROR_CODES = [
  "BTWIN_BROWSER_UNAVAILABLE",
  "BTWIN_CDP_CHANNEL_UNAVAILABLE",
  "BTWIN_CDP_SEND_FAILED",
  "BTWIN_INVALID_ARGUMENT",
  "BTWIN_INVALID_RESULT_PAYLOAD",
  "BTWIN_OPERATION_FAILED",
  "BTWIN_RESULT_CONVERSION_FAILED",
  "BTWIN_SNAPSHOT_FAILED",
  "BTWIN_TASK_HOST_DISCONNECTED",
  "BTWIN_TASK_SPACE_INACTIVE",
  "BTWIN_TASK_SPACE_NAME_IN_USE",
  "BTWIN_TASK_SPACE_NOT_FOUND",
  "BTWIN_TASK_SPACE_NOT_SELECTED",
  "BTWIN_TASK_SPACE_UNAVAILABLE",
  "BTWIN_TASK_SPACE_USER_IN_CONTROL",
  "BTWIN_WEB_CONTENTS_UNAVAILABLE",
] as const;

export type BtwinErrorCode = (typeof BTWIN_ERROR_CODES)[number];

/**
 * Codes whose wording btwin owns. A listed code returns this static, id-less
 * message instead of the native error message — reserved for the two business signals
 * an agent must react to, not just report. Every other code is absent here and defers
 * to the native error message (and any unknown future code does too), which is more
 * specific than any static line.
 */
const BTWIN_ERROR_MESSAGES: Partial<Record<BtwinErrorCode, string>> = {
  // The native code does not say who ended the task or moved control: the
  // agent's own task.finish() / task.handOff() produce the same codes as user
  // actions in the browser. Keep this wording neutral about the cause.
  BTWIN_TASK_SPACE_INACTIVE: [
    "This task space is no longer assigned to the agent: its task has ended, either through task.finish() or by the user, so browser commands are paused.",
    "This is a hard stop, not an obstacle to route around — do not retry and do not take ownership back on your own. takeOverTaskSpace() cannot resume an ended task.",
    "Wait until the user explicitly asks you to continue in this space, then claim it and resume:",
    "  const task = await claimTaskSpace(spaceId)",
    "",
    `Offer the user choices like "Continue" or "Done" if your harness supports it; otherwise tell them: "This task has ended and the space is yours. Reply 'continue' if you want me to resume in it."`,
  ].join("\n"),
  BTWIN_TASK_SPACE_USER_IN_CONTROL: [
    "Control of this task space is with the user, either through task.handOff() or a takeover in the browser, so browser commands are paused.",
    "This is a hard stop, not an obstacle to route around — do not retry and do not take control back on your own.",
    "Wait until the user explicitly asks you to continue, then take control back and resume:",
    "  const task = await takeOverTaskSpace(spaceId)",
    "",
    `Offer the user choices like "Continue" or "Finish task" if your harness supports it; otherwise tell them: "You now control this task space. Reply 'continue' when ready and I will resume."`,
  ].join("\n"),
};

const USER_CONTROL_GUIDANCE =
  BTWIN_ERROR_MESSAGES.BTWIN_TASK_SPACE_USER_IN_CONTROL as string;

const USER_CONTROL_REASON_MESSAGES = Object.freeze({
  notifications: permissionPrompt("notifications"),
  location: permissionPrompt("location access"),
  camera: permissionPrompt("camera access"),
  microphone: permissionPrompt("microphone access"),
  pan_tilt_zoom_microphone: permissionPrompt(
    "camera control and microphone access",
  ),
  midi: permissionPrompt("MIDI device access"),
  bluetooth: userPromptGuidance(
    "A browser device chooser for Bluetooth has appeared.",
  ),
  usb: userPromptGuidance("A browser device chooser for USB has appeared."),
  serial: userPromptGuidance(
    "A browser port chooser for serial access has appeared.",
  ),
  hid: userPromptGuidance("A browser device chooser for HID has appeared."),
  protocol_handler: permissionPrompt("protocol handler registration"),
  clipboard: permissionPrompt("clipboard access"),
  local_network_access: permissionPrompt("local network access"),
  storage_access: permissionPrompt("storage access"),
  window_management: permissionPrompt("window management"),
  local_fonts: permissionPrompt("local font access"),
  permission_prompt: userPromptGuidance(
    "A browser permission prompt or device chooser has appeared.",
  ),
  manual_takeover: USER_CONTROL_GUIDANCE,
});

function permissionPrompt(access: string): string {
  return userPromptGuidance(
    `A browser permission prompt for ${access} has appeared.`,
  );
}

function userPromptGuidance(firstLine: string): string {
  return [
    firstLine,
    "The user now controls this task space. Wait for the user to handle the prompt.",
    "Resume only after the user confirms, using takeOverTaskSpace(spaceId).",
  ].join("\n");
}

/** Type guard for codes this build knows about. */
export function isBtwinErrorCode(value: unknown): value is BtwinErrorCode {
  return (
    typeof value === "string" &&
    (BTWIN_ERROR_CODES as readonly string[]).includes(value)
  );
}

/**
 * Pull the stable error_code out of any btwin error shape: resolved
 * `{ error, error_code }` objects, rejected/thrown Errors carrying `.error_code`,
 * or a bare known code string. Returns the canonical code (which may be one this build
 * does not know about yet) or undefined when none is present.
 */
export function btwinErrorCode(err: unknown): string | undefined {
  if (typeof err === "string") {
    return isBtwinErrorCode(err) ? err : undefined;
  }
  if (err && typeof err === "object") {
    const code = (err as Record<string, unknown>).error_code;
    if (typeof code === "string" && code) return code;
  }
  return undefined;
}

/**
 * Resolve any btwin error into a stable `{ code, message }` pair.
 *
 * For a code btwin owns wording for, `message` is that owned wording.
 * Otherwise (a code not owned here, or an unknown future code) it falls back to
 * the native error message the binding returned, then the bare code, then a
 * generic string. `code` is the stable classifier and may be undefined.
 */
export function resolveBtwinError(err: unknown): {
  code?: string;
  message: string;
} {
  const code = btwinErrorCode(err);
  const message =
    (code === "BTWIN_TASK_SPACE_USER_IN_CONTROL"
      ? resolveUserControlMessage(err)
      : isBtwinErrorCode(code)
        ? BTWIN_ERROR_MESSAGES[code]
        : undefined) ??
    nativeErrorText(err) ??
    code ??
    "Unknown btwin error";
  return { code, message };
}

function resolveUserControlMessage(err: unknown): string {
  const nativeText = nativeErrorText(err);
  if (nativeText && Object.hasOwn(USER_CONTROL_REASON_MESSAGES, nativeText)) {
    return USER_CONTROL_REASON_MESSAGES[
      nativeText as keyof typeof USER_CONTROL_REASON_MESSAGES
    ];
  }
  return USER_CONTROL_GUIDANCE;
}

/** Whether a btwin error means the task is currently under user control. */
export function isBtwinUserControlError(err: unknown): boolean {
  return btwinErrorCode(err) === "BTWIN_TASK_SPACE_USER_IN_CONTROL";
}

/**
 * Probe control without turning the expected user-control response into a hard
 * stop. Native bindings can report failures either by rejecting or by resolving an
 * `{ error, error_code }` object, so both paths must be inspected here.
 */
export async function probeAgentControl(
  invokeSnapshot: () => unknown | Promise<unknown>,
): Promise<boolean> {
  let result: unknown;
  try {
    result = await invokeSnapshot();
  } catch (error) {
    if (isBtwinUserControlError(error)) return false;
    throw error;
  }
  if (isResolvedBtwinError(result)) {
    if (isBtwinUserControlError(result)) return false;
    throw buildBtwinError(result);
  }
  return true;
}

function isResolvedBtwinError(
  value: unknown,
): value is { error: unknown; error_code?: unknown } {
  return (
    value !== null &&
    typeof value === "object" &&
    "error" in value &&
    (value as { error?: unknown }).error != null
  );
}

/**
 * Codes that halt the whole agent task rather than mark a routable obstacle: a task
 * space the user has taken back, or one that is inactive / not assigned to this agent.
 * Both require the user to explicitly hand control back before work can resume.
 */
function isBtwinHardStopCode(code: string | undefined): boolean {
  return (
    code === "BTWIN_TASK_SPACE_USER_IN_CONTROL" ||
    code === "BTWIN_TASK_SPACE_INACTIVE"
  );
}

/**
 * Build an Error carrying the resolved message and stable error_code from any btwin
 * error shape. `op`, when given, prefixes the message with the failing operation.
 * Shared by invokeBtwin and the CDP-send failure path so every btwin failure surfaces
 * an identical Error shape.
 */
export function buildBtwinError(
  err: unknown,
  op?: string,
): Error & { error_code?: string } {
  const { code, message } = resolveBtwinError(err);
  if (isBtwinHardStopCode(code)) {
    // buildBtwinError is the single birthplace of every btwin error — invokeBtwin and the
    // CDP-send failure path both route through it — so recording the hard stop here
    // catches it even when the agent's own try/catch later swallows the thrown Error.
    // The op-less owned message is the one the agent should see, regardless of which
    // operation surfaced it.
    markHardStop(message);
  }
  const error: Error & { error_code?: string } = new Error(
    op ? `${op}: ${message}` : message,
  );
  if (code) error.error_code = code;
  return error;
}

/**
 * Invoke a native binding and normalize synchronous throws, rejected Promises, and
 * resolved `{ error, error_code }` objects. Control-wait probes intentionally bypass
 * this helper because observing user control is their expected result, not a hard stop.
 */
export async function invokeBtwin<T>(
  op: string,
  invoke: () => T | Promise<T>,
): Promise<T> {
  let result: T;
  try {
    result = await invoke();
  } catch (error) {
    throw buildBtwinError(error, op);
  }
  if (
    result &&
    typeof result === "object" &&
    "error" in result &&
    result.error != null
  ) {
    throw buildBtwinError(result, op);
  }
  return result;
}

/**
 * The native error message from any btwin error shape — the binding's runtime
 * `error`/`message` text (dynamic, may vary across builds). Ignores bare codes.
 */
function nativeErrorText(err: unknown): string | undefined {
  if (typeof err === "string") {
    return isBtwinErrorCode(err) ? undefined : err;
  }
  if (err && typeof err === "object") {
    const obj = err as Record<string, unknown>;
    if (obj.error != null) return formatBtwinError(obj.error);
    if (typeof obj.message === "string" && obj.message) return obj.message;
  }
  return undefined;
}

export function formatBtwinError(err: unknown): string {
  if (err == null) return String(err);
  if (typeof err === "string") return err;
  if (typeof err === "object") {
    const obj = err as Record<string, unknown>;
    if (typeof obj.message === "string") return obj.message;
    try {
      return JSON.stringify(err);
    } catch {
      return String(err);
    }
  }
  return String(err);
}
