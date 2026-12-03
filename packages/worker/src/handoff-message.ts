/**
 * The message of the next `task.handOff({ message })`: the TaskSpace wrapper (`augment/agent-help`)
 * parks it here right before calling the SDK's `handOff()`, and the SDK proxy hands it to the daemon with the
 * `handOffTaskSpace` call the SDK makes (the SDK itself takes no message). Taken once.
 *
 * @module
 */

let next: string | undefined;

/** Parks the message for the next `handOffTaskSpace` call (`undefined` clears it). */
export function setNextHandOffMessage(message: string | undefined): void {
  next = message;
}

/** Takes the parked message (once). */
export function takeHandOffMessage(): string | undefined {
  const m = next;
  next = undefined;
  return m;
}
