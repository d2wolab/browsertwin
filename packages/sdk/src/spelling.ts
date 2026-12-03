// Derived from an MIT-licensed SDK (see packages/sdk/LICENSE); modified for BrowserTwin.
/**
 * Spelling of the names a user script can see: error codes and output markers.
 *
 * There is one spelling: every code is `BTWIN_<MEANING>` and every marker is
 * `[btwin:<name>]`. Nothing is read from disk or the environment.
 */

export const CANONICAL_CODE_PREFIX = "BTWIN_";
export const CANONICAL_MARKER_PREFIX = "btwin:";

/** `[btwin:<name>]`. */
export function marker(name: string): string {
  return `[${CANONICAL_MARKER_PREFIX}${name}]`;
}
