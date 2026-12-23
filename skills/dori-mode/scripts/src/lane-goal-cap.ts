import { readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { liveSessions, sessionFor } from "./aoe.ts";
import { sessionFile } from "./background.ts";
import { currentTranscriptPath } from "./current-transcript.ts";
import type { FlowDeps } from "./done-flow.ts";
import { goalFileOf, readGoalFile } from "./goal.ts";
import { paneSafe, submitToPane } from "./panes.ts";
import { type Lane, statusOf } from "./registry.ts";
import { Reports } from "./reports.ts";
import { procTable } from "./session-id.ts";

// omo stops a goal after 8 automatic continuations in a row (60 without progress) until its session gets a message. The
// pane then reads idle, not blocked, so the core's duty loop tells the lead only after 40 minutes (after two nudges typed
// into the lane), and never for a waiting lane (measured on omo 5.1.183, 2026-12-23). LANE_GOAL_CAP: the lead is told once
// per stop, with what the lane last reported and said. Nothing is typed into the lane: whether it goes on, changes course
// or ends is the lead's decision (owner 2026-12-23).
const CAP_REASONS = ["continuation cap reached", "no progress across repeated automatic continuations"];
const SHOWN_CHARS = 160;

type Target = { readonly key: string; readonly mark: string; readonly pane: string; readonly cwd?: string | undefined; readonly status: string; readonly report: () => string | undefined; readonly stands?: () => Promise<boolean> };

type CoreLane = { readonly key?: string; readonly status?: string; readonly cwd?: string; readonly migration?: boolean; readonly sessionRef?: { readonly runtime?: string; readonly id?: string }; readonly log?: readonly { readonly kind?: string; readonly text?: string }[] };

// the core's open lanes (<core home>/lanes/<key>.json), a pane named as this CLI names it (hc:<id>)
export const coreTargets = (home: string, warn: (line: string) => void): Target[] => {
  let names: string[];
  try {
    names = readdirSync(join(home, "lanes")).filter((n) => n.endsWith(".json"));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") warn(`LANE_WATCH_WARN goal cap check core lanes: ${String(e).slice(0, 160)}`);
    return [];
  }
  return names.flatMap((name) => {
    try {
      const lane = JSON.parse(readFileSync(join(home, "lanes", name), "utf8")) as CoreLane;
      const { runtime, id } = lane.sessionRef ?? {};
      if (!lane.key || !id || lane.migration || (lane.status !== "working" && lane.status !== "waiting")) return [];
      return [{ key: lane.key, mark: `core:${lane.key}`, pane: runtime === "hc" ? `hc:${id}` : id, cwd: lane.cwd, status: lane.status, report: () => lane.log?.findLast((e) => e.kind === "report")?.text }];
    } catch (e) {
      warn(`LANE_WATCH_WARN goal cap check core lane ${name}: ${String(e).slice(0, 160)}`);
      return [];
    }
  });
};

// the lead the core works for (<core home>/roles.json): another Dori on the account may watch the same home, and its lead
// is not told about lanes that are not its own
const coreLead = (home: string): string | undefined => {
  try {
    return (JSON.parse(readFileSync(join(home, "roles.json"), "utf8")) as { lead?: string }).lead?.replace(/^herdr:/, "");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
};

// submitToPane's reasons that say for certain the text did not reach the pane (panes.ts, hc-pane.ts)
const UNTYPED = /nothing was typed|it was not typed|no ❯ prompt/;

const ownTarget = (deps: FlowDeps, lane: Lane): Target => ({
  key: lane.key, mark: lane.key, pane: lane.pane ?? "", cwd: lane.cwd, status: statusOf(lane),
  report: () => (lane.reportProtocol === "jsonl-v1" ? new Reports(deps.config.stateDir).read(lane.key)?.lastReport?.text : undefined),
  // telling the lead of another lane takes seconds: a pause, a close or a move since the listing wins
  stands: async () => {
    const now = await deps.registry.read(lane.key);
    return !!now && now.pane === lane.pane && ["working", "not-done"].includes(statusOf(now));
  },
});

const shown = (text: string | undefined): string => {
  const line = paneSafe(Bun.stripANSI(text ?? "").replace(/\s+/g, " ").replace(/\p{Cc}/gu, "").trim());
  return !line ? "없음" : line.length > SHOWN_CHARS ? `${line.slice(0, SHOWN_CHARS)}…` : line;
};

// the quotes are only context: one that cannot be read is said in its place, and the lead is told all the same
const quote = (read: () => string | undefined): string => {
  try {
    return shown(read());
  } catch {
    return "읽지 못함";
  }
};

// the last words the agent wrote in its conversation
const lastSaid = (transcript: string): string | undefined => {
  for (const line of transcript.split("\n").reverse()) {
    if (!line.includes('"role":"assistant"')) continue;
    try {
      const { message } = JSON.parse(line) as { message?: { role?: string; content?: string | { type?: string; text?: string }[] } };
      if (message?.role !== "assistant") continue;
      const text = typeof message.content === "string" ? message.content : (message.content ?? []).flatMap((c) => (c.type === "text" && c.text ? [c.text] : [])).join(" ");
      if (text.trim()) return text;
    } catch {}
  }
  return undefined;
};

const readMarks = (path: string): Record<string, string> => {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as Record<string, string>;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw e;
  }
};

export const goalCapTick = async (deps: FlowDeps): Promise<string[]> => {
  const { leadPane: lead, ignorePanes, sessionsDir, stateDir } = deps.config;
  const out: string[] = [];
  const own = (await deps.registry.open()).filter((l) => l.pane);
  // a pane this registry holds is its lane alone, whatever the core's record says
  const held = new Set(own.map((l) => l.pane));
  const core = deps.coreHome && lead && coreLead(deps.coreHome) === lead ? coreTargets(deps.coreHome, (line) => out.push(line)).filter((t) => !held.has(t.pane)) : [];
  const targets = [...own.filter((l) => ["working", "not-done"].includes(statusOf(l))).map((l) => ownTarget(deps, l)), ...core].filter((t) => t.pane !== lead && !ignorePanes.includes(t.pane));
  if (!targets.length) return out;
  const [sessions, table] = await Promise.all([liveSessions(deps.run), procTable(deps.run)]);
  // the stop each lane was last told for; kept for good (one short line per lane that ever hit the cap), since a lane that
  // is ready or unreadable for a while may come back with the same stop
  const path = join(stateDir, "goal-cap.json");
  let marks = readMarks(path);
  const save = (next: Record<string, string>): void => {
    writeFileSync(`${path}.tmp`, `${JSON.stringify(next)}\n`);
    renameSync(`${path}.tmp`, path);
    marks = next;
  };
  for (const t of targets) {
    try {
      const session = sessionFor(sessions, t.pane);
      const cwd = t.cwd ?? session?.path;
      const file = session && cwd ? await sessionFile(deps.run, sessionsDir, t.pane, cwd, table, stateDir) : undefined;
      if (!file) continue;
      // after a /clear the agent's command line still names the old session (current-transcript.ts)
      const transcript = currentTranscriptPath(file, session?.title ?? "");
      const goalFile = goalFileOf(transcript);
      const goal = goalFile ? readGoalFile(goalFile) : "unknown";
      const blocked = typeof goal === "object" ? goal.blocked : undefined;
      if (!blocked || marks[t.mark] === blocked.stop || !CAP_REASONS.some((r) => blocked.reason.startsWith(r))) continue;
      if (t.stands && !(await t.stands())) continue;
      const text = `[GOAL_CAP ${t.key}] ${t.pane} (${t.status}) 자동 진행 상한(8/60) 걸림 — 마지막 보고: ${quote(t.report)} / 지금 하던 일: ${quote(() => lastSaid(readFileSync(transcript, "utf8")))}`;
      // marked before it is typed, so a state file that cannot be written does not tell the lead on every pass
      const before = marks;
      save({ ...marks, [t.mark]: blocked.stop });
      out.push(`LANE_GOAL_CAP ${t.key} ${t.pane} ${t.status}: ${blocked.reason}`);
      const sent = lead ? await submitToPane(deps.run, deps.clock, deps.config, lead, text) : { status: "NOT_SUBMITTED", reason: "no leadPane" };
      // a lead that is down or restarting is told on a later pass; a line that may have arrived is not typed twice
      if (sent.status !== "SUBMITTED" && UNTYPED.test(sent.reason)) save(before);
      out.push(sent.status === "SUBMITTED" ? `LANE_GOAL_CAP_TOLD ${t.key} ${lead}` : `LANE_GOAL_CAP_NOT_TOLD ${t.key}: ${sent.reason}`);
    } catch (e) {
      out.push(`LANE_WATCH_WARN goal cap check ${t.key}: ${String(e).slice(0, 160)}`);
    }
  }
  return out;
};
