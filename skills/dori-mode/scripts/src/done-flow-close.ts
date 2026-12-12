import { existsSync } from "node:fs";
import { closeAoeSession, isClosedLine } from "./aoe.ts";
import { laneProcesses, stopLeftovers } from "./lane-processes.ts";
import type { FlowDeps } from "./done-flow-state.ts";
import { verifyDone } from "./done-flow-common.ts";
import { discoverWorktrees } from "./done-flow-worktrees.ts";
import { hasThread, type Lane, sessionOf, statusOf, withStatus } from "./registry.ts";
import { iso, runtimesOf } from "./run.ts";
import { closeSession } from "./sessions.ts";
import { omoPane } from "./panes.ts";
import { CostRecordBusy, laneSessionUsage, Supervision } from "./supervision.ts";
import { Lessons, type LessonInput } from "./lessons.ts";
import { postCloseThread } from "./done-flow-close-thread.ts";
import { scratchLeft } from "./scratch.ts";
import { withLaneLifecycle } from "./lane-lifecycle.ts";
import { CLOSE_QUIET_MS, CLOSE_WAIT_MS, laneRest, waitLaneRest } from "./close-wait.ts";

// note goes into the lane's record. The close posts nothing in the lane's work thread; it marks it done and archives it
// (owner Q749, done-flow-close-thread.ts). posted (else the claim's): the lane's result post there, kept in the receipt.
// dori close --lesson TEXT, given any number of times: each lesson is one record (src/lessons.ts keeps one evidence per
// rule), so the n-th --evidence goes with the n-th --lesson; one --evidence serves them all, none means the Done line. Any
// other count cannot be paired and comes back as the reason, for the close to refuse before it does anything.
export const closeLessons = (rules: readonly string[], evidence: readonly string[], done: string): Pick<LessonInput, "rule" | "evidence">[] | string => {
  if (!rules.length) return [];
  if (evidence.length > 1 && evidence.length !== rules.length) return `${rules.length} --lesson and ${evidence.length} --evidence: give one --evidence per --lesson, one for all, or none (the Done line)`;
  return rules.map((rule, i) => ({ rule, evidence: evidence.length > 1 ? evidence[i]! : (evidence[0] ?? done) }));
};

// A lane still in its turn (writing its last answer, or a tool call of it running) is not cut off (close-wait.ts): the
// close waits up to waitMs for the turn to end before it changes anything, and a lane still busy then is refused,
// CLOSE_WAITING_LANE, nothing changed; force (dori close --force) cuts it. Right before it posts in the thread and closes
// the session it waits once more, for a turn begun meanwhile, up to CLOSE_WAIT_MS, and a turn still running there
// refuses it the same way, nothing posted (the challenge after review 3 of #542). That last one watches the pane and
// session the record holds then: a revive may have moved the lane. The lane is read once more right before the post: a
// turn begun during the Done check refuses the close too, not cut (review 4). Not covered here (docs/follow-ups.md): a
// turn begun in the seconds the post and the cost reading take is not seen. main cuts it too and this wait does not widen
// it; staging the post and the cost is its own design, since the check after them that review 4 added left a half-closed
// lane (thread marked done, cost recorded; review 5 of #542).
// lastWaitMs: the bound of that last wait (CLOSE_WAIT_MS).
export type CloseOptions = { readonly force?: boolean; readonly waitMs?: number; readonly quietMs?: number; readonly lastWaitMs?: number };

