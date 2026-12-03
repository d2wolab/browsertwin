import { dataRoot, joinFor } from "@wwt/protocol";
import type { PlatformInfo } from "@wwt/protocol";

/** `<data root>/run/recovery/spaces.json`. */
export function journalFile(platform: PlatformInfo): string {
  return joinFor(platform, dataRoot(platform), "run", "recovery", "spaces.json");
}
