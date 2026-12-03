// Derived from an MIT-licensed SDK (see packages/sdk/LICENSE); modified for BrowserTwin.
import { setTimeout as delay } from "node:timers/promises";

import { marker } from "./spelling.js";

const PROBE_TIMEOUT_MS = 500;

type BrowserVersionRuntime = {
  getBrowserVersion?: () => unknown | Promise<unknown>;
};

/** Emit a best-effort update hint without making it part of task success. */
export async function emitUpdateNotice(
  runtime: BrowserVersionRuntime | null | undefined,
  emit: (line: string) => void,
): Promise<void> {
  if (typeof runtime?.getBrowserVersion !== "function") return;

  try {
    const result = await Promise.race([
      runtime.getBrowserVersion(),
      delay(PROBE_TIMEOUT_MS, null, { ref: false }),
    ]);
    if (!result || typeof result !== "object") return;
    const info = result as Record<string, unknown>;
    if (
      info.updateAvailable !== true ||
      typeof info.currentVersion !== "string" ||
      info.currentVersion.trim().length === 0
    ) {
      return;
    }
    emit(
      `${marker("notice")} A BrowserTwin update is available ` +
        `(current ${info.currentVersion.trim()}). Finish the current browser task, ` +
        "then ask the user before running `btwin upgrade`; re-read the " +
        "btwin Skill afterward.",
    );
  } catch {
    // An optional update hint must never fail the browser task.
  }
}
