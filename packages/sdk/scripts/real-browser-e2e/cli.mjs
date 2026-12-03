// Derived from an MIT-licensed SDK (see packages/sdk/LICENSE); modified for BrowserTwin.
export const DEFAULT_CLI = "btwin";

/** The CLI the real-browser E2E drives: BTWIN_REAL_E2E_CLI, else `btwin` on PATH. */
export function resolveCli({ configured = process.env.BTWIN_REAL_E2E_CLI } = {}) {
  if (typeof configured === "string" && configured.trim()) {
    return configured.trim();
  }
  return DEFAULT_CLI;
}
