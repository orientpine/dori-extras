import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { liveSessions, paneActivity, sessionFor } from "./aoe.ts";
import { sessionFile } from "./background.ts";
import type { FlowDeps } from "./done-flow.ts";
import { namedWait } from "./lane-stuck.ts";
import { goalFileOf, type GoalRead, readGoalFile } from "./goal.ts";
import { sendVerified, submitToPane } from "./panes.ts";
import { type Lane, statusOf } from "./registry.ts";
import { procTable } from "./session-id.ts";

// omo stops a goal after 8 automatic continuations in a row (60 without progress) until someone sends the session a
// message, and no setting changes the limit: a lane with work left sat there until the lead noticed (owner 2026-11-10; the
// local patch that raised it ended with the compiled omo 5.1.183, 2026-12-23). LANE_GOAL_CAP_RESUME: a working lane whose goal store says omo stopped it at that cap gets one line, which
// makes the goal active again and its count 0. A lane that waits is only named, LANE_GOAL_CAP_WAITING: the line could send it
// on without the owner's answer, and a job's result reaches it as a message of its own. The lead, an open question, and a goal that is complete, paused, interrupted or blocked for another reason get nothing.
export const GOAL_CAP_RESUME_TEXT = "[DORI] 계속 — 자동 진행 상한에서 멈춘 목표를 이어가. omo stopped your goal at its automatic-continuation cap; continue the work. If you only wait on something outside this pane, report that with --status waiting instead.";

// a lane that keeps stopping is not going anywhere on its own: past this many a day it is left to the lead
export const GOAL_CAP_RESUMES_PER_DAY = 20;

const CAP_REASONS = ["continuation cap reached", "no progress across repeated automatic continuations"];
const KST_MS = 9 * 60 * 60_000;

type Target = { readonly key: string; readonly pane: string; readonly cwd?: string | undefined; readonly waits?: () => boolean };
// stop: the stop last answered; waiting: the stop last named as a waiting lane's (it is still resumed once the lane works again)
type Mark = { readonly day: string; readonly count: number; readonly stop: string; readonly waiting?: string };

// the core's working and waiting lanes (<core home>/lanes/<key>.json), its panes named as this CLI names them (hc:<id>)
export const coreLanes = (home: string): Target[] => {
  let names: string[];
  try {
    names = readdirSync(join(home, "lanes")).filter((n) => n.endsWith(".json"));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }
  return names.flatMap((name) => {
    const lane = JSON.parse(readFileSync(join(home, "lanes", name), "utf8")) as { key?: string; status?: string; cwd?: string; migration?: boolean; sessionRef?: { runtime?: string; id?: string } };
    const { runtime, id } = lane.sessionRef ?? {};
    return lane.key && id && (lane.status === "working" || lane.status === "waiting") && !lane.migration ? [{ key: lane.key, pane: runtime === "hc" ? `hc:${id}` : id, cwd: lane.cwd, ...(lane.status === "waiting" ? { waits: () => true } : {}) }] : [];
  });
};

const readMarks = (path: string): Record<string, Mark> => {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as Record<string, Mark>;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw e; // an unreadable count must not start again at 0
  }
};

