import { paneActivity } from "./aoe.ts";
import { autoturnTick } from "./autoturn.ts";
import { goalCapTick } from "./lane-goal-cap.ts";
import { laneDeathTick, laneSuspendTick } from "./lane-death.ts";
import { stuckTick } from "./lane-stuck.ts";
import { leadDownTick } from "./lead-down.ts";
import { limitResumeTick } from "./lead-limit.ts";
import { missedAnswersTick } from "./missed-answers.ts";
import { type Lane, statusOf, withStatus } from "./registry.ts";
import { iso } from "./run.ts";
import { omoPane, omoSession, sendVerified } from "./panes.ts";
import { pendingGoalTick } from "./pending-goal.ts";
import { checkDone } from "./done-signals.ts";
import { type FlowDeps, objectDone, reopenClaim } from "./done-flow-state.ts";
import { reopenedText, signalIo, windowMs } from "./done-flow-common.ts";
import { unpushedWork } from "./done-flow-worktrees.ts";
import { closeLane } from "./done-flow-close.ts";
import { withLaneLifecycle } from "./lane-lifecycle.ts";
import { CLOSE_QUIET_MS, laneRest } from "./close-wait.ts";

export * from "./done-flow-state.ts";
export * from "./done-flow-worktrees.ts";
export { closeLessons, closeLane } from "./done-flow-close.ts";

const settle = async (deps: FlowDeps, lane: Lane, evidence: string): Promise<string[]> => {
  // a lane still in its turn, or whose turn just ended (a follow-up may still come), is not closed under it (close-wait.ts);
  // a later pass settles it
  const rest = await laneRest(deps, lane);
  if (!rest.atRest || (rest.quietMs ?? Number.POSITIVE_INFINITY) < CLOSE_QUIET_MS) return [];
  const blocked = await unpushedWork(deps, lane);
  if (blocked.length) return [await objectDone(deps, lane, blocked)];
  const failing = (await checkDone(lane.done, deps.run, signalIo(deps, lane))).filter((c) => !c.ok).map((c) => `${c.signal} -> ${c.detail}`);
  if (failing.length) return [await objectDone(deps, lane, failing)];
  // the checks take seconds: a dori type that took the claim back meanwhile wins, and a revive that moved the pane meanwhile
  // is kept (the record is read again under the lane's lifecycle lock, review 9 of #535)
  const verified = await withLaneLifecycle(deps, lane.key, async () => {
    const fresh = await deps.registry.read(lane.key);
    if (fresh && statusOf(fresh) !== "done-claimed") return undefined;
    const next = withStatus(fresh ?? lane, "verified-done", "Done signals read back live", iso(deps.clock));
    await deps.registry.write(next);
    return next;
  });
  if (!verified) return [];
  const note = `Done: ${evidence}`;
  // the watch waits only a short while for a turn begun since the check above, at its first wait and its last (review 4 of
  // #542): past it the close is left to the next pass, and the other lanes' checks are not held up
  const result = await closeLane(deps, verified, note, undefined, [], { waitMs: CLOSE_QUIET_MS, lastWaitMs: CLOSE_QUIET_MS });
  if (!result.closed) {
    // a manual close got there first and finishes the lane: nothing to tell the lane
    const busy = result.lines.find((l) => l.startsWith("CLOSE_IN_PROGRESS "));
    if (busy) return [busy];
    // the lane's turn runs on (a follow-up came during the checks), or a dori set-thread came while the close ran: its claim
    // stands and the next pass settles it, with nothing to tell the lane (reviews 1 and 10 of #542)
    const running = result.lines.find((l) => l.startsWith("CLOSE_WAITING_LANE ") || l.startsWith("CLOSE_THREAD_CHANGED "));
    if (running) {
      await withLaneLifecycle(deps, lane.key, async () => {
        const fresh = await deps.registry.read(lane.key);
        if (fresh && statusOf(fresh) === "verified-done") await deps.registry.write(withStatus(fresh, "done-claimed", "the close is left to the next pass", iso(deps.clock)));
      });
      return [running];
    }
    const current = (await deps.registry.read(lane.key)) ?? verified;
    return [await objectDone(deps, current, result.lines.filter((l) => l.startsWith("SIGNAL NOT")))];
  }
  return [...result.lines.filter((l) => l.startsWith("COST ") || l.startsWith("THREAD_MISSING ") || l.startsWith("THREAD_DONE_WARN ") || l.startsWith("THREAD_STATUS_WARN ") || l.startsWith("DORI_SCRATCH_LEFT ")), `LANE_CLOSED ${lane.key} ${result.lines.at(-1)?.split(" ").slice(2).join(" ") ?? ""}`];
};

// dori watch outlives a handover that moves leadPane (it restarts only handover.services), and the frozen record and the
// forward of the old lead are gone a day later, so each pass gives every check the lead the config names then
// (2026-11-11: a watch kept reviving the frozen w1:p37 after ZzangDori's handover to w1:p4C; review 1 of #442)
const withLeadNow = (deps: FlowDeps): FlowDeps => {
  const pane = deps.leadPaneNow?.() ?? "";
  return pane && pane !== deps.config.leadPane ? { ...deps, config: { ...deps.config, leadPane: pane } } : deps;
};

