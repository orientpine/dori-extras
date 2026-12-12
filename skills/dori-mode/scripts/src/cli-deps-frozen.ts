import { currentTmuxSession } from "./aoe.ts";
import { jobSignal } from "./job-control.ts";
import { winSignal } from "./win-suspend.ts";
import type { FreezeDeps } from "./frozen.ts";
import { admitOwnerCommand, ownerQuiet } from "./owner-admission.ts";
import { watchLog } from "./watch-log.ts";
import { procTable } from "./session-id.ts";
import { realClock, run } from "./run.ts";
import type { Cli } from "./cli-context.ts";
import { die } from "./cli-context.ts";

export const makeSignal = () => {
  // a shell's foreground job is stopped with its shell and resumed before it, so the tty stays with it (job-control.ts)
  const sendSignal: FreezeDeps["signal"] = jobSignal((pid, sig) => {
    if (process.platform === "win32" && (sig === "SIGSTOP" || sig === "SIGCONT")) return winSignal(pid, sig);
    try {
      process.kill(pid, sig);
      return true;
    } catch {
      return false;
    }
  });
  return sendSignal;
};

export const makeFreezeDeps = (signal: FreezeDeps["signal"]): FreezeDeps => ({ run, procs: () => procTable(run), signal });

export const guardOwnerCommand = async ({ config }: Pick<Cli, "config">): Promise<void> => {
  const here = await currentTmuxSession(run);
  const { line } = await admitOwnerCommand(config.stateDir, here, realClock);
  if (line) {
    console.error(line);
    watchLog(config.watchLog, realClock, { source: "handover", line });
  }
  const why = ownerQuiet(config.stateDir, here, Date.now());
  if (why) die(why, 4);
};