export const closeLane = async (deps: FlowDeps, given: Lane, note: string, posted?: string, lessons: readonly Pick<LessonInput, "rule" | "evidence">[] = [], opts: CloseOptions = {}): Promise<{ readonly closed: boolean; readonly lines: string[] }> => {
  const exists = deps.exists ?? existsSync;
  const before = await verifyDone(deps, given);
  if (!before.checks) return { closed: false, lines: before.lines };
  let { lane, checks, lines } = { lane: given, checks: before.checks, lines: before.lines };
  const waitMs = opts.waitMs ?? CLOSE_WAIT_MS;
  if (!opts.force) {
    const rest = await waitLaneRest(deps, lane, waitMs, opts.quietMs);
    if (!rest.atRest) return { closed: false, lines: [...lines, `CLOSE_WAITING_LANE ${lane.key}: ${rest.why} after ${Math.round(rest.waitedMs / 1000)} s; nothing was closed. Close it again once its turn ended, or dori close ${lane.key} --force to cut it off`] };
    if (rest.waited) {
      // a lane changed while the close waited (dori done-set, a signal gone) is read and checked again (review 3 of #542)
      lane = (await deps.registry.read(lane.key)) ?? lane;
      // the thread the close was given stays its baseline: a set-thread during this wait refuses it (review 13 of #542)
      if (lane.thread !== given.thread) return { closed: false, lines: [...lines, `CLOSE_THREAD_CHANGED ${lane.key}: its thread moved from ${given.thread} to ${lane.thread} while the close waited; nothing was posted or closed. Close it again`] };
      const after = await verifyDone(deps, lane);
      if (!after.checks) return { closed: false, lines: after.lines };
      ({ checks, lines } = after);
      lines.push(`CLOSE_WAITED ${lane.key} ${Math.round(rest.waitedMs / 1000)} s: ${rest.why}`);
    }
  }
  const already = hasThread(lane) ? (posted ?? lane.claim?.posted) : undefined;
  const cleanup: string[] = [];
  const warnings: string[] = [];
  // A thread another open lane or an open question card still uses stays as it is: the thread is not marked done,
  // renamed or archived. The last lane to close it marks it done. Read under the lock right before the mark: a lane that opened on the thread while the close waited holds it too (review 4 of #542).
  let holders: string[] = [];
  let standing = false;
  const readHolders = async (): Promise<void> => {
    if (!hasThread(lane)) return;
    const sharing = (await deps.registry.open()).filter((l) => l.key !== lane.key && l.thread === lane.thread).map((l) => l.key);
    const cards = deps.openCards?.(lane.thread) ?? [];
    standing = lane.thread.startsWith("discord:") && Boolean(deps.standingThread?.(lane.thread));
    holders = [
      ...(sharing.length ? [`open lane ${sharing.join(", ")} uses it too`] : []),
      ...(cards.length ? [`open card ${cards.join(", ")}`] : []),
      ...(standing ? ["standing thread"] : []),
    ];
  };
  // an aoe session or a herdr pane is closed by its own backend (the pane id says which; a herdr pane's tab goes only when
  // the pane is all it holds); a lane of another herdr agent keeps the tab/pane close it had
  // upstream sisyphuslabs/dori-superagent#225: capture runtime processes before either close path can orphan them.
  // Keep the existing Omo/hc close path (including its close read-back) and the non-runtime aoe path.
  const closeRuntime = async (l: Lane): Promise<void> => {
    const ref = sessionOf(l);
    if (ref) {
      const rts = runtimesOf(deps.run, deps.config);
      const procs = await laneProcesses(rts, deps.run, ref);
      const legacyPane = l.pane && omoPane(deps.config, l.pane) ? l.pane : undefined;
      const closed = legacyPane ? await closeAoeSession(deps.run, legacyPane) : await closeSession(rts, ref);
      cleanup.push(closed);
      if (legacyPane ? isClosedLine(closed) : !closed.endsWith("not closed")) {
        cleanup.push(await stopLeftovers(deps.run, procs));
      }
    } else if (l.pane && omoPane(deps.config, l.pane)) {
      cleanup.push(await closeAoeSession(deps.run, l.pane));
    }
  };
  const root = lane.cwd ?? deps.config.defaultCwd;
  const at = iso(deps.clock);
  let receipt = { checks, note, cleanup };
  // the runtime close and the record take the lane's lifecycle lock together: a revive runs before them (its new pane is
  // read here and closed too) or after them (it finds the lane closed); a revive may have given the lane a new pane since
  // this close read it, so the record is read again here and that pane closed and recorded (reviews 2 and 16 of #535).
  // The last wait watched the pane the record held before the lock: one a revive put there since is waited for in turn
  // (review 1 of #542), up to three waits, after which a lane still moved or busy refuses the close. A revive holds that
  // lock from its new pane written until its prompt is typed, so the lane is read once more under the lock: a turn begun
  // while this close waited for the lock is waited for too (review 2 of #542).
  const same = (a: Lane, b: Lane | null | undefined): boolean => !b || (a.pane === b.pane && a.session === b.session);
  const quietMs = opts.quietMs ?? CLOSE_QUIET_MS;
  const busyNow = async (l: Lane): Promise<string | undefined> => {
    if (opts.force) return undefined;
    const r = await laneRest(deps, l);
    return !r.atRest || (r.quietMs ?? Number.POSITIVE_INFINITY) < quietMs ? r.why : undefined;
  };
  const waiting = (why: string): string[] => [...lines, ...warnings, `CLOSE_WAITING_LANE ${lane.key}: ${why}; nothing was closed. Close it again once its turn ended, or dori close ${lane.key} --force to cut it off`];
  let late: Awaited<ReturnType<typeof waitLaneRest>> | undefined;
  // any last wait that waited, kept across a revive's retry: its Done is checked again even if the retry is quiet at once
  let waitedAny = false;
  // what ends the close under the lock: torn down, waited for again, or refused (a Done signal gone, another close)
  let outcome: { readonly closed: boolean; readonly lines: string[] } | undefined;
  for (let tries = 0, closed = false; !closed; tries++) {
    const target = (await deps.registry.read(lane.key)) ?? lane;
    late = opts.force ? undefined : await waitLaneRest(deps, target, opts.lastWaitMs ?? CLOSE_WAIT_MS, quietMs);
    waitedAny ||= Boolean(late?.waited);
    closed = await withLaneLifecycle(deps, lane.key, async () => {
    const fresh = await deps.registry.read(lane.key);
    if (!opts.force) {
      const moved = !same(target, fresh);
      const now = moved ? { atRest: false, why: "a revive moved it while the close waited" } : late?.atRest ? await laneRest(deps, fresh ?? lane) : late;
      if (now && (!now.atRest || (now.quietMs ?? Number.POSITIVE_INFINITY) < quietMs)) {
        if (tries < 2 && (moved || late?.atRest)) return false;
        outcome = { closed: false, lines: [...lines, `CLOSE_WAITING_LANE ${lane.key}: ${now.why}${late ? ` after ${Math.round(late.waitedMs / 1000)} s` : ""}; nothing was closed. Close it again once its turn ended, or dori close ${lane.key} --force to cut it off`] };
        return true;
      }
    }
    // the record as it is right before teardown: its Done checked again, its cost read after the last wait (review 3 of #542)
    const current = fresh ?? lane;
    if (!opts.force && (waitedAny || current.done !== lane.done)) {
      const again = await verifyDone(deps, current);
      if (!again.checks) {
        outcome = { closed: false, lines: [...lines, ...again.lines] };
        return true;
      }
      receipt = { ...receipt, checks: again.checks };
    }
    const before = await busyNow(current);
    if (before) {
      outcome = { closed: false, lines: waiting(before) };
      return true;
    }
    // the close was given lane.thread: the record is read again right before the thread is marked, and a dori set-thread
    // since (during a wait, across a revive's retry) refuses the close rather than mark the old thread and record the new
    // one (reviews 5 and 9 of #542). set-thread takes no lane lock: one in the moment between this read and the mark is
    // not caught (docs/follow-ups.md).
    const now = await deps.registry.read(lane.key);
    if (now && now.thread !== lane.thread) {
      outcome = { closed: false, lines: [...lines, `CLOSE_THREAD_CHANGED ${lane.key}: its thread moved from ${lane.thread} to ${now.thread} while the close ran; nothing was posted or closed. Close it again`] };
      return true;
    }
    await readHolders();
    await postCloseThread(deps, lane, already, holders, cleanup, warnings);
    // the lane's cost, recorded once (src/supervision.ts close), after every point that can still refuse the close: a
    // refused close leaves the lane working, and its later close takes the reading then. A reading or hook that fails is
    // printed and never keeps a verified lane open.
    try {
      const cost = await new Supervision({ stateDir: deps.config.stateDir, run: deps.run, clock: deps.clock, sessionUsage: laneSessionUsage(deps.run, deps.config.sessionsDir) }, deps.config.supervision).close(current);
      lines.push(`COST ${lane.key} tokens=${cost.tokens ?? "unknown"} costUsd=${cost.costUsd ?? "unknown"}`);
    } catch (e) {
      // Another close (the watcher and a manual close at once) is taking the lane's reading, maybe through its live pane:
      // this one tears nothing down, so that reading is not lost and the other close finishes the lane.
      if (e instanceof CostRecordBusy) {
        outcome = { closed: false, lines: [...lines, ...warnings, `CLOSE_IN_PROGRESS ${lane.key}: ${e.message}; the other close finishes the lane`] };
        return true;
      }
      lines.push(`COST ${lane.key} not recorded: ${(e instanceof Error ? e.message : String(e)).slice(0, 200)}`);
    }
    // the pane the lane runs in now is closed first, right after its last read; the old pane and the worktrees after it
    // (review 5 of #542)
    const moved = fresh?.pane && fresh.pane !== lane.pane ? fresh : undefined;
    if (moved) await closeRuntime(moved);
  await closeRuntime(lane);
  for (const wt of (await discoverWorktrees(lane, deps.run, [deps.config.defaultCwd])).filter(exists)) {
    const r = await deps.run(["git", "-C", root, "worktree", "remove", wt]);
    cleanup.push(r.code === 0 ? `worktree ${wt} removed` : `worktree ${wt} kept: ${r.err.slice(0, 120)}`);
  }
  const scratch = scratchLeft(lane.key);
  if (scratch) warnings.push(scratch);
    await deps.registry.write(withStatus(moved ? { ...current, pane: moved.pane, tab: moved.tab } : current, "closed", note, at, { closedAt: at, receipt }));
    return true;
    });
  }
  if (outcome) return outcome;
  if (late?.waited) lines.push(`CLOSE_WAITED ${lane.key} ${Math.round(late.waitedMs / 1000)} s: ${late.why}`);
  // dori close --lesson (dori-superagent #65): kept only after the close is recorded, and a failure to keep it is a warning
  // that never undoes or blocks the close. Each lesson is kept on its own: one that cannot be kept costs only itself.
  for (const lesson of lessons) {
    try {
      lines.push(`LESSON ${new Lessons(deps.config.stateDir).add({ ...lesson, lane: lane.key, cwd: root }, deps.clock.now()).id}`);
    } catch (e) {
      warnings.push(`LESSON_WARNING ${lane.key}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  // Only now, with this lane recorded closed, is it no longer working there. The thread turns waiting when what is left
  // waits on the owner: an open card or a paused lane. A lane still working keeps it working, and a done-claimed one is
  // still ours (the lead decides), so then the mark is left alone. Read again here, since a card answered during the
  // cleanup gives the thread back to work.
  const left = holders.length ? (await deps.registry.open()).filter((l) => l.key !== lane.key && l.thread === lane.thread) : [];
  const ownersTurn = holders.length && left.every((l) => statusOf(l) === "paused") && (left.length > 0 || standing || (deps.openCards?.(lane.thread) ?? []).length > 0);
  if (ownersTurn && deps.requestThreadStatus && lane.thread.startsWith("discord:")) {
    const status = await deps.requestThreadStatus(lane.thread, "waiting").then(
      (outcome) => `waiting requested: ${outcome}`,
      (e: unknown) => `waiting not requested: ${(e instanceof Error ? e.message : String(e)).slice(0, 160)}`,
    );
    cleanup.push(status);
    // a rate-limited rename is kept and applied later by the listener; say that the mark has not moved yet
    if (!/: (applied|unchanged)$/.test(status)) warnings.push(`THREAD_STATUS_WARN ${lane.key} ${lane.thread}: ${status}`);
    await deps.registry.patch(lane.key, { receipt });
  }
  return { closed: true, lines: [...lines, ...warnings, `CLOSED ${lane.key} ${JSON.stringify(receipt)}`] };
};