export const watchTick = async (given: FlowDeps): Promise<string[]> => {
  const deps = withLeadNow(given);
  const out: string[] = [];
  for (const listed of await deps.registry.list()) {
    if (statusOf(listed) === "paused" && listed.claim && !listed.claim.emitted) {
      out.push(`LANE_DONE_CLAIMED_PAUSED ${listed.key} ${listed.pane ?? "-"} ${listed.claim.evidence}`);
      await withLaneLifecycle(deps, listed.key, async () => { const fresh = await deps.registry.read(listed.key); if (fresh?.claim) await deps.registry.write({ ...fresh, claim: { ...fresh.claim, emitted: true } }); });
      continue;
    }
    if (statusOf(listed) !== "done-claimed" || !listed.claim) continue;
    let lane = listed;
    const claim = listed.claim;
    if (!claim.emitted) {
      out.push(`LANE_DONE_CLAIMED ${lane.key} ${lane.pane ?? "-"} ${claim.evidence}`);
      // marked under the lane's lock on the record as it is then: a close, a reopen or a revive since the listing is kept
      const marked = await withLaneLifecycle(deps, lane.key, async () => { const fresh = await deps.registry.read(lane.key); if (!fresh || statusOf(fresh) !== "done-claimed" || !fresh.claim) return undefined; const next = { ...fresh, claim: { ...fresh.claim, emitted: true } }; await deps.registry.write(next); return next; });
      if (!marked) continue;
      lane = marked;
    }
    if (lane.pane && omoPane(deps.config, lane.pane)) {
      const reopened = await claimTurn(deps, lane, lane.claim ?? claim);
      if (reopened) {
        out.push(reopened);
        continue;
      }
    }
    if (deps.clock.now() - Date.parse(claim.at) < windowMs(deps)) continue;
    out.push(...(await settle(deps, (await deps.registry.read(lane.key)) ?? lane, claim.evidence)));
  }
  out.push(...(await pendingGoalTick(deps).catch((e: unknown) => [`LANE_WATCH_WARN pending goal check: ${String(e).slice(0, 200)}`])));
  // any agent: upstream #281's duty loop reads every runtime's status, omo or not (review 1)
  out.push(...(await stuckTick(deps).catch((e: unknown) => [`LANE_WATCH_WARN stuck check: ${String(e).slice(0, 200)}`])));
  if (omoSession(deps.config)) {
    out.push(...(await autoturnTick(deps).catch((e: unknown) => [`LANE_WATCH_WARN autoturn check: ${String(e).slice(0, 200)}`])));
    out.push(...(await missedAnswersTick(deps).catch((e: unknown) => [`LANE_WATCH_WARN missed answer check: ${String(e).slice(0, 200)}`])));
    out.push(...(await leadDownTick(deps).catch((e: unknown) => [`LANE_WATCH_WARN lead down check: ${String(e).slice(0, 200)}`])));
    out.push(...(await laneDeathTick(deps).catch((e: unknown) => [`LANE_WATCH_WARN lane death check: ${String(e).slice(0, 200)}`])));
    out.push(...(await laneSuspendTick(deps).catch((e: unknown) => [`LANE_WATCH_WARN lane suspend check: ${String(e).slice(0, 200)}`])));
    out.push(...(await limitResumeTick(deps).catch((e: unknown) => [`LANE_WATCH_WARN limit resume check: ${String(e).slice(0, 200)}`])));
    out.push(...(await goalCapTick(deps).catch((e: unknown) => [`LANE_WATCH_WARN goal cap check: ${String(e).slice(0, 200)}`])));
  }
  return out;
};

// a turn that ended counts as stopped only after it stays ended this long (a goal wake or the next step may follow)
export const IDLE_SETTLE_MS = 45_000;

// A claimed lane answers the claim's [LEAD] line and may get a goal wake, both within IDLE_SETTLE_MS of going idle. Once it
// stayed idle that long, a main turn running again (omo's busy mark) is new work: a text typed some other way than dori
// type, a background result. The claim is taken back and the lane told. A turn before that only restarts the idle clock.
const claimTurn = async (deps: FlowDeps, lane: Lane, claim: NonNullable<Lane["claim"]>): Promise<string | undefined> => {
  const pane = lane.pane ?? "";
  const act = (await paneActivity(deps.run, [pane])).get(pane);
  const now = deps.clock.now();
  if (act === "idle") {
    if (claim.idleAt === undefined) await deps.registry.patch(lane.key, { claim: { ...claim, idleAt: now } });
    return undefined;
  }
  if (act !== "busy" || claim.idleAt === undefined) return undefined;
  if (now - claim.idleAt < IDLE_SETTLE_MS) {
    await deps.registry.patch(lane.key, { claim: { ...claim, idleAt: undefined } });
    return undefined;
  }
  const why = `the lane ran a new turn after it sat idle since ${new Date(claim.idleAt).toISOString()}`;
  const line = await reopenClaim(deps, lane, why);
  await sendVerified(deps.run, deps.clock, deps.config, pane, reopenedText(lane.key, why));
  return line;
};