export const goalCapTick = async (deps: FlowDeps): Promise<string[]> => {
  const own = (await deps.registry.open()).filter((l) => l.pane && ["working", "not-done"].includes(statusOf(l)));
  const waits = (l: Lane): boolean => namedWait(deps.config.stateDir, l) || Boolean(l.thread && deps.openCards?.(l.thread).length);
  const lanes = new Map<string, Target>();
  for (const l of [...own.map((l) => ({ key: l.key, pane: l.pane ?? "", cwd: l.cwd, waits: () => waits(l) })), ...(deps.coreHome ? coreLanes(deps.coreHome) : [])]) if (l.pane !== deps.config.leadPane) lanes.set(l.pane, l);
  if (!lanes.size) return [];
  const [sessions, table] = await Promise.all([liveSessions(deps.run), procTable(deps.run)]);
  const path = join(deps.config.stateDir, "goal-cap-resume.json");
  const day = new Date(deps.clock.now() + KST_MS).toISOString().slice(0, 10);
  const keys = new Set([...lanes.values()].map((t) => t.key));
  // an earlier day's mark only keeps a waiting lane's stop from being named again
  let marks = Object.fromEntries(Object.entries(readMarks(path)).filter(([key, m]) => m.day === day || keys.has(key)));
  const save = (next: Record<string, Mark>): void => {
    writeFileSync(path, `${JSON.stringify(next)}\n`);
    marks = next;
  };
  const readGoal = async (t: Target): Promise<GoalRead> => {
    if (deps.readGoal) return deps.readGoal(t.pane);
    const session = sessionFor(sessions, t.pane);
    const cwd = t.cwd ?? session?.path;
    const file = session && cwd ? await sessionFile(deps.run, deps.config.sessionsDir, t.pane, cwd, table, deps.config.stateDir) : undefined;
    const goal = file ? goalFileOf(file.path) : undefined;
    return goal ? readGoalFile(goal) : "unknown";
  };
  const out: string[] = [];
  // a stop left standing is told to the lead once, as LANE_STUCK is; the caller marks the stop first
  const tellLead = async (t: Target, what: string): Promise<void> => {
    const lead = deps.config.leadPane;
    const sent = lead ? await submitToPane(deps.run, deps.clock, deps.config, lead, `[GOAL_CAP ${t.key}] ${t.pane} ${what}`) : { status: "NOT_SUBMITTED", reason: "no leadPane" };
    out.push(sent.status === "SUBMITTED" ? `LANE_GOAL_CAP_TOLD ${t.key} ${lead}` : `LANE_GOAL_CAP_NOT_TOLD ${t.key}: ${sent.reason}`);
  };
  for (const t of lanes.values()) {
    try {
      const goal = await readGoal(t);
      const blocked = typeof goal === "object" ? goal.blocked : undefined;
      if (!blocked || !CAP_REASONS.some((r) => blocked.reason.startsWith(r))) continue;
      const mark = marks[t.key];
      const today = mark?.day === day ? mark : undefined;
      if (today?.stop === blocked.stop) continue;
      const count = today?.count ?? 0;
      if (t.waits?.()) {
        if (mark?.waiting === blocked.stop) continue;
        save({ ...marks, [t.key]: { day, count, stop: today?.stop ?? "", waiting: blocked.stop } });
        out.push(`LANE_GOAL_CAP_WAITING ${t.key} ${t.pane} waits, so nothing was typed: ${blocked.reason}`);
        await tellLead(t, `waits and its goal stopped (${blocked.reason}); nothing was typed into it`);
        continue;
      }
      if (count >= GOAL_CAP_RESUMES_PER_DAY) {
        save({ ...marks, [t.key]: { day, count, stop: blocked.stop } });
        out.push(`LANE_GOAL_CAP_LIMIT ${t.key} ${t.pane} resumed ${count} times today, left stopped for the lead: ${blocked.reason}`);
        await tellLead(t, `was resumed ${count} times today and its goal stopped again (${blocked.reason}); it is left to you`);
        continue;
      }
      // a running turn (a monitor's wake) is let finish, and an open question is not answered by this line
      const activity = (await paneActivity(deps.run, [t.pane])).get(t.pane);
      if (activity !== "idle" && activity !== "running") continue;
      // counted before it is typed, so a state file that cannot be written stops the resumes instead of the count
      const before = marks;
      save({ ...marks, [t.key]: { day, count: count + 1, stop: blocked.stop } });
      const ok = await sendVerified(deps.run, deps.clock, deps.config, t.pane, GOAL_CAP_RESUME_TEXT);
      if (!ok) save(before);
      out.push(`LANE_GOAL_CAP_RESUME ${t.key} ${t.pane} ${count + 1}/${GOAL_CAP_RESUMES_PER_DAY} today (${blocked.reason}); ${ok ? "SUBMITTED" : "NOT_SUBMITTED: the line did not reach the pane, tried again next tick"}`);
    } catch (e) {
      out.push(`LANE_WATCH_WARN goal cap check ${t.key}: ${String(e).slice(0, 160)}`);
    }
  }
  return out;
};
