import type { FlowDeps } from "./done-flow.ts";
import { omoPane, paneTranscript, readScreen, sendVerified } from "./panes.ts";
import { type KeepAct, keepTick } from "./compaction-keep.ts";
import { type Lane, statusOf } from "./registry.ts";
import { laneBackground } from "./lane-wait.ts";
import { onDuty } from "./duty-line.ts";
import { readFileSync } from "node:fs";
import { watchLog } from "./watch-log.ts";
import { heavyBypassTick } from "./freshness-heavy.ts";
import { superviseLane } from "./freshness-progress.ts";
import { lastReportLine, transcriptReport } from "./freshness-reports.ts";
import { type Progress, ReportError, reportLine, Reports } from "./reports.ts";

export type SweepAct = { readonly kind: "nudged" | "nudge-failed" | "no-report" | "journal-error" | "stuck" | "research_started" | "research_not_started" | "lane_cap" | "stalled" | "usage_unknown" | "supervision_error" | KeepAct["kind"]; readonly lane: string; readonly detail: string };

export * from "./freshness-reports.ts";

// Re-anchor working and not-done lanes alike; a failure is one watch-log line, never the end of the sweep.
const keepLane = async (deps: FlowDeps, key: string, fallback: Lane): Promise<SweepAct[]> => {
  try {
    return await keepTick(deps, (await deps.registry.read(key)) ?? fallback);
  } catch (e) {
    watchLog(deps.config.watchLog, deps.clock, { source: "freshness", line: `COMPACTION_KEEP_WARN ${key}: ${String(e).slice(0, 200)}` });
    return [];
  }
};

const lastHeard = (lane: Lane): number => lane.lastReplyAt ?? Date.parse(lane.openedAt);

