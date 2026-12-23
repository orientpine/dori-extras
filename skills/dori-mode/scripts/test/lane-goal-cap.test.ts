import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { type FlowDeps, watchTick } from "../src/done-flow.ts";
import { coreLane, GOAL_CAP_RESUMES_PER_DAY, GOAL_CAP_RETRY_MS, goalCapText } from "../src/lane-goal-cap.ts";
import type { Lane } from "../src/registry.ts";
import { Reports } from "../src/reports.ts";
import { depsFor, fakeClock, newWorld, RUNNING, sent, withState, type World } from "./fakes.ts";

const T0 = Date.parse("2026-01-01T12:00:00.000Z");
const TICK = 30_000;
const PANE = "aoe_fix-a_abcdef12";
const LEAD = "aoe_Dori_0a1b2c3d";
const SESSION = "40ccbe13-33d4-4c1e-9d0e-0123456789ab";
const CAP = "continuation cap reached";
const lane: Lane = { key: "fix-a", title: "fix-a", thread: "discord:300000000000000003", pane: PANE, brief: "/b.md", done: "file /etc/hostname", cwd: "/repo", openedAt: new Date(T0).toISOString() };

let state: ReturnType<typeof withState>;
let world: World;
const at = (ms: number, patch: Partial<FlowDeps> = {}): FlowDeps => {
  const base = depsFor(world, fakeClock(ms), state.dir, { backend: "aoe", leadPane: LEAD });
  return { ...base, config: { ...base.config, sessionsDir: join(state.dir, "sessions") }, ...patch };
};
// the goal file omo keeps beside the lane session's transcript
const goal = (status: string, blockedReason?: string, updatedAt = 1) => writeFileSync(join(state.dir, "sessions", "--repo--", "extensions", "goal", `${SESSION}.json`), JSON.stringify({ version: 1, goal: { id: "g1", status, updatedAt, ...(blockedReason ? { blockedReason } : {}) } }));
const capLines = async (deps: FlowDeps) => (await watchTick(deps)).filter((l) => l.includes("GOAL_CAP") || l.includes("goal cap"));
const resumed = (n: number, reason = CAP) => `LANE_GOAL_CAP_RESUME fix-a ${PANE} ${n}/${GOAL_CAP_RESUMES_PER_DAY} today (${reason}); SUBMITTED`;
const WAITING = [`LANE_GOAL_CAP_WAITING fix-a ${PANE} waits, so nothing was typed: ${CAP}`, `LANE_GOAL_CAP_TOLD fix-a ${LEAD}`];
const WAITING_TOLD = `[GOAL_CAP fix-a] ${PANE} waits and its goal stopped (${CAP}); nothing was typed into it`;
const core = (record: object) => {
  mkdirSync(join(state.dir, "core", "lanes"), { recursive: true });
  writeFileSync(join(state.dir, "core", "lanes", "fix-a.json"), JSON.stringify({ key: "fix-a", cwd: "/repo", status: "working", sessionRef: { runtime: "aoe", id: PANE }, ...record }));
  return join(state.dir, "core");
};

beforeEach(async () => {
  state = withState();
  world = newWorld();
  world.aoe = [{ id: "abcdef1200112233", title: "fix-a", path: "/repo", tool: "omo", profile: "main" }, { id: "0a1b2c3d4e5f6a7b", title: "Dori", path: "/home/test/dori", tool: "omo", profile: "main" }];
  world.aoePs = [{ session: "abcdef1200112233", state: "idle" }, { session: "0a1b2c3d4e5f6a7b", state: "idle" }];
  world.tmux = [PANE, LEAD];
  world.screen = "❯ \n";
  world.ps = `10 1 /bin/bash /tmp/aoe-pane-env\n11 10 /x/senpi/dist/bundle/cli.js --session-id ${SESSION}\n`;
  mkdirSync(join(state.dir, "sessions", "--repo--", "extensions", "goal"), { recursive: true });
  writeFileSync(join(state.dir, "sessions", "--repo--", `2026-01-01T10-00-00-000Z_${SESSION}.jsonl`), `${JSON.stringify({ type: "session", id: SESSION })}\n`);
  await at(T0).registry.write(lane);
});
afterEach(() => state.done());

