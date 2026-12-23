import { afterEach, beforeEach, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { type FlowDeps, watchTick } from "../src/done-flow.ts";
import { coreTargets, goalCapTick } from "../src/lane-goal-cap.ts";
import type { Lane } from "../src/registry.ts";
import { Reports } from "../src/reports.ts";
import { depsFor, fakeClock, newWorld, sent, withState, type World } from "./fakes.ts";

const T0 = Date.parse("2026-01-01T12:00:00.000Z");
const TICK = 30_000;
const DAY = 24 * 60 * 60_000;
const PANE = "aoe_fix-a_abcdef12";
const LEAD = "aoe_Dori_0a1b2c3d";
const SESSION = "40ccbe13-33d4-4c1e-9d0e-0123456789ab";
const CAP = "continuation cap reached";
const lane: Lane = { key: "fix-a", title: "fix-a", thread: "discord:300000000000000003", pane: PANE, brief: "/b.md", done: "file /etc/hostname", cwd: "/repo", openedAt: new Date(T0).toISOString(), reportProtocol: "jsonl-v1" };

let state: ReturnType<typeof withState>;
let world: World;
let dir: string;
const at = (ms: number, patch: Partial<FlowDeps> = {}): FlowDeps => {
  const base = depsFor(world, fakeClock(ms), state.dir, { backend: "aoe", leadPane: LEAD });
  return { ...base, config: { ...base.config, sessionsDir: join(state.dir, "sessions") }, ...patch };
};
// the goal file omo keeps beside the lane session's transcript, as omo 5.1.183 writes it at the cap
const goal = (status: string, blockedReason?: string, blockedAt = 1, session = SESSION) => writeFileSync(join(dir, "extensions", "goal", `${session}.json`), JSON.stringify({ version: 1, goal: { id: "g1", status, updatedAt: 9, ...(blockedReason ? { blockedReason, blockedAt } : {}) } }));
const said = (text: string) => `${JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text }] } })}\n`;
const capLines = async (deps: FlowDeps) => (await watchTick(deps)).filter((l) => l.includes("GOAL_CAP") || l.includes("goal cap"));
const told = (status = "working", reason = CAP) => [`LANE_GOAL_CAP fix-a ${PANE} ${status}: ${reason}`, `LANE_GOAL_CAP_TOLD fix-a ${LEAD}`];
const text = (report: string, doing: string, status = "working") => `[GOAL_CAP fix-a] ${PANE} (${status}) 자동 진행 상한(8/60) 걸림 — 마지막 보고: ${report} / 지금 하던 일: ${doing}`;
const typedInto = (pane: string) => world.calls.filter((c) => c[0] === "tmux" && c[1] === "send-keys" && c.includes(`=${pane}:`));
const core = (record: object) => {
  mkdirSync(join(state.dir, "core", "lanes"), { recursive: true });
  writeFileSync(join(state.dir, "core", "lanes", "fix-a.json"), JSON.stringify({ key: "fix-a", cwd: "/repo", status: "working", sessionRef: { runtime: "aoe", id: PANE }, log: [{ kind: "report", text: "halfway" }, { kind: "nudge", text: "idle 10 min" }], ...record }));
  writeFileSync(join(state.dir, "core", "roles.json"), JSON.stringify({ lead: LEAD }));
  return join(state.dir, "core");
};

beforeEach(async () => {
  state = withState();
  world = newWorld();
  world.aoe = [{ id: "abcdef1200112233", title: "fix-a", path: "/repo", tool: "omo", profile: "main" }, { id: "0a1b2c3d4e5f6a7b", title: "Dori", path: "/home/test/dori", tool: "omo", profile: "main" }];
  world.tmux = [PANE, LEAD];
  world.screen = "❯ \n";
  world.ps = `10 1 /bin/bash /tmp/aoe-pane-env\n11 10 /x/senpi/dist/bundle/cli.js --session-id ${SESSION}\n`;
  dir = join(state.dir, "sessions", "--repo--");
  mkdirSync(join(dir, "extensions", "goal"), { recursive: true });
  writeFileSync(join(dir, `2026-01-01T10-00-00-000Z_${SESSION}.jsonl`), `${JSON.stringify({ type: "session", id: SESSION })}\n${said("building the\n  parser")}`);
  await at(T0).registry.write(lane);
});
afterEach(() => state.done());

test("a lane omo stopped at the cap is told to the lead once per stop with its last report and words, and nothing is typed into the lane", async () => {
  new Reports(state.dir).report("fix-a", "milestone", "parser half done", T0);
  goal("blocked", CAP);
  expect(await capLines(at(T0))).toEqual(told());
  expect(sent(world)).toEqual([text("parser half done", "building the parser")]);
  // the same stop, however long it stands
  for (const later of [TICK, DAY]) expect(await capLines(at(T0 + later))).toEqual([]);
  goal("active");
  expect(await capLines(at(T0 + DAY + TICK))).toEqual([]);
  const noProgress = "no progress across repeated automatic continuations (no new tool result, todo change, or new message)";
  goal("blocked", noProgress, 2);
  expect(await capLines(at(T0 + DAY + 2 * TICK))).toEqual(told("working", noProgress));
  expect(sent(world)).toHaveLength(2);
  expect(typedInto(PANE)).toEqual([]);
});

test.each([
  ["active", undefined],
  ["complete", undefined],
  ["paused", undefined],
  ["blocked", "user interrupted the turn"],
  ["blocked", "repeated assistant output"],
  ["blocked", "Lead ordered this session to stop"],
])("a goal that is %s (%s) is not told", async (status, reason) => {
  goal(status, reason);
  expect(await capLines(at(T0))).toEqual([]);
  expect(sent(world)).toEqual([]);
});

test("a core lane is told too, a waiting one as well; a ready one, an ignored pane and the lead's own pane are not", async () => {
  await at(T0).registry.write({ ...lane, closedAt: new Date(T0).toISOString() });
  goal("blocked", CAP);
  expect(await capLines(at(T0, { coreHome: core({ status: "ready" }) }))).toEqual([]);
  const coreHome = core({ status: "waiting" });
  const deps = at(T0, { coreHome });
  expect(await capLines({ ...deps, config: { ...deps.config, ignorePanes: [PANE] } })).toEqual([]);
  expect(await capLines(at(T0, { coreHome, leadPaneNow: () => PANE }))).toEqual([]);
  expect(await capLines(deps)).toEqual(told("waiting"));
  expect(sent(world)).toEqual([text("halfway", "building the parser", "waiting")]);
});

test("the quoted report and words reach the lead whatever they hold: backticks, a command substitution, terminal codes", async () => {
  new Reports(state.dir).report("fix-a", "milestone", "pushed `feat/x` with $(git push)", T0);
  writeFileSync(join(dir, `2026-01-01T10-00-00-000Z_${SESSION}.jsonl`), `${JSON.stringify({ type: "session", id: SESSION })}\n${said("run \u001b[31m`bun test`\u001b[0m\u0003 now")}`);
  goal("blocked", CAP);
  expect(await capLines(at(T0))).toEqual(told());
  expect(sent(world)).toEqual([text("pushed 'feat/x' with $ (git push)", "run 'bun test' now")]);
});

test("a report journal that cannot be read does not keep the stop from the lead", async () => {
  const reports = new Reports(state.dir);
  reports.report("fix-a", "milestone", "half", T0);
  appendFileSync(reports.path("fix-a"), '{"torn');
  goal("blocked", CAP);
  expect(await capLines(at(T0))).toEqual(told());
  expect(sent(world)).toEqual([text("읽지 못함", "building the parser")]);
  expect(await capLines(at(T0 + TICK))).toEqual([]);
});

test("a core lanes folder that cannot be listed is warned about and this registry's lanes are still checked", async () => {
  goal("blocked", CAP);
  const coreHome = join(state.dir, "broken");
  mkdirSync(coreHome);
  writeFileSync(join(coreHome, "roles.json"), JSON.stringify({ lead: LEAD }));
  writeFileSync(join(coreHome, "lanes"), "");
  const [warn, ...rest] = await capLines(at(T0, { coreHome }));
  expect(warn).toStartWith("LANE_WATCH_WARN goal cap check core lanes: ");
  expect(rest).toEqual(told());
});

test("a lane paused while the pass runs is not told", async () => {
  goal("blocked", CAP);
  const deps = at(T0);
  const run: FlowDeps["run"] = async (argv, opts) => {
    if (argv[0] === "ps") await deps.registry.write({ ...lane, status: "paused" });
    return deps.run(argv, opts);
  };
  expect(await goalCapTick({ ...deps, run })).toEqual([]);
  expect(sent(world)).toEqual([]);
});

test("a core lane that was ready for a while is not told again for the same stop", async () => {
  await at(T0).registry.write({ ...lane, closedAt: new Date(T0).toISOString() });
  goal("blocked", CAP);
  expect(await capLines(at(T0, { coreHome: core({}) }))).toEqual(told());
  writeFileSync(join(state.dir, "core", "lanes", "fix-b.json"), JSON.stringify({ key: "fix-b", cwd: "/repo", status: "working", sessionRef: { runtime: "aoe", id: PANE } }));
  expect(await capLines(at(T0 + TICK, { coreHome: core({ status: "ready" }) }))).toHaveLength(2);
  writeFileSync(join(state.dir, "core", "lanes", "fix-b.json"), JSON.stringify({ key: "fix-b", status: "done" }));
  expect(await capLines(at(T0 + 2 * TICK, { coreHome: core({}) }))).toEqual([]);
});

test("a lane paused here is not told though the core's record of its pane says working", async () => {
  goal("blocked", CAP);
  await at(T0).registry.write({ ...lane, status: "paused" });
  expect(await capLines(at(T0, { coreHome: core({}) }))).toEqual([]);
});

test("a core lane file that cannot be read is named and the other lanes are still checked", async () => {
  goal("blocked", CAP);
  const coreHome = core({ status: "done" });
  writeFileSync(join(coreHome, "lanes", "bad.json"), "{");
  const [warn, ...rest] = await capLines(at(T0, { coreHome }));
  expect(warn).toStartWith("LANE_WATCH_WARN goal cap check core lane bad.json: ");
  expect(rest).toEqual(told());
});

test("after /clear the goal of the session the pane shows now is read, not the one its command line names", async () => {
  const next = "11111111-1111-1111-1111-111111111111";
  writeFileSync(join(dir, `2026-01-01T11-00-00-000Z_${next}.jsonl`), `${JSON.stringify({ type: "session", id: next })}\n${JSON.stringify({ type: "session_info", name: "fix-a" })}\n`);
  goal("blocked", CAP);
  goal("active", undefined, 1, next);
  expect(await capLines(at(T0))).toEqual([]);
});

test("a lead that is down is told once it is back", async () => {
  goal("blocked", CAP);
  world.tmuxGone = [LEAD];
  world.tmux = [PANE];
  expect(await capLines(at(T0))).toEqual([told()[0], expect.stringMatching(/^LANE_GOAL_CAP_NOT_TOLD fix-a: /)]);
  world.tmuxGone = [];
  world.tmux = [PANE, LEAD];
  expect(await capLines(at(T0 + TICK))).toEqual(told());
  expect(await capLines(at(T0 + 2 * TICK))).toEqual([]);
  expect(sent(world)).toHaveLength(1);
});

test("another Dori on the account that reads the same core home is not told about the first one's core lanes", async () => {
  await at(T0).registry.write({ ...lane, closedAt: new Date(T0).toISOString() });
  goal("blocked", CAP);
  const coreHome = core({});
  world.tmux.push("aoe_Other_99999999");
  expect(await capLines(at(T0, { coreHome, leadPaneNow: () => "aoe_Other_99999999" }))).toEqual([]);
  expect(await capLines(at(T0, { coreHome }))).toEqual(told());
});

test("core records: an hc terminal is named hc:<id>, a lane being migrated is left out", () => {
  const panes = (record: object) => coreTargets(core(record), () => {}).map((t) => t.pane);
  expect(panes({ sessionRef: { runtime: "hc", id: "t195" } })).toEqual(["hc:t195"]);
  expect(panes({ migration: true })).toEqual([]);
});
