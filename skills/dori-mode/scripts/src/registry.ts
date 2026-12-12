import { dirname, join } from "node:path";

import { withLaneLock } from "./lane-lifecycle.ts";
import { type WriteOptions, writeLane } from "./registry-write.ts";
import { listLanes, scanLanes } from "./registry-scan.ts";
import { parseRef, type SessionRef } from "./runtime/types.ts";
import type { BudgetLimits } from "./supervision.ts";

export const LANE_KEY = /^[a-z0-9][a-z0-9._-]{1,60}$/;

// A lane's work thread: <adapter>:<id>, or "none" for a lane without one. Discord ids are numeric snowflakes.
export const NO_THREAD = "none";

export const threadRefProblem = (ref: string): string | undefined => {
  const m = /^([a-z][a-z0-9_-]*):(.*)$/.exec(ref);
  // a bare Discord id names the retry that works, so a failed launch is fixed by one edit, not by running the turn again
  if (!m) return /^\d{5,25}$/.test(ref) ? `thread "${ref}" is not <adapter>:<id> (a Discord thread is --thread discord:${ref})` : `thread "${ref}" is not <adapter>:<id>`;
  const [, adapter, id = ""] = m;
  if (!id) return `thread "${ref}" has an empty id`;
  if (/\s/.test(id)) return `thread "${ref}" has whitespace in its id`;
  if (adapter === "discord" && !/^\d{5,25}$/.test(id)) return `thread "${ref}" is not a Discord thread id (digits only)`;
  return undefined;
};

// true when the lane has a thread that a threadDone hook can act on
export const hasThread = (lane: Lane): boolean => typeof lane.thread === "string" && lane.thread !== NO_THREAD && threadRefProblem(lane.thread) === undefined;

// "paused": the lead parked the lane (e.g. it waits on the owner); no sweep nudges, posts for, or flags it until resumed.
export type LaneStatus = "working" | "done-claimed" | "verified-done" | "not-done" | "paused" | "closed";
// posted: the lane's result already in its work thread (its own post shortly before the claim, or --posted), kept in the
// record; the close posts nothing there either way (owner Q749)
// idleAt: when dori watch first saw the lane's pane idle after the claim, cleared when a turn ran before IDLE_SETTLE_MS
export type Claim = { readonly at: string; readonly evidence: string; readonly emitted?: boolean; readonly posted?: string; readonly idleAt?: number | undefined };
// a message the lane's own session posted in its work thread (dori send, dori thread reply|wait|done run in its pane)
export type ThreadPost = { readonly id: string; readonly at: string; readonly text: string };
export type Objection = { readonly at: string; readonly reasons: readonly string[] };
export type HistoryEntry = { readonly at: string; readonly status: LaneStatus; readonly note: string };
// one fix attempt on a failing metric, recorded by the stuck ladder before owner Q740 removed it; the handover note still
// lists the ones an older lane has
export type FixAttempt = { readonly at: string; readonly metric: string; readonly hypothesis: string; readonly via: "report" | "lead"; readonly improved?: boolean };

// live: every new signal read back live when it was set
export type DoneChange = { readonly at: string; readonly from: string; readonly to: string; readonly reason: string; readonly live: boolean };

// autoAt/tries: the last automatic start in this pane and how many there were; askedAt: when the busy lane was last asked to
// reach a safe point; failures: moves in a row that failed (they back off); leftToLead: why automatic starts stopped in
// this pane (a training or eval chain, the owner's rule); tasksToldAt: when the lead was told that the old session's running
// background tasks hold the move (once per pane). gaveUp was written by older versions after autoMaxTries; it is ignored.

export type Lane = {
  readonly key: string;
  readonly title: string;
  readonly thread: string;
  // why the lane was launched without a work thread (dori launch --no-thread "<reason>")
  readonly noThread?: string;
  // why the lane opened a new thread though related open threads were shown (dori launch --thread new --why-new "<reason>")
  readonly whyNew?: string;
  // the lane's session on its runtime (upstream #154); pane and tab mirror its id and container, and a herdr pane written
  // without it (older records, a handover that moved the pane) gains it on read and write (upgradeLane)
  readonly sessionRef?: SessionRef | undefined;
  readonly pane?: string | undefined;
  readonly tab?: string | undefined;
  // a new revision each time a relocation moved the pane (registry-write.ts)
  readonly paneRev?: number;
  readonly session?: string | undefined;
  readonly sessionVia?: string;
  // the sessions this lane had before its current one, oldest first (a handover adds the outgoing one)
  readonly priorSessions?: readonly string[];
  readonly brief: string;
  readonly done: string;
  // every change of the Done line after launch (dori done-set): the line before and after, and why
  readonly doneChanges?: readonly DoneChange[];
  readonly cwd?: string;
  readonly model?: string;
  readonly modelPinned?: boolean;
  // topic tags (dori launch --tag); the key's first word (rl in rl-e7) is always a tag too
  readonly tags?: readonly string[] | undefined;
  readonly worktrees?: readonly string[];
  readonly status?: LaneStatus;
  readonly pausedFrom?: LaneStatus;
  // dori pause paused the omo goal of the lane's session (read back), so dori resume resumes it
  readonly pausedGoal?: boolean | undefined;
  readonly claim?: Claim | undefined;
  // dori launch left the lane's goal pending (STARTUP_PENDING_GOAL: its first turn was still on with no goal); dori watch
  // reads it on (pending-goal.ts): its goal clears the mark, three idle reads in a row (counted in idle) say LANE_NO_GOAL
  readonly pendingGoal?: { readonly idle: number; readonly at?: number } | undefined;
  // the newest posts its own session made in its work thread, oldest first (at most 5, text cut to 120 characters)
  readonly threadPosts?: readonly ThreadPost[];
  readonly objection?: Objection;
  readonly history?: readonly HistoryEntry[] | undefined;
  readonly openedAt: string;
  readonly closedAt?: string;
  readonly lastReplyAt?: number;
  readonly lastNudgeAt?: number;
  readonly lastReport?: string | undefined; readonly reportProtocol?: "jsonl-v1"; readonly lastJournalError?: string | undefined;
  readonly fixes?: readonly FixAttempt[];
  // the owner's goal in their own words (dori launch --goal), and the direction dori intent-check recorded before owner Q740
  // removed it
  readonly goal?: string | undefined;
  readonly direction?: { readonly at: string; readonly text: string; readonly next?: string | undefined } | undefined;
  // the lane's sessions start without config launchEnv (dori launch|adopt --use-gpu, dori set-gpu): launch and restart
  readonly useGpu?: boolean;
  // a pane standing in blocked or error (lane-stuck.ts): when dori watch first saw that stall, and whether the lead was told
  readonly blockedSince?: number | undefined;
  readonly blockedAlerted?: boolean | undefined;
  // the last omo auto-turn pause dori watch reported (since: its first engine-turn-limit entry) and when it lifted one
  readonly autoturn?: AutoturnMark;
  // lane caps of this lane over the config's (dori launch --wall-minutes/--token-limit/--cost-limit, dori caps), extra files
  // whose change counts as activity (launch --activity-path), and the last supervision failure freshness printed (once)
  readonly budget?: BudgetLimits;
  readonly activityPaths?: readonly string[];
  readonly supervisionError?: string | undefined;
  readonly receipt?: unknown;
  // the last LANE_DIED for this pane (lane-death.ts): reason for the lead, why for the log, told once the lead had it
  readonly died?: LaneDied | undefined;
  // Compactions in the current session freshness has checked for the brief path (compaction-keep.ts).
  readonly compactionsSeen?: number;
};

