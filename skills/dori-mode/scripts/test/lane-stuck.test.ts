import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { afterEach, beforeEach, expect, test } from "bun:test";

import { type FlowDeps, watchTick } from "../src/done-flow.ts";
import { CheckpointError, takeLock } from "../src/checkpoint-lock.ts";
import { stuckTick } from "../src/lane-stuck.ts";
import type { Lane } from "../src/registry.ts";
import { Reports } from "../src/reports.ts";
import { terminal } from "./fake-hc.ts";
import { depsFor, fakeClock, newWorld, withState, type World } from "./fakes.ts";

// dori-superagent #281 (carries #229): a lane standing in blocked or error is told to the lead once per stall
const T0 = Date.parse("2026-12-05T08:00:00.000Z");
const MIN = 60_000;
const LANE_ID = "abcdef1200112233";
const PANE = "aoe_fix-a_abcdef12";
const LEAD = "aoe_Dori_0a1b2c3d";
const BUSY = "Working (12s • esc to interrupt)\n❯ ";

let state: ReturnType<typeof withState>;
let world: World;
const at = (ms: number): FlowDeps => depsFor(world, fakeClock(ms), state.dir, { backend: "aoe", leadPane: LEAD, nudgeAfterMin: 10 });
const lane = (patch: Partial<Lane> = {}): Lane => ({ key: "fix-a", title: "fix-a", thread: "none", pane: PANE, brief: "/b.md", done: "file /etc/hostname", cwd: "/repo", openedAt: new Date(T0 - 60 * MIN).toISOString(), ...patch });
const aoe = (s: string, screen: string) => {
  world.aoePs = [{ session: LANE_ID, state: s }, { session: "0a1b2c3d4e5f6a7b", state: "idle" }];
  world.screens[PANE] = screen;
};
const stuck = async (ms: number) => (await watchTick(at(ms))).filter((l) => l.startsWith("LANE_STUCK"));
// what was typed into a pane (tmux send-keys -l), per pane
const typedInto = (pane: string): string[] => world.calls.flatMap((c) => (c[0] === "tmux" && c[1] === "send-keys" && c.includes("-l") && c.includes(`=${pane}:`) ? [c.at(-1) ?? ""] : []));

beforeEach(() => {
  state = withState();
  world = newWorld();
  world.aoe = [
    { id: LANE_ID, title: "fix-a", path: "/repo", tool: "omo", profile: "main" },
    { id: "0a1b2c3d4e5f6a7b", title: "Dori", path: "/home/test/dori", tool: "omo", profile: "main" },
  ];
  world.tmux = [PANE, LEAD];
  world.screens[LEAD] = "❯ ";
});
afterEach(() => state.done());

test("a lane in error tells the lead once after the first-nudge minutes, and nothing is typed into the lane", async () => {
  await at(T0).registry.write(lane());
  aoe("error", "Error: 529 overloaded\n❯ ");
  // the first sight only starts the clock
  expect(await stuck(T0)).toEqual([]);
  expect(await stuck(T0 + 9 * MIN)).toEqual([]);
  expect(await stuck(T0 + 11 * MIN)).toEqual([`LANE_STUCK fix-a ${PANE} error for 11 min`, `LANE_STUCK_TOLD fix-a ${LEAD}`]);
  expect(typedInto(LEAD)).toEqual([`[STUCK fix-a] ${PANE} has been error for 11 min and needs a person`]);
  // the same stall is told once, however long it lasts
  expect(await stuck(T0 + 30 * MIN)).toEqual([]);
  expect(await stuck(T0 + 90 * MIN)).toEqual([]);
  expect(typedInto(LEAD)).toHaveLength(1);
  expect(typedInto(PANE)).toEqual([]);
});

