/**
 * Public names of output markers and error codes.
 *
 * Every marker BrowserTwin prints is `[btwin:<name>]` and every error code is `BTWIN_<what>`. There is no other
 * spelling: output is never rewritten.
 *
 * @module
 */

/** Prefix of every error code. */
export const CODE_PREFIX = "BTWIN_";

/** Prefix of a marker (`[btwin:<name>]`). */
export const BTWIN_MARKER_PREFIX = "[btwin:";

/** Names of the SDK's contract markers (`[btwin:skill]`, `[btwin:notice]`, ...), which callers read as text. */
export const SDK_MARKER_NAMES = ["skill", "notice", "pages", "skill-stale"] as const;

/** Every error code a script can see. */
export const KNOWN_ERROR_CODES = [
  "BTWIN_BROWSER_UNAVAILABLE",
  "BTWIN_CDP_CHANNEL_UNAVAILABLE",
  "BTWIN_CDP_REQUEST_TIMEOUT",
  "BTWIN_CDP_SEND_FAILED",
  "BTWIN_CLIPBOARD_RESTORE_FAILED",
  "BTWIN_DEADLINE",
  "BTWIN_FILE_CHOOSER_OPENED",
  "BTWIN_FILE_CHOOSER_TIMEOUT",
  "BTWIN_INPUT_INTERRUPTED",
  "BTWIN_INVALID_ARGUMENT",
  "BTWIN_INVALID_RESULT_PAYLOAD",
  "BTWIN_NAVIGATION_TIMEOUT",
  "BTWIN_OPERATION_FAILED",
  "BTWIN_PAGE_BUDGET_REACHED",
  "BTWIN_PAGE_DIALOG_OPENED",
  "BTWIN_PAGE_EVALUATION_TIMED_OUT",
  "BTWIN_PAGE_EXECUTION_DEADLINE",
  "BTWIN_PAGE_UNRESPONSIVE",
  "BTWIN_PROFILE_NOT_FOUND",
  "BTWIN_RESULT_CONVERSION_FAILED",
  "BTWIN_SELECTOR_TIMEOUT",
  "BTWIN_SNAPSHOT_FAILED",
  "BTWIN_TASK_HOST_DISCONNECTED",
  "BTWIN_TASK_SPACE_INACTIVE",
  "BTWIN_TASK_SPACE_NAME_IN_USE",
  "BTWIN_TASK_SPACE_NOT_FOUND",
  "BTWIN_TASK_SPACE_NOT_SELECTED",
  "BTWIN_TASK_SPACE_UNAVAILABLE",
  "BTWIN_TASK_SPACE_USER_IN_CONTROL",
  "BTWIN_TIMEOUT",
  "BTWIN_URL_OPENED_IN_POPUP",
  "BTWIN_WEB_CONTENTS_UNAVAILABLE",
] as const;

/** The SDK's own CDP domain (intercepted by the daemon). */
export const CDP_DOMAIN = "btwinAutomation";