export type LaneDied = { readonly pane: string; readonly at: string; readonly reason: string; readonly why: string; readonly told: boolean; readonly reviveTried?: string };
export type AutoturnMark = { readonly since?: string; readonly resumes?: readonly string[]; readonly long?: AutoturnLongMark };
// the last LANE_AUTOTURN_LONG: the user message its run counts from and the multiple of autoturnLongTurns it reported
export type AutoturnLongMark = { readonly user: string; readonly at: number };

// The pane is what every fork path writes, so a sessionRef that no longer names it is rebuilt from it: a herdr pane id
// becomes a herdr ref (its tab the container), an aoe/tmux session name none (tmux is no session runtime).
export const upgradeLane = (lane: Lane): Lane => {
  const { sessionRef: kept, ...rest } = lane;
  if (kept && kept.id === lane.pane && kept.container === lane.tab) return lane;
  const ref = lane.pane ? parseRef(lane.pane) : undefined;
  return ref ? { ...rest, sessionRef: { ...ref, ...(lane.tab ? { container: lane.tab } : {}) } } : rest;
};

// the lane's session, whichever way the record was written or built
export const sessionOf = (lane: Lane): SessionRef | undefined => upgradeLane(lane).sessionRef;

export const statusOf = (lane: Lane): LaneStatus => (lane.closedAt ? "closed" : (lane.status ?? "working"));

export const withStatus = (lane: Lane, status: LaneStatus, note: string, at: string, patch: Partial<Lane> = {}): Lane => ({
  ...lane,
  ...patch,
  status,
  history: [...(lane.history ?? []), { at, status, note }],
});


export class Registry {
  readonly dir: string;
  constructor(stateDir: string) {
    this.dir = join(stateDir, "lanes");
  }

  path(key: string): string {
    return join(this.dir, `${key}.json`);
  }

  async read(key: string): Promise<Lane | null> {
    const f = Bun.file(this.path(key));
    return (await f.exists()) ? upgradeLane((await f.json()) as Lane) : null;
  }

  // temp file + rename so a concurrent reader never sees a half-written lane
  async write(lane: Lane, opts: WriteOptions = {}): Promise<void> {
    await writeLane(this.dir, this.path(lane.key), (key) => this.read(key), upgradeLane, lane, opts);
  }

  // Sweeps change only their own fields: merge them onto the lane as it is now (read under the lane's lock), so a claim,
  // an objection or a pane another process wrote since the sweep read the lane is kept.
  async patch(key: string, fields: Partial<Lane>, opts: WriteOptions = {}): Promise<void> {
    await withLaneLock(dirname(this.dir), key, (ms) => Bun.sleep(ms), Date.now, async () => {
      const fresh = await this.read(key);
      if (fresh) await this.write({ ...fresh, ...fields }, opts);
    });
  }

  async list(): Promise<Lane[]> { return listLanes(this.dir, upgradeLane); }

  async scan(): Promise<{ lanes: Lane[]; unreadable: string[] }> { return scanLanes(this.dir, upgradeLane); }

  async open(): Promise<Lane[]> {
    return (await this.list()).filter((l) => statusOf(l) !== "closed");
  }

  // the open lane in session ref (the caller's own, Runtimes.selfAny), on whichever runtime it lives
  async bySession(ref: SessionRef | undefined): Promise<Lane | null> {
    if (!ref) return null;
    return (await this.open()).find((l) => { const own = sessionOf(l); return own?.runtime === ref.runtime && own.id === ref.id; }) ?? null;
  }

  async byPane(pane: string): Promise<Lane | null> {
    return (await this.open()).find((l) => l.pane === pane) ?? null;
  }
}