test("any other state ends the stall, so a second one is told again; an approval prompt or an open question is blocked, a running turn never", async () => {
  await at(T0).registry.write(lane());
  aoe("waiting", "Allow this command? (y/n)\n❯ ");
  expect(await stuck(T0)).toEqual([]);
  expect(await stuck(T0 + 11 * MIN)).toEqual([`LANE_STUCK fix-a ${PANE} blocked for 11 min`, `LANE_STUCK_TOLD fix-a ${LEAD}`]);
  // the lane works again: the stall is over, on disk too
  aoe("waiting", BUSY);
  expect(await stuck(T0 + 12 * MIN)).toEqual([]);
  expect((await at(T0).registry.read("fix-a"))?.blockedSince).toBeUndefined();
  expect((await at(T0).registry.read("fix-a"))?.blockedAlerted).toBeUndefined();
  // aoe shows an open omo question as idle; the question UI on screen is a stall that waits on a person
  aoe("idle", " Ask user · 2m\n dori-qa: pick A or B?\n → 1. A\n Submit (0/1 answered) — Enter advances");
  expect(await stuck(T0 + 13 * MIN)).toEqual([]);
  expect(await stuck(T0 + 22 * MIN)).toEqual([]);
  expect(await stuck(T0 + 24 * MIN)).toEqual([`LANE_STUCK fix-a ${PANE} blocked for 11 min`, `LANE_STUCK_TOLD fix-a ${LEAD}`]);
  expect(typedInto(LEAD)).toHaveLength(2);
  expect(typedInto(PANE)).toEqual([]);
});

test("an hc lane whose agent reports error or blocked is told from its own status word, once per stall", async () => {
  await at(T0).registry.write(lane({ pane: "hc:t1" }));
  world.terminals = { t1: terminal({ status: { state: "error", app: "omo" } }) };
  expect(await stuck(T0)).toEqual([]);
  expect(await stuck(T0 + 11 * MIN)).toEqual(["LANE_STUCK fix-a hc:t1 error for 11 min", `LANE_STUCK_TOLD fix-a ${LEAD}`]);
  expect(await stuck(T0 + 60 * MIN)).toEqual([]);
  world.terminals = { t1: terminal({ status: { state: "working", app: "omo" } }) };
  expect(await stuck(T0 + 61 * MIN)).toEqual([]);
  world.terminals = { t1: terminal({ status: { state: "blocked", app: "omo" } }) };
  expect(await stuck(T0 + 62 * MIN)).toEqual([]);
  expect(await stuck(T0 + 73 * MIN)).toEqual(["LANE_STUCK fix-a hc:t1 blocked for 11 min", `LANE_STUCK_TOLD fix-a ${LEAD}`]);
  expect(typedInto(LEAD)).toEqual(["[STUCK fix-a] hc:t1 has been error for 11 min and needs a person", "[STUCK fix-a] hc:t1 has been blocked for 11 min and needs a person"]);
  expect(world.calls.filter((c) => c[0] === "hc" && c.includes("send"))).toEqual([]);
});

test("review 1: a lane paused after the watch listed it is not told, and two watches at once tell a stall once", async () => {
  await at(T0).registry.write(lane());
  aoe("error", "Error: 529 overloaded\n❯ ");
  expect(await stuck(T0)).toEqual([]);
  // the watch listed the lane while it worked; dori pause parked it before the alert
  const listed = (await at(T0).registry.read("fix-a")) as Lane;
  await at(T0).registry.write({ ...listed, status: "paused", blockedSince: undefined, blockedAlerted: undefined });
  const stale = (ms: number): FlowDeps => {
    const d = at(ms);
    return { ...d, registry: Object.assign(Object.create(Object.getPrototypeOf(d.registry)), d.registry, { open: async () => [listed] }) };
  };
  expect(await stuckTick(stale(T0 + 11 * MIN))).toEqual([]);
  expect(await at(T0).registry.read("fix-a")).toMatchObject({ status: "paused" });
  expect((await at(T0).registry.read("fix-a"))?.blockedAlerted).toBeUndefined();
  expect((await at(T0).registry.read("fix-a"))?.blockedSince).toBeUndefined();
  // back to work and still in error: two watches on the same tick tell it once
  await at(T0).registry.write({ ...listed, blockedSince: T0 });
  const both = (await Promise.all([stuckTick(at(T0 + 12 * MIN)), stuckTick(at(T0 + 12 * MIN))])).flat();
  expect(both.filter((l) => l.startsWith("LANE_STUCK "))).toEqual([`LANE_STUCK fix-a ${PANE} error for 12 min`]);
  expect(typedInto(LEAD)).toHaveLength(1);
});

test("review 1: an agent that is not omo is watched too, from its runtime's status word", async () => {
  await at(T0).registry.write(lane({ pane: "hc:t1" }));
  world.terminals = { t1: terminal({ status: { state: "blocked", app: "claude" } }) };
  const claude = (ms: number): FlowDeps => depsFor(world, fakeClock(ms), state.dir, { leadPane: LEAD, nudgeAfterMin: 10, agentCommand: ["claude", "{prompt}"] });
  expect((await watchTick(claude(T0))).filter((l) => l.startsWith("LANE_STUCK"))).toEqual([]);
  expect((await watchTick(claude(T0 + 11 * MIN))).filter((l) => l.startsWith("LANE_STUCK"))).toEqual(["LANE_STUCK fix-a hc:t1 blocked for 11 min", `LANE_STUCK_TOLD fix-a ${LEAD}`]);
});