test("a working lane omo stopped at the continuation cap is told to go on once per stop, and again at its next stop", async () => {
  goal("blocked", CAP);
  expect(await capLines(at(T0))).toEqual([resumed(1)]);
  expect(sent(world)).toEqual([goalCapText(false)]);
  // the same stop, not taken up yet: nothing more
  expect(await capLines(at(T0 + TICK))).toEqual([]);
  goal("active", undefined, 2);
  expect(await capLines(at(T0 + 2 * TICK))).toEqual([]);
  const noProgress = "no progress across repeated automatic continuations (no new tool result, todo change, or new message)";
  goal("blocked", noProgress, 3);
  expect(await capLines(at(T0 + 3 * TICK))).toEqual([resumed(2, noProgress)]);
  expect(sent(world)).toHaveLength(2);
});

test.each([
  ["active", undefined],
  ["complete", undefined],
  ["paused", undefined],
  ["blocked", "user interrupted the turn"],
  ["blocked", "repeated assistant output"],
  ["blocked", "Lead ordered this session to stop"],
])("a goal that is %s (%s) is left alone", async (status, reason) => {
  goal(status, reason);
  expect(await capLines(at(T0))).toEqual([]);
  expect(sent(world)).toEqual([]);
});

test("an open question, a running turn, an open owner card and a lane that reported a question are not typed into, a wait is named once per stop, and the lane is resumed once they are over", async () => {
  goal("blocked", CAP);
  world.screen = "Ask user · 4:59\n 1. yes\n";
  expect(await capLines(at(T0))).toEqual([]);
  world.screen = `${"─".repeat(20)}${RUNNING}\n❯ \n${"─".repeat(20)}\n`;
  expect(await capLines(at(T0 + TICK))).toEqual([]);
  world.screen = "❯ \n";
  const openCards = (ref: string) => (ref === lane.thread ? ["Q1"] : []);
  expect(await capLines(at(T0 + 2 * TICK, { openCards }))).toEqual(WAITING);
  expect(sent(world)).toEqual([WAITING_TOLD]);
  await at(T0).registry.write({ ...lane, reportProtocol: "jsonl-v1" });
  new Reports(state.dir).report("fix-a", "question", "which one?", T0);
  // the same stop is named once, whatever it waits on
  expect(await capLines(at(T0 + 3 * TICK))).toEqual([]);
  expect(sent(world)).toEqual([WAITING_TOLD]);
  await at(T0).registry.write(lane);
  expect(await capLines(at(T0 + 4 * TICK))).toEqual([resumed(1)]);
});

test("past the day's limit the lane is left to the lead, named once per stop, and the count starts again the next day (KST)", async () => {
  for (let i = 1; i <= GOAL_CAP_RESUMES_PER_DAY; i++) {
    goal("blocked", CAP, i);
    expect(await capLines(at(T0 + i * TICK))).toEqual([resumed(i)]);
  }
  goal("blocked", CAP, 100);
  expect(await capLines(at(T0 + 100 * TICK))).toEqual([`LANE_GOAL_CAP_LIMIT fix-a ${PANE} resumed ${GOAL_CAP_RESUMES_PER_DAY} times today, left stopped for the lead: ${CAP}`, `LANE_GOAL_CAP_TOLD fix-a ${LEAD}`]);
  expect(await capLines(at(T0 + 101 * TICK))).toEqual([]);
  expect(sent(world)).toHaveLength(GOAL_CAP_RESUMES_PER_DAY + 1);
  expect(sent(world).at(-1)).toBe(`[GOAL_CAP fix-a] ${PANE} was resumed ${GOAL_CAP_RESUMES_PER_DAY} times today and its goal stopped again (${CAP}); it is left to you`);
  expect(await capLines(at(Date.parse("2026-01-01T15:00:00.000Z")))).toEqual([resumed(1)]);
});

