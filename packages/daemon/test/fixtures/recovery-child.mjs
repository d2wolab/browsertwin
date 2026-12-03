// Child process of the recovery real test: plays "the daemon". Commands arrive as JSON lines on stdin, answers
// leave as JSON lines on stdout. The parent kills this process by PID to simulate a forced daemon kill.
//   node recovery-child.mjs <profileDir> <journalFile> <logDir>
import { createInterface } from "node:readline";

import { startRig, PROFILE_ID } from "./recovery-rig.mjs";

const [dir, journalFile, logDir] = process.argv.slice(2);
const rig = await startRig({ dir, journalFile, logDir });
const say = (o) => process.stdout.write(JSON.stringify(o) + "\n");
say({ ready: true, pid: process.pid, pending: rig.journal.pending().length });

let sdk;
for await (const line of createInterface({ input: process.stdin })) {
  const cmd = JSON.parse(line);
  try {
    if (cmd.op === "seed") {
      sdk ??= rig.sdk("child");
      for (const s of cmd.spaces) {
        const ref = await sdk.createTaskSpace(s.name);
        sdk.useTaskSpace(ref.id);
        for (const url of s.tabs) await sdk.createTab(url);
        if (s.state) await sdk.setAgentTaskState(s.state);
        if (s.handOff) await sdk.handOffTaskSpace();
      }
      await rig.journal.flush();
      say({ op: "seed", chromePid: rig.chromePid(), state: rig.state() });
    } else if (cmd.op === "probe") {
      sdk ??= rig.sdk("child");
      const ref = await sdk.createTaskSpace(cmd.name ?? "probe");
      await rig.recovery.idle();
      await rig.host.settle();
      say({ op: "probe", chromePid: rig.chromePid(), state: rig.state(), pages: await rig.chromePages(), report: rig.recovery.reports.get(PROFILE_ID) ?? null, ref });
    } else if (cmd.op === "quit") {
      await rig.close();
      say({ op: "quit" });
      process.exit(0);
    }
  } catch (e) {
    say({ op: cmd.op, error: String(e?.message ?? e) });
  }
}