test("review 1: a report journal that cannot be read is warned once and does not stop the other lanes", async () => {
  await at(T0).registry.write(lane({ reportProtocol: "jsonl-v1" }));
  await at(T0).registry.write(lane({ key: "fix-b", pane: "hc:t1" }));
  const journal = new Reports(state.dir).path("fix-a");
  mkdirSync(dirname(journal), { recursive: true });
  writeFileSync(journal, "not json\n");
  aoe("error", "Error: 529 overloaded\n❯ ");
  world.terminals = { t1: terminal({ status: { state: "error", app: "omo" } }) };
  expect(await stuckTick(at(T0))).toEqual([]);
  const out = await stuckTick(at(T0 + 11 * MIN));
  expect(out.filter((l) => l.startsWith("LANE_STUCK "))).toEqual([`LANE_STUCK fix-a ${PANE} error for 11 min`, "LANE_STUCK fix-b hc:t1 error for 11 min"]);
  expect(out.filter((l) => l.startsWith("LANE_WATCH_WARN"))).toHaveLength(1);
  expect(await stuckTick(at(T0 + 12 * MIN))).toEqual([]);
});

test("review 2: the alert is typed while the lane's lock is held, so a pause cannot land between the check and the alert", async () => {
  await at(T0).registry.write(lane());
  aoe("error", "Error: 529 overloaded\n❯ ");
  const held: boolean[] = [];
  const watching = (ms: number): FlowDeps => {
    const d = at(ms);
    return {
      ...d,
      run: async (argv, opts) => {
        if (argv[0] === "tmux" && argv[1] === "send-keys" && argv.includes(`=${LEAD}:`) && argv.includes("-l")) {
          try {
            takeLock(join(state.dir, "revive", "fix-a.lifecycle.lock"), ms, "test", "fix-a")();
            held.push(false);
          } catch (e) {
            if (!(e instanceof CheckpointError)) throw e;
            held.push(true);
          }
        }
        return d.run(argv, opts);
      },
    };
  };
  expect(await stuckTick(watching(T0))).toEqual([]);
  expect((await stuckTick(watching(T0 + 11 * MIN))).filter((l) => l.startsWith("LANE_STUCK "))).toEqual([`LANE_STUCK fix-a ${PANE} error for 11 min`]);
  expect(held).toEqual([true]);
});

test("review 2: aoe failing does not stop the check of hc and herdr lanes", async () => {
  await at(T0).registry.write(lane());
  await at(T0).registry.write(lane({ key: "fix-b", pane: "hc:t1" }));
  world.terminals = { t1: terminal({ status: { state: "error", app: "omo" } }) };
  const noAoe = (ms: number): FlowDeps => {
    const d = at(ms);
    return { ...d, run: async (argv, opts) => (argv[0] === "aoe" ? { code: 1, out: "", err: "aoe: server unreachable" } : d.run(argv, opts)) };
  };
  expect((await stuckTick(noAoe(T0))).filter((l) => l.startsWith("LANE_STUCK"))).toEqual([]);
  const out = await stuckTick(noAoe(T0 + 11 * MIN));
  expect(out.filter((l) => l.startsWith("LANE_STUCK"))).toEqual(["LANE_STUCK fix-b hc:t1 error for 11 min", `LANE_STUCK_TOLD fix-b ${LEAD}`]);
  expect(out.filter((l) => l.startsWith("LANE_WATCH_WARN")).length).toBe(1);
});

test("a lane that already reported a question or blocker, or is paused, is not told: it already named what it waits on", async () => {
  await at(T0).registry.write(lane({ reportProtocol: "jsonl-v1" }));
  await at(T0).registry.write(lane({ key: "parked", status: "paused" }));
  new Reports(state.dir).report("fix-a", "question", "a person must approve the release", T0);
  aoe("waiting", "Allow this command? (y/n)\n❯ ");
  expect(await stuck(T0)).toEqual([]);
  expect(await stuck(T0 + 60 * MIN)).toEqual([]);
  expect(typedInto(LEAD)).toEqual([]);
  expect((await at(T0).registry.read("fix-a"))?.blockedSince).toBeUndefined();
});
