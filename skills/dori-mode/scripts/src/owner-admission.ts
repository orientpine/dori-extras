import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { holdAdmission } from "./checkpoint-lock.ts";
import { frozenFile } from "./frozen.ts";
import type { Clock } from "./run.ts";

const ADMIT_MS = 3_000;
const ADMIT_POLL_MS = 100;

// one per lead pane, named like its quiet mark; permanent (holdAdmission)
export const admissionFile = (stateDir: string, pane: string): string => join(stateDir, "handover", "admission", `${pane.replace(/[^\w.-]/g, "_")}.lock`);

// Why a dori command of this pane must not talk to the owner now: its quiet mark, or a frozen record. A pane a handover
// froze is no longer the lead until its record is gone (closed, or thawed by hand), so a command stopped mid-wait by the
// freeze and resumed by the close cannot send beside the new lead after the commit cleared the mark (review 8 of #533).
export const ownerQuiet = (stateDir: string, pane: string, now: number): string | undefined =>
  quietReason(stateDir, pane, now) ?? (pane && existsSync(frozenFile(stateDir, pane)) ? `HANDOVER_QUIET ${pane}: a handover froze this session and it is being closed; the new lead talks to the owner now` : undefined);

// A dori command that talks to the owner takes its pane's admission lock shared and keeps it until it exits (the kernel
// lets go then). It never stands still for a handover: while one holds the lock exclusive it waits ADMIT_MS at most, then
// goes on without the lock as before, and the line says so for the watch log. No pane (a service): nothing to hold.
export const admitOwnerCommand = async (stateDir: string, pane: string, clock: Clock): Promise<{ readonly release?: () => void; readonly line?: string }> => {
  if (!pane) return {};
  const end = clock.now() + ADMIT_MS;
  for (;;) {
    let release: (() => void) | undefined;
    try {
      release = holdAdmission(admissionFile(stateDir, pane), "shared");
    } catch (e) {
      return { line: `ADMISSION_WAIT_PASSED ${pane}: its admission lock could not be taken (${e instanceof Error ? e.message : String(e)}); this command goes on without it` };
    }
    if (release) return { release };
    if (clock.now() >= end) return { line: `ADMISSION_WAIT_PASSED ${pane}: a lead handover held its admission lock past ${ADMIT_MS / 1000} s; this command goes on without it` };
    await clock.sleep(ADMIT_POLL_MS);
  }
};
const quietFile = (stateDir: string, pane: string): string => join(stateDir, "handover", "quiet", `${pane.replace(/[^\w.-]/g, "_")}.json`);
const quietReason = (stateDir: string, pane: string, now: number): string | undefined => {
  if (!pane) return undefined;
  try {
    const q = JSON.parse(readFileSync(quietFile(stateDir, pane), "utf8")) as { until?: string; why?: string };
    return q.until && Date.parse(q.until) > now ? `HANDOVER_QUIET ${pane}: ${q.why ?? "a handover is moving this session"} (until ${q.until}); the new session talks to the owner now` : undefined;
  } catch {
    return undefined;
  }
};
