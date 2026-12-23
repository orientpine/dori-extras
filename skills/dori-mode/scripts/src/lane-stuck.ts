import { type Activity, paneActivity } from "./aoe.ts";
import type { FlowDeps } from "./done-flow.ts";
import { isHerdrPane, paneRef, paneRuntime } from "./herdr.ts";
import { withLaneLifecycle } from "./lane-lifecycle.ts";
import { submitToPane } from "./panes.ts";
import { type Lane, statusOf } from "./registry.ts";
import { Reports } from "./reports.ts";
import type { AgentStatus } from "./runtime/types.ts";

// Ported from dori-superagent #281 (carries #229), MIT: https://github.com/sisyphuslabs/dori-superagent/pull/281
// A pane that stands in blocked (an approval prompt, an open omo question) or error takes no input, so nothing would ever
// move it. dori watch remembers when the stall began and, once it lasted nudgeAfterMin (the first nudge's minutes, as
// upstream's STUCK_MINUTES is), tells the lead once per stall "[STUCK <key>] <pane> has been blocked|error for N min and
// needs a person". Nothing is typed into the lane. Any other state ends the stall, so a later one is told again; a paused
// lane or one whose last report is a question or blocker already named what it waits on and is left alone.
// The state: on herdr and hc the agent's own status word (as upstream reads it), on aoe aoe ps; an open omo question on
// screen is blocked on every backend (paneActivity).
const reported = async (deps: FlowDeps, pane: string): Promise<AgentStatus | undefined> =>
  isHerdrPane(pane) ? (await paneRuntime(deps.run, pane).probe(paneRef(pane)).catch(() => undefined))?.status : undefined;

// the lane's last report is a question or blocker: it named what it waits on
export const namedWait = (stateDir: string, lane: Lane): boolean => lane.reportProtocol === "jsonl-v1" && new Reports(stateDir).read(lane.key)?.state === "blocked";

export const stuckTick = async (deps: FlowDeps): Promise<string[]> => {
  const { leadPane: lead, ignorePanes, stateDir } = deps.config;
  const lanes = (await deps.registry.open()).filter((l) => l.pane && l.pane !== lead && !ignorePanes.includes(l.pane) && (statusOf(l) === "working" || statusOf(l) === "not-done"));
  const now = deps.clock.now();
  const out: string[] = [];
  // aoe and the terminal runtimes are read apart: aoe failing leaves the hc and herdr lanes checked (review 2)
  const activityOf = (panes: readonly string[], what: string): Promise<Map<string, Activity>> =>
    paneActivity(deps.run, panes).catch((e: unknown) => {
      out.push(`LANE_WATCH_WARN stuck check ${what}: ${String(e).slice(0, 160)}`);
      return new Map<string, Activity>();
    });
  const panes = lanes.map((l) => l.pane ?? "");
  const activity = new Map([...(await activityOf(panes.filter((p) => !isHerdrPane(p)), "aoe")), ...(await activityOf(panes.filter(isHerdrPane), "herdr/hc"))]);
  // read only when a stall is due: a journal that cannot be read is warned once and counts as no named wait (review 1)
  const saidWait = (lane: Lane): boolean => {
    try {
      return namedWait(stateDir, lane);
    } catch (e) {
      out.push(`LANE_WATCH_WARN stuck check ${lane.key}: report journal unreadable, told as a lane that named no wait: ${String(e).slice(0, 160)}`);
      return false;
    }
  };
  for (const listed of lanes) {
    const pane = listed.pane ?? "";
    const act = activity.get(pane);
    const word = await reported(deps, pane);
    if (act === undefined && word === undefined) continue;
    const st = word === "blocked" || act === "waiting" || act === "question" ? "blocked" : word === "error" || act === "error" ? "error" : undefined;
    // the marks change and the alert is typed on the record as it is now, all under the lane's lock: a pause, a close or
    // another watch since the listing wins, and none lands between the check and the alert, so a stall is told once and
    // never for a lane parked meanwhile (reviews 1 and 2; the lock waits up to 240 s, a submit takes about 20 s at most)
    await withLaneLifecycle(deps, listed.key, async () => {
      const lane = await deps.registry.read(listed.key);
      if (!lane || lane.pane !== pane || (statusOf(lane) !== "working" && statusOf(lane) !== "not-done")) return;
      const clear = async () => {
        if (lane.blockedSince !== undefined) await deps.registry.patch(lane.key, { blockedSince: undefined, blockedAlerted: undefined });
      };
      if (!st) return clear();
      if (lane.blockedSince === undefined) return deps.registry.patch(lane.key, { blockedSince: now });
      const min = Math.floor((now - lane.blockedSince) / 60_000);
      if (lane.blockedAlerted || min < deps.config.nudgeAfterMin) return;
      if (saidWait(lane)) return clear();
      await deps.registry.patch(lane.key, { blockedAlerted: true });
      out.push(`LANE_STUCK ${lane.key} ${pane} ${st} for ${min} min`);
      const sent = lead ? await submitToPane(deps.run, deps.clock, deps.config, lead, `[STUCK ${lane.key}] ${pane} has been ${st} for ${min} min and needs a person`) : { status: "NOT_SUBMITTED", reason: "no leadPane" };
      out.push(sent.status === "SUBMITTED" ? `LANE_STUCK_TOLD ${lane.key} ${lead}` : `LANE_STUCK_NOT_TOLD ${lane.key}: ${sent.reason}`);
    });
  }
  return out;
};
