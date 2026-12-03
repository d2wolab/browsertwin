/**
 * Plain-language guidance printed when control is with the user (found in evaluations:
 * an agent without prior knowledge tried `takeOverTaskSpace` after `handOff()` when the user did not
 * answer). Not a contract marker: embedding apps and other callers read only the SDK's own
 * markers (`[btwin:*]`), so these lines are display text.
 *
 * @module
 */

/** The id in `"<id> has been handed off to the user."` (the native result of `handOffTaskSpace`). */
export function handedOffSpaceId(value: unknown): number | undefined {
  const m = typeof value === "string" ? /^(\d+) has been handed off to the user\.$/.exec(value) : null;
  return m ? Number(m[1]) : undefined;
}

/**
 * What the agent should do while the user has control.
 * @param spaceId Task space id, when known.
 */
export function userControlGuidance(spaceId?: number): string {
  const id = spaceId === undefined ? "<id>" : String(spaceId);
  return (
    `btwin: the user has control of task space ${id}. Do not take control back. ` +
    `Tell the user what they need to do (task.handOff({ message }) shows it in the browser). ` +
    `To go on by yourself once they hand back (Resume or Ctrl+Shift+Y), run \`btwin wait-control ${id}\` in the background ` +
    `(it exits when control is back) and continue with taskSpace(${id}) then; inside a script, task.handOff({ wait: true }) waits up to 15 min. ` +
    `If the user says in the chat that they are done, continue with takeOverTaskSpace(${id}). ` +
    `A different goal may go on in a new task space meanwhile; leave this one untouched.`
  );
}

/**
 * Said when `takeOverTaskSpace` / `claimTaskSpace` was refused because the user kept using the space: the next step is
 * to wait for the user, not to retry.
 */
export function userStillActiveNotice(spaceId?: number): string {
  const id = spaceId === undefined ? "<id>" : String(spaceId);
  return (
    `btwin: the user is still using task space ${id} (typing or clicking), so it stays under the user's control. ` +
    `Do not retry takeOverTaskSpace or claimTaskSpace. Tell the user, then wait until they hand control back or say they are done.`
  );
}

/** The `takeOverTaskSpace` / `claimTaskSpace` result that means "the user kept using the space" (daemon detail). */
export function stillActiveSpaceId(value: unknown): number | undefined | false {
  const v = value as { error_code?: unknown; detail?: unknown; spaceId?: unknown } | null;
  if (!v || typeof v !== "object" || v.error_code !== "BTWIN_TASK_SPACE_USER_IN_CONTROL" || v.detail !== "user-still-active") return false;
  return typeof v.spaceId === "number" ? v.spaceId : undefined;
}

/** Timeouts that mean "control is still with the user". */
const CONTROL_WAIT_TIMEOUT = /^(?:task\.waitForControl|waitForAgentControl) timed out after /;

/** True when `message` is a wait-for-control timeout. */
export function isControlWaitTimeout(message: unknown): boolean {
  return typeof message === "string" && CONTROL_WAIT_TIMEOUT.test(message);
}