test("a count that cannot be read stops the resumes instead of starting again at 0", async () => {
  goal("blocked", CAP);
  const file = join(state.dir, "goal-cap-resume.json");
  writeFileSync(file, "{");
  const out = await capLines(at(T0));
  expect(out).toHaveLength(1);
  expect(out[0]).toStartWith("LANE_WATCH_WARN goal cap check: ");
  expect(sent(world)).toEqual([]);
  expect(readFileSync(file, "utf8")).toBe("{");
});

test("a lane of the core's registry is resumed too; one that waits is only named, and a ready one or the lead's pane gets nothing", async () => {
  await at(T0).registry.write({ ...lane, closedAt: new Date(T0).toISOString() });
  goal("blocked", CAP);
  for (const status of ["ready", "done"]) expect(await capLines(at(T0, { coreHome: core({ status }) }))).toEqual([]);
  expect(await capLines(at(T0, { coreHome: core({ status: "waiting" }) }))).toEqual(WAITING);
  // the same stop is not told again, the next day neither
  for (const later of [TICK, 24 * 60 * 60_000]) expect(await capLines(at(T0 + later, { coreHome: core({ status: "waiting" }) }))).toEqual([]);
  expect(sent(world)).toEqual([WAITING_TOLD]);
  const coreHome = core({});
  expect(await capLines(at(T0, { coreHome, leadPaneNow: () => PANE }))).toEqual([]);
  expect(sent(world)).toHaveLength(1);
  expect(await capLines(at(T0, { coreHome }))).toEqual([resumed(1)]);
  expect(sent(world).at(-1)).toBe(goalCapText(true));
});

test("a core lane still marked working whose thread has an open owner card is only named", async () => {
  await at(T0).registry.write({ ...lane, closedAt: new Date(T0).toISOString() });
  goal("blocked", CAP);
  const coreHome = core({});
  writeFileSync(join(coreHome, "lane-thread-map.json"), JSON.stringify({ "fix-a": { threadId: "42" } }));
  expect(await capLines(at(T0, { coreHome, openCards: (ref) => (ref === "discord:42" ? ["Q1"] : []) }))).toEqual(WAITING);
  expect(sent(world)).toEqual([WAITING_TOLD]);
});

test("a line not seen to arrive stays counted, and the same stop is tried again only after the retry time", async () => {
  goal("blocked", CAP);
  world.screen = "no prompt here\n";
  const [first = ""] = await capLines(at(T0));
  expect(first).toStartWith(`LANE_GOAL_CAP_RESUME fix-a ${PANE} 1/${GOAL_CAP_RESUMES_PER_DAY} today (${CAP}); NOT_SUBMITTED, tried again in 10 min if it still stands: `);
  world.screen = "❯ \n";
  expect(await capLines(at(T0 + TICK))).toEqual([]);
  expect(sent(world)).toEqual([]);
  expect(await capLines(at(T0 + GOAL_CAP_RETRY_MS + TICK))).toEqual([resumed(2)]);
  expect(await capLines(at(T0 + 3 * GOAL_CAP_RETRY_MS))).toEqual([]);
});

test("a stop whose line was not seen to arrive survives a wait: named once, resumed when the lane works again, not named a second time", async () => {
  goal("blocked", CAP);
  world.screen = "no prompt here\n";
  await capLines(at(T0));
  world.screen = "❯ \n";
  const waits = { openCards: () => ["Q1"] };
  const later = T0 + GOAL_CAP_RETRY_MS;
  expect(await capLines(at(later, waits))).toEqual(WAITING);
  world.screen = "no prompt here\n";
  expect((await capLines(at(later + TICK)))[0]).toStartWith(`LANE_GOAL_CAP_RESUME fix-a ${PANE} 2/`);
  world.screen = "❯ \n";
  expect(await capLines(at(later + GOAL_CAP_RETRY_MS + 2 * TICK, waits))).toEqual([]);
  expect(await capLines(at(later + GOAL_CAP_RETRY_MS + 3 * TICK))).toEqual([resumed(3)]);
});