// Lanes send [REPORT] lines to the lead pane, so that is where they are read first; the lane's own screen is the fallback.
// A report not seen before counts as hearing from the lane.
export const freshnessTick = async (deps: FlowDeps, home: string, leadTranscript = async (): Promise<string | undefined> => {
  const pane = deps.config.leadPane;
  if (!pane || !omoPane(deps.config, pane)) return undefined;
  const path = await paneTranscript(deps.run, deps.config.sessionsDir, pane);
  return path ? readFileSync(path, "utf8") : undefined;
}): Promise<SweepAct[]> => {
  const acts: SweepAct[] = [];
  await heavyBypassTick(deps);
  const now = deps.clock.now();
  let leadScreen: string | undefined;
  let leadLines: readonly string[] | undefined;
  // a lane's newest report: in the lead's transcript first, then the lead's screen, then the lane's own screen
  const lastReport = async (lane: Lane): Promise<string | null> => {
    leadScreen ??= deps.config.leadPane ? await readScreen(deps.run, deps.config.backend, deps.config.leadPane, 3000) : "";
    leadLines ??= await leadTranscript().then((t) => t?.split("\n") ?? [], (e: unknown) => {
      watchLog(deps.config.watchLog, deps.clock, { source: "freshness", line: `FRESHNESS_WARN lead transcript not read: ${String(e).slice(0, 200)}` });
      return [];
    });
    return transcriptReport(leadLines, lane.key) ?? lastReportLine(leadScreen, lane.key) ?? lastReportLine(await readScreen(deps.run, deps.config.backend, lane.pane ?? "", 200), lane.key);
  };
  const reports = new Reports(deps.config.stateDir);
  // What a quiet lane at its prompt waits on (GongDori's e7-e2e-plan-exec on a child task, STALLED every two minutes on
  // 2026-11-18): senpi's records, the transcript and the process table first (lane-wait.ts laneBackground, the blocked
  // check's reading), with the same age window (work started blockedWaitMin before its last report, a server left running, does
  // not count); omo's duty line under the input line when those cannot be read or show nothing.
  const waitingOn = async (lane: Lane, screen: string, progress: Progress): Promise<string | undefined> => {
    const since = Date.parse(progress.lastReport?.at ?? progress.lastEvent.at) - deps.config.blockedWaitMin * 60_000;
    const jobs = await laneBackground(deps.run, deps.config.sessionsDir, lane.pane ?? "", lane.cwd ?? "", now, since, home).catch((e: unknown) => {
      watchLog(deps.config.watchLog, deps.clock, { source: "freshness", line: `FRESHNESS_WARN background check ${lane.key}: ${String(e).slice(0, 160)}` });
      return undefined;
    });
    if (jobs?.length) return jobs.map((j) => `${j.kind}:${j.id}`).join(",");
    const mark = onDuty(screen);
    return mark ? `screen:${mark}` : undefined;
  };
  const readProgress = async (lane: Lane): Promise<{ readonly previous: Progress | null; readonly progress: Progress | null; readonly report: string | null; readonly error: ReportError | null }> => {
    if (lane.reportProtocol !== "jsonl-v1") return { previous: null, progress: null, report: await lastReport(lane), error: null };
    try {
      const previous = reports.read(lane.key);
      const staleMs = deps.config.nudgeAfterMin * 60_000;
      const screen = previous ? await readScreen(deps.run, deps.config.backend, lane.pane ?? "") : "";
      const waiting = previous && reports.stale(previous, now, staleMs) ? await waitingOn(lane, screen, previous) : undefined;
      const progress = previous ? reports.observe(lane.key, screen, now, staleMs, true, waiting) : null;
      return { previous, progress, report: progress?.lastReport ? reportLine(progress.lastReport) : null, error: null };
    } catch (error) {
      if (!(error instanceof ReportError)) throw error;
      return { previous: null, progress: null, report: null, error };
    }
  };
  for (const lane of await deps.registry.open()) {
    if (!lane.pane) continue;
    if (statusOf(lane) !== "working" && statusOf(lane) !== "not-done") continue;
    const state = await readProgress(lane);
    if (state.error) {
      if (lane.lastJournalError !== state.error.message) {
        acts.push({ kind: "journal-error", lane: lane.key, detail: state.error.message });
        await deps.registry.patch(lane.key, { lastJournalError: state.error.message });
      }
      continue;
    }
    const { previous, report } = state;
    let progress = state.progress;
    if (progress?.state === "stalled" && previous?.state !== "stalled") acts.push({ kind: "stalled", lane: lane.key, detail: progress.lastEvent.text });
    if (statusOf(lane) === "not-done") {
      // its newest report still counts as progress for the hung check (its nudges and posts stay off)
      const reported = report;
      const seen = reported && reported !== lane.lastReport
        ? { ...lane, lastReport: reported, ...(lane.reportProtocol === "jsonl-v1" ? {} : { lastReplyAt: now }) }
        : lane;
      if (seen !== lane) await deps.registry.patch(lane.key, { lastReport: seen.lastReport, ...(lane.reportProtocol === "jsonl-v1" ? {} : { lastReplyAt: now }) });
      acts.push(...(await superviseLane(deps, seen)));
      acts.push(...(await keepLane(deps, lane.key, seen)));
      continue;
    }
    if (statusOf(lane) !== "working") continue;
    let current = lane;
    if (report && report !== lane.lastReport) {
      current = lane.reportProtocol === "jsonl-v1" ? { ...current, lastReport: report } : { ...current, lastReport: report, lastReplyAt: now };
      await deps.registry.patch(lane.key, lane.reportProtocol === "jsonl-v1" ? { lastReport: report } : { lastReport: report, lastReplyAt: now });
    }
    acts.push(...(await superviseLane(deps, current)));
    if (lane.reportProtocol === "jsonl-v1") try {
      progress = reports.read(lane.key);
    } catch (error) {
      if (!(error instanceof ReportError)) throw error;
      if (lane.lastJournalError !== error.message) {
        acts.push({ kind: "journal-error", lane: lane.key, detail: error.message });
        await deps.registry.patch(lane.key, { lastJournalError: error.message });
      }
      continue;
    }
    acts.push(...(await keepLane(deps, lane.key, current)));
    const heard = lane.reportProtocol === "jsonl-v1" ? Math.max(lastHeard(lane), progress?.lastReport ? Date.parse(progress.lastReport.at) : 0) : lastHeard(current);
    const silentMin = Math.round((now - heard) / 60_000);
    const threadQuietMin = lane.reportProtocol === "jsonl-v1" ? Math.round((now - lastHeard(lane)) / 60_000) : silentMin;
    const running = !progress || progress.state === "running";
    if (running && silentMin >= deps.config.nudgeAfterMin && (current.lastNudgeAt ?? 0) < heard) {
      const delivered = await sendVerified(deps.run, deps.clock, deps.config, lane.pane, `[LEAD] your work thread has had no update for ${silentMin} min. Post a 1-2 sentence progress line (done since last, next) and keep its status true.`);
      current = { ...current, lastNudgeAt: now };
      await deps.registry.patch(lane.key, { lastNudgeAt: now });
      acts.push({ kind: delivered ? "nudged" : "nudge-failed", lane: lane.key, detail: delivered ? `${silentMin} min silent` : `${silentMin} min silent; the nudge did not reach pane ${lane.pane}` });
    }
    // nothing goes to the owner's thread or the lead on its own (owner, 2026-11-04: "시간도 안맞고 말이야 도움도 안돼"; owner Q740
    // removed the note to the lead): only a lane never heard from is NO-REPORT
    if (progress?.state !== "stalled" && threadQuietMin >= deps.config.postAfterMin && lane.thread !== "none") {
      // a report seen before still stands once it left the screens
      const known = lane.reportProtocol === "jsonl-v1" ? (progress?.lastReport ? reportLine(progress.lastReport) : null) : report ?? current.lastReport;
      if (!known) acts.push({ kind: "no-report", lane: lane.key, detail: lane.reportProtocol === "jsonl-v1" ? "report journal has no report" : "pane has no [REPORT] line" });
    }
  }
  return acts;
};
