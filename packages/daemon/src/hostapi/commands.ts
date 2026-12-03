/**
 * CLI management command backed by the host API: `btwin window show <space-id>`
 * (I1 `command{name:'window.show'}`, the CLI's CLI). Composition passes the result
 * of {@link hostApiCommands} into `startRunnerDaemon({ runner: { commands } })`.
 * `profile …` and `setup` texts belong to the profiles module.
 *
 * @module
 */

import type { CommandHandler } from "../runner/service.js";
import { HostApiError } from "./errors.js";
import type { HostApiService } from "./service.js";

/** Command handlers keyed by I1 command name. */
export function hostApiCommands(service: HostApiService): Record<string, CommandHandler> {
  return {
    "window.show": async (args, io) => {
      const spaceId = args.spaceId;
      if (typeof spaceId !== "number" || !Number.isInteger(spaceId)) {
        io.stderr("window show needs a numeric <space-id>\n");
        return 2;
      }
      try {
        const r = await service.windows.show(spaceId, undefined, "app");
        io.stdout(`Space ${r.spaceId}: window shown (tab ${r.targetId}${r.restored ? ", restored from minimized" : ""})\n`);
        return 0;
      } catch (error) {
        const msg = error instanceof HostApiError ? error.message : `cannot show the window: ${(error as Error).message}`;
        io.stderr(`${msg}\n`);
        return 1;
      }
    },
  };
}