test.each(["halted", "done", "blocker"] as const)("a lane that reported %s stopped on purpose: named, not typed into", async (kind) => {
  await at(T0).registry.write({ ...lane, reportProtocol: "jsonl-v1" });
  new Reports(state.dir).report("fix-a", kind, "work pushed", T0);
  goal("blocked", CAP);
  expect(await capLines(at(T0))).toEqual(WAITING);
  expect(sent(world)).toEqual([WAITING_TOLD]);
});

test("a working lane idle with a monitor on duty is resumed: its delayed wakes are where omo reaches the cap", async () => {
  goal("blocked", CAP);
  world.screen = "❯ \n◉ watching build (3m)\n";
  expect(await capLines(at(T0))).toEqual([resumed(1)]);
});

test("a pane both registries hold is judged by this one: paused or waiting here is not resumed because the core says working", async () => {
  goal("blocked", CAP);
  const coreHome = core({});
  await at(T0).registry.write({ ...lane, status: "paused" });
  expect(await capLines(at(T0, { coreHome }))).toEqual([]);
  await at(T0).registry.write(lane);
  expect(await capLines(at(T0 + TICK, { coreHome, openCards: () => ["Q1"] }))).toEqual(WAITING);
  expect(sent(world)).toEqual([WAITING_TOLD]);
});

test("a lane paused after the watch read its goal is not resumed, and an ignored pane never is", async () => {
  const stopped = { status: "blocked", blocked: { reason: CAP, stop: "g1|1" } };
  const paused: FlowDeps["readGoal"] = async () => {
    await at(T0).registry.write({ ...lane, status: "paused" });
    return stopped;
  };
  expect(await capLines(at(T0, { readGoal: paused }))).toEqual([]);
  await at(T0).registry.write(lane);
  const deps = at(T0, { readGoal: async () => stopped });
  expect(await capLines({ ...deps, config: { ...deps.config, ignorePanes: [PANE] } })).toEqual([]);
  expect(sent(world)).toEqual([]);
});

test("a core lane file that cannot be read is named and the other lanes are still resumed", async () => {
  goal("blocked", CAP);
  const coreHome = core({ status: "done" });
  writeFileSync(join(coreHome, "lanes", "bad.json"), "{");
  const out = await capLines(at(T0, { coreHome }));
  expect(out[0]).toStartWith("LANE_WATCH_WARN goal cap check core lane bad.json: ");
  expect(out.slice(1)).toEqual([resumed(1)]);
});

test("after /clear the goal of the session the pane shows now is read, not the one its command line names", async () => {
  const next = "11111111-1111-1111-1111-111111111111";
  const dir = join(state.dir, "sessions", "--repo--");
  writeFileSync(join(dir, `2026-01-01T11-00-00-000Z_${next}.jsonl`), `${JSON.stringify({ type: "session", id: next })}\n${JSON.stringify({ type: "session_info", name: "fix-a" })}\n`);
  goal("blocked", CAP);
  writeFileSync(join(dir, "extensions", "goal", `${next}.json`), JSON.stringify({ goal: { id: "g2", status: "active" } }));
  expect(await capLines(at(T0))).toEqual([]);
  expect(sent(world)).toEqual([]);
});

test("core records: an hc terminal is named hc:<id>, a lane being migrated is left out", () => {
  const file = (record: object) => join(core(record), "lanes", "fix-a.json");
  expect(coreLane(file({ sessionRef: { runtime: "hc", id: "t195" } }))).toEqual({ key: "fix-a", pane: "hc:t195", cwd: "/repo", state: "working" });
  expect(coreLane(file({ migration: true }))).toBeUndefined();
});
