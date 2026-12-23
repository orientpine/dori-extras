import { readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { liveSessions, paneActivity, sessionFor } from "./aoe.ts";
import { sessionFile } from "./background.ts";
import { currentTranscriptPath } from "./current-transcript.ts";
import type { FlowDeps } from "./done-flow.ts";
import { withLaneLifecycle } from "./lane-lifecycle.ts";
import { goalFileOf, type GoalRead, readGoalFile } from "./goal.ts";
import { submitToPane } from "./panes.ts";
import { type Lane, statusOf } from "./registry.ts";
import { Reports } from "./reports.ts";
import { procTable } from "./session-id.ts";

// omo stops a goal after 8 automatic continuations in a row (60 without progress) until someone sends the session a
// message, and no setting changes the limit: a lane with work left sat there until the lead noticed (owner 2026-11-10; the
// local patch that raised it ended with the compiled omo 5.1.183, 2026-12-23). LANE_GOAL_CAP_RESUME: a working lane whose goal store says omo stopped it at that cap gets one line, which
// makes the goal active again and its count 0. A lane that waits is only named, LANE_GOAL_CAP_WAITING: the line could send it
// on without the owner's answer, and a job's result reaches it as a message of its own. The lead, an open question, and a goal that is complete, paused, interrupted or blocked for another reason get nothing.
// A wait is reported with the command of the CLI that holds the lane: the core's has a waiting status, this one's a kind.
export const goalCapText = (core: boolean): string =>
  `[DORI] 계속 — 자동 진행 상한에서 멈춘 목표를 이어가. omo stopped your goal at its automatic-continuation cap; continue the work. If you only wait on something outside this pane, report that with ${core ? "--status waiting" : "--kind blocker (or question)"} instead.`;

// a lane that keeps stopping is not going anywhere on its own: past this many a day it is left to the lead
export const GOAL_CAP_RESUMES_PER_DAY = 20;

// a line that was not seen to arrive may still have, so the same stop is tried again only this much later
export const GOAL_CAP_RETRY_MS = 10 * 60_000;

const CAP_REASONS = ["continuation cap reached", "no progress across repeated automatic continuations"];
const KST_MS = 9 * 60 * 60_000;

// now: what the lane's record says at that moment (undefined: neither working nor waiting in this pane any more)
type Target = { readonly key: string; readonly core: boolean; readonly pane: string; readonly cwd?: string | undefined; readonly now: () => Promise<"working" | "waiting" | undefined> };
// stop: the stop last answered; waiting: the stop last named as a waiting lane's (it is still resumed once the lane works again);
// retryAt: when the stop may be answered once more, its line not seen to arrive
type Mark = { readonly day: string; readonly count: number; readonly stop: string; readonly waiting?: string; readonly retryAt?: number | undefined };

type CoreLane = { readonly key: string; readonly pane: string; readonly cwd?: string | undefined; readonly state: "working" | "waiting" };
// one lane record of the core (<core home>/lanes/<key>.json), its pane named as this CLI names it (hc:<id>); undefined
// when it is neither working nor waiting, or is being migrated
export const coreLane = (file: string): CoreLane | undefined => {
  const lane = JSON.parse(readFileSync(file, "utf8")) as { key?: string; status?: string; cwd?: string; migration?: boolean; sessionRef?: { runtime?: string; id?: string } };
  const { runtime, id } = lane.sessionRef ?? {};
  if (!lane.key || !id || lane.migration || (lane.status !== "working" && lane.status !== "waiting")) return undefined;
  return { key: lane.key, pane: runtime === "hc" ? `hc:${id}` : id, cwd: lane.cwd, state: lane.status };
};

// the lane's work thread, where the lane threads tool bound one (<core home>/lane-thread-map.json)
const coreThread = (home: string, key: string): string | undefined => {
  let text: string;
  try {
    text = readFileSync(join(home, "lane-thread-map.json"), "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
  const id = (JSON.parse(text) as Record<string, { threadId?: string } | undefined>)[key]?.threadId;
  return id ? `discord:${id}` : undefined;
};

const coreTargets = (deps: FlowDeps, home: string, warn: (line: string) => void): Target[] => {
  let names: string[];
  try {
    names = readdirSync(join(home, "lanes")).filter((n) => n.endsWith(".json"));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }
  return names.flatMap((name) => {
    const file = join(home, "lanes", name);
    try {
      const lane = coreLane(file);
      if (!lane) return [];
      const now = async () => { const fresh = coreLane(file); if (fresh?.pane !== lane.pane) return undefined; const thread = coreThread(home, lane.key); return thread && deps.openCards?.(thread).length ? "waiting" : fresh.state; };
      return [{ key: lane.key, core: true, pane: lane.pane, cwd: lane.cwd, now }];
    } catch (e) {
      warn(`LANE_WATCH_WARN goal cap check core lane ${name}: ${String(e).slice(0, 160)}`);
      return [];
    }
  });
};

// a lane whose last report says it waits (question, blocker), halted or is done stopped on purpose
const stoppedItself = (stateDir: string, lane: Lane): boolean =>
  lane.reportProtocol === "jsonl-v1" && ["blocked", "halted", "done"].includes(new Reports(stateDir).read(lane.key)?.state ?? "");

const ownTarget = (deps: FlowDeps, listed: Lane): Target => {
  const pane = listed.pane ?? "";
  return { key: listed.key, core: false, pane, cwd: listed.cwd, now: async () => {
    const lane = await deps.registry.read(listed.key);
    if (!lane || lane.pane !== pane || !["working", "not-done"].includes(statusOf(lane))) return undefined;
    return stoppedItself(deps.config.stateDir, lane) || (lane.thread && deps.openCards?.(lane.thread).length) ? "waiting" : "working";
  } };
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
  const out: string[] = [];
  const own = (await deps.registry.open()).filter((l) => l.pane);
  // a pane this registry holds is judged by its record alone: one paused or claimed done here stays so, whatever the core says
  const held = new Set(own.map((l) => l.pane));
  const core = deps.coreHome ? coreTargets(deps, deps.coreHome, (line) => out.push(line)).filter((t) => !held.has(t.pane)) : [];
  const lanes = [...own.map((l) => ownTarget(deps, l)), ...core].filter((t) => t.pane !== deps.config.leadPane && !deps.config.ignorePanes.includes(t.pane));
  if (!lanes.length) return out;
  const [sessions, table] = await Promise.all([liveSessions(deps.run), procTable(deps.run)]);
  const path = join(deps.config.stateDir, "goal-cap-resume.json");
  const day = new Date(deps.clock.now() + KST_MS).toISOString().slice(0, 10);
  const markOf = (t: Target): string => (t.core ? `core:${t.key}` : t.key);
  const keys = new Set(lanes.map(markOf));
  // an earlier day's mark only keeps a waiting lane's stop from being named again
  let marks = Object.fromEntries(Object.entries(readMarks(path)).filter(([key, m]) => m.day === day || keys.has(key)));
  const save = (next: Record<string, Mark>): void => {
    // renamed into place: a half-written count would stop every lane's resumes
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(next)}\n`);
    renameSync(tmp, path);
    marks = next;
  };
  const readGoal = async (t: Target): Promise<GoalRead> => {
    if (deps.readGoal) return deps.readGoal(t.pane);
    const session = sessionFor(sessions, t.pane);
    const cwd = t.cwd ?? session?.path;
    const file = session && cwd ? await sessionFile(deps.run, deps.config.sessionsDir, t.pane, cwd, table, deps.config.stateDir) : undefined;
    // after a /clear the agent's command line still names the old session (current-transcript.ts)
    const goal = file ? goalFileOf(currentTranscriptPath(file, session?.title ?? "")) : undefined;
    return goal ? readGoalFile(goal) : "unknown";
  };
  // a stop left standing is told to the lead once, as LANE_STUCK is; the caller marks the stop first
  const tellLead = async (t: Target, what: string): Promise<void> => {
    const lead = deps.config.leadPane;
    const sent = lead ? await submitToPane(deps.run, deps.clock, deps.config, lead, `[GOAL_CAP ${t.key}] ${t.pane} ${what}`) : { status: "NOT_SUBMITTED", reason: "no leadPane" };
    out.push(sent.status === "SUBMITTED" ? `LANE_GOAL_CAP_TOLD ${t.key} ${lead}` : `LANE_GOAL_CAP_NOT_TOLD ${t.key}: ${sent.reason}`);
  };
  // on the lane's record as it is now, so a pause or a wait since the listing wins
  const settle = async (t: Target, blocked: { readonly reason: string; readonly stop: string }): Promise<void> => {
    const state = await t.now();
    const key = markOf(t);
    const mark = marks[key];
    const today = mark?.day === day ? mark : undefined;
    if (!state || (today?.stop === blocked.stop && !(today.retryAt !== undefined && deps.clock.now() >= today.retryAt))) return;
    // each step below changes only its own part of the mark: a wait keeps the retry time, a resume keeps the named wait
    const base: Mark = today ?? { day, count: 0, stop: "", ...(mark?.waiting ? { waiting: mark.waiting } : {}) };
    const { count } = base;
    if (state === "waiting") {
      if (mark?.waiting === blocked.stop) return;
      save({ ...marks, [key]: { ...base, waiting: blocked.stop } });
      out.push(`LANE_GOAL_CAP_WAITING ${t.key} ${t.pane} waits, so nothing was typed: ${blocked.reason}`);
      return tellLead(t, `waits and its goal stopped (${blocked.reason}); nothing was typed into it`);
    }
    if (count >= GOAL_CAP_RESUMES_PER_DAY) {
      save({ ...marks, [key]: { ...base, stop: blocked.stop, retryAt: undefined } });
      out.push(`LANE_GOAL_CAP_LIMIT ${t.key} ${t.pane} resumed ${count} times today, left stopped for the lead: ${blocked.reason}`);
      return tellLead(t, `was resumed ${count} times today and its goal stopped again (${blocked.reason}); it is left to you`);
    }
    // a running turn (a monitor's wake) is let finish, and an open question is not answered by this line; a lane idle with
    // a monitor on duty is resumed, since that is where omo counts to the cap: its delayed wakes, one unchanged turn each
    const activity = (await paneActivity(deps.run, [t.pane])).get(t.pane);
    if (activity !== "idle" && activity !== "running") return;
    // counted before it is typed, so a state file that cannot be written stops the resumes instead of the count; a line not
    // seen to arrive stays counted, since it may have (submit.ts)
    const marked = { ...base, count: count + 1, stop: blocked.stop, retryAt: undefined };
    save({ ...marks, [key]: marked });
    const sent = await submitToPane(deps.run, deps.clock, deps.config, t.pane, goalCapText(t.core));
    if (sent.status !== "SUBMITTED") save({ ...marks, [key]: { ...marked, retryAt: deps.clock.now() + GOAL_CAP_RETRY_MS } });
    out.push(`LANE_GOAL_CAP_RESUME ${t.key} ${t.pane} ${count + 1}/${GOAL_CAP_RESUMES_PER_DAY} today (${blocked.reason}); ${sent.status === "SUBMITTED" ? "SUBMITTED" : `NOT_SUBMITTED, tried again in ${GOAL_CAP_RETRY_MS / 60_000} min if it still stands: ${sent.reason}`}`);
  };
  for (const t of lanes) {
    try {
      const goal = await readGoal(t);
      const blocked = typeof goal === "object" ? goal.blocked : undefined;
      if (!blocked || !CAP_REASONS.some((r) => blocked.reason.startsWith(r))) continue;
      await (t.core ? settle(t, blocked) : withLaneLifecycle(deps, t.key, () => settle(t, blocked)));
    } catch (e) {
      out.push(`LANE_WATCH_WARN goal cap check ${t.key}: ${String(e).slice(0, 160)}`);
    }
  }
  return out;
};
