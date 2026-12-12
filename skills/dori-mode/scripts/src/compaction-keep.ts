// Re-anchor a lane after compaction (owner Q530). Its first message carries the brief path, goal, Done line and the
// owner's words (launch.ts briefAnchor). If the summary lost the brief path, freshness sends one [LEAD] line with
// the same anchor.
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";

import type { DoriConfig } from "./config.ts";
import type { FlowDeps } from "./done-flow.ts";
import { briefAnchor } from "./launch.ts";
import { readScreen, sendVerified } from "./panes.ts";
import type { Lane } from "./registry.ts";
import { Reports } from "./reports.ts";
import { compactionScan, sessionFile } from "./session-transcript.ts";
import { sessionDirFor } from "./session-id.ts";
import { editorText } from "./submit.ts";
import { watchLog } from "./watch-log.ts";

// The log of session id for a lane in cwd: omo names the session dir after the cwd or, for a symlinked cwd, its real path
// (as goal.ts laneGoal reads it), and a handover opens the next session under the real path. An adopted lane's recorded
// cwd can differ from its session's directory, so the exact id is then looked for in every session directory (as
// supervision.ts laneSessionUsage does).
export const laneSessionFile = (sessionsDir: string, cwd: string, id: string): string | undefined => {
  const at = resolve(cwd);
  let real = at;
  try {
    real = realpathSync(at);
  } catch {}
  const near = [...new Set([sessionDirFor(sessionsDir, at), sessionDirFor(sessionsDir, real)])];
  for (const dir of near) {
    const file = sessionFile(dir, id);
    if (file) return file;
  }
  let dirs: string[] = [];
  try {
    dirs = readdirSync(sessionsDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => join(sessionsDir, d.name));
  } catch {
    return undefined;
  }
  for (const dir of dirs) {
    if (near.includes(dir)) continue;
    const file = sessionFile(dir, id);
    if (file) return file;
  }
  return undefined;
};

const laneLog = (config: DoriConfig, lane: Lane): string | undefined =>
  lane.session ? laneSessionFile(config.sessionsDir, lane.cwd ?? config.defaultCwd, lane.session) : undefined;

export type KeepAct = { readonly kind: "reanchored" | "reanchor-failed"; readonly lane: string; readonly detail: string };

export const reanchorText = (lane: Lane, briefText: string, reports: string): string =>
  `[LEAD] Your context was just compacted and the summary lost your task. Before your next step re-read the brief at ${lane.brief}, your notepad and your reports so far at ${reports} (the run, checkpoint and step you were on). ${briefAnchor(lane, briefText)}`;

// One sweep for a lane: re-anchor after a compaction that lost the brief.
export const keepTick = async (deps: FlowDeps, lane: Lane): Promise<KeepAct[]> => {
  const file = laneLog(deps.config, lane);
  if (!file || !lane.pane) return [];
  const scan = compactionScan(file);
  const acts: KeepAct[] = [];
  // the first sweep that reads a lane only takes its count: compactions before it are not re-anchored now. The count moves
  // on only once the lane was told (or the summary kept the brief), so a pane that took no text is tried on the next sweep;
  // a draft in its input box waits, since typing would send the draft with the text
  if (lane.compactionsSeen === undefined || scan.count < lane.compactionsSeen) {
    await deps.registry.patch(lane.key, { compactionsSeen: scan.count });
  } else if (scan.count > lane.compactionsSeen) {
    if ((scan.summary ?? "").includes(lane.brief)) {
      await deps.registry.patch(lane.key, { compactionsSeen: scan.count });
    } else if (!editorText(await readScreen(deps.run, deps.config.backend, lane.pane, 40))) {
      const text = reanchorText(lane, existsSync(lane.brief) ? readFileSync(lane.brief, "utf8") : "", new Reports(deps.config.stateDir).path(lane.key));
      const ok = await sendVerified(deps.run, deps.clock, deps.config, lane.pane, text);
      if (ok) await deps.registry.patch(lane.key, { compactionsSeen: scan.count });
      const detail = `compaction ${scan.count} kept no brief path${ok ? "; the lane was told to re-read its brief" : `; the re-anchor did not reach pane ${lane.pane}, tried again next sweep`}`;
      watchLog(deps.config.watchLog, deps.clock, { source: "freshness", line: `${ok ? "COMPACTION_REANCHOR" : "COMPACTION_REANCHOR_FAIL"} ${lane.key} ${detail}` });
      acts.push({ kind: ok ? "reanchored" : "reanchor-failed", lane: lane.key, detail });
    }
  }
  return acts;
};
