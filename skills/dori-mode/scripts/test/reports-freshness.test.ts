// Upstream #30 journal-driven freshness.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { appendFileSync, chmodSync, mkdirSync, readFileSync } from "node:fs";
import { freshnessTick } from "../src/freshness.ts";
import { Reports } from "../src/reports.ts";
import type { Lane } from "../src/registry.ts";
import { depsFor, fakeClock, newWorld, sent, withState } from "./fakes.ts";

const T0 = Date.parse("2026-01-01T12:00:00Z");
const MIN = 60_000;
const lane: Lane = {
  key: "report-lane",
  title: "reports",
  thread: "chat:team/1",
  pane: "w:p7",
  brief: "/b.md",
  done: "file /done.md",
  openedAt: new Date(T0).toISOString(),
  reportProtocol: "jsonl-v1",
};

let state: ReturnType<typeof withState>;
let reports: Reports;
beforeEach(() => {
  state = withState();
  reports = new Reports(state.dir);
});
afterEach(() => state.done());

test("compaction failure stalls immediately and Working resumes progress", () => {
  reports.report(lane.key, "milestone", "started", T0);
  expect(reports.observe(lane.key, "Error: compaction failed\n❯ ", T0 + MIN, 15 * MIN)?.state).toBe("stalled");
  expect(reports.observe(lane.key, "Working (2s)\n❯ ", T0 + 2 * MIN, 15 * MIN)?.state).toBe("running");
  expect(reports.read(lane.key)?.lastReport?.at).toBe(new Date(T0).toISOString());
});

test("a compaction error left above a later Working line does not keep the lane stalled", () => {
  reports.report(lane.key, "milestone", "started", T0);
  expect(reports.observe(lane.key, "Error: compaction failed\n❯ ", T0 + MIN, 15 * MIN)?.state).toBe("stalled");
  expect(reports.observe(lane.key, "Error: compaction failed\n❯ retry\nWorking (3s)\n❯ ", T0 + 2 * MIN, 15 * MIN)?.state).toBe("running");
  expect(reports.observe(lane.key, "Working (3s)\nauto-compaction failed\n❯ ", T0 + 3 * MIN, 15 * MIN)?.state).toBe("stalled");
});

test("only a stale idle prompt stalls and repeated observations do not grow the log", () => {
  reports.report(lane.key, "milestone", "started", T0);
  expect(reports.observe(lane.key, "❯ ", T0 + MIN, 15 * MIN)?.state).toBe("running");
  expect(reports.observe(lane.key, "❯ ", T0 + 16 * MIN, 15 * MIN)?.state).toBe("stalled");
  reports.observe(lane.key, "❯ ", T0 + 17 * MIN, 15 * MIN);
  expect(readFileSync(reports.path(lane.key), "utf8").trim().split("\n")).toHaveLength(2);
});

test("supervision observation resumes only on Working, not Running", () => {
  reports.report(lane.key, "milestone", "started", T0);
  expect(reports.observe(lane.key, "compaction failed\n❯ ", T0 + MIN, 15 * MIN)?.state).toBe("stalled");
  expect(reports.observe(lane.key, "Running 2m\n❯ ", T0 + 2 * MIN, 15 * MIN, false)?.state).toBe("stalled");
  expect(reports.observe(lane.key, "Working 2m\n❯ ", T0 + 3 * MIN, 15 * MIN, false)?.state).toBe("stalled");
  expect(reports.observe(lane.key, "Working 4m\n❯ ", T0 + 4 * MIN, 15 * MIN)?.state).toBe("running");
});

test.each(["blocker", "halted", "done"] as const)("pane activity cannot overwrite a declared %s state", (kind) => {
  reports.report(lane.key, kind, "paused", T0);
  const expected = reports.read(lane.key)?.state;
  reports.observe(lane.key, "Working (25m)\ncompaction failed\n❯ ", T0 + 30 * MIN, 15 * MIN);
  expect(new Reports(state.dir).read(lane.key)?.state).toBe(expected);
});

test("freshness records the newest durable report after it has scrolled off", async () => {
  const world = newWorld();
  world.screen = "Working (2m)\n❯ ";
  const deps = depsFor(world, fakeClock(T0 + 21 * MIN), state.dir);
  await deps.registry.write({ ...lane, lastNudgeAt: T0 + 20 * MIN });
  reports.report(lane.key, "milestone", "first checks green", T0);
  reports.report(lane.key, "milestone", "all checks green", T0 + MIN);
  expect(await freshnessTick(deps, "/home/test")).toEqual([]);
  expect((await deps.registry.read(lane.key))?.lastReport).toBe("[REPORT] report-lane | milestone | all checks green");
});

test("new report time suppresses nudges even when registry lastReplyAt is old", async () => {
  const world = newWorld();
  const deps = depsFor(world, fakeClock(T0 + 30 * MIN), state.dir);
  await deps.registry.write(lane);
  reports.report(lane.key, "milestone", "just completed step", T0 + 29 * MIN);
  expect(await freshnessTick(deps, "/home/test")).toEqual([]);
  expect(sent(world).filter((text) => text.includes("[LEAD] your work thread"))).toEqual([]);
});

test("a stalled structured lane with no report alerts once without a nudge or NO-REPORT", async () => {
  const world = newWorld();
  const deps = depsFor(world, fakeClock(T0 + 21 * MIN), state.dir);
  await deps.registry.write(lane);
  reports.append({ type: "activity", key: lane.key, at: new Date(T0).toISOString(), state: "running", text: "lane launched" });
  expect((await freshnessTick(deps, "/home/test")).map((act) => act.kind)).toEqual(["stalled"]);
  expect(await freshnessTick(deps, "/home/test")).toEqual([]);
  expect(sent(world)).toEqual([]);
});

// GongDori's e7-e2e-plan-exec, 2026-11-18 07:23-07:31Z: STALLED every two minutes while it waited at its prompt on a child task
test("a lane at its prompt waiting on a child task or a dori heavy run is not stalled; a bare idle prompt still is", async () => {
  const world = newWorld();
  const deps = depsFor(world, fakeClock(T0 + 21 * MIN), state.dir);
  await deps.registry.write({ ...lane, thread: "none" });
  reports.report(lane.key, "milestone", "started", T0);
  world.screen = "❯ \n  ◆ e7-e2e-plan-exec · 1 task on duty";
  // a quiet lane is still nudged to report, as any running one; only the lead's STALLED alert is gone
  expect((await freshnessTick(deps, "/home/test")).map((act) => act.kind)).toEqual(["nudged"]);
  // the herdr pane's shell (pid 4000) runs the lane's dori heavy job
  world.screen = "❯ ";
  world.ps = "4000 1 bash\n4002 4000 bun /home/u/.bun/bin/dori heavy fullcpu2 --kind cpu --local -- bash ./run.sh";
  expect((await freshnessTick(deps, "/home/test")).map((act) => act.kind)).not.toContain("stalled");
  // the same words in the transcript above the prompt are history, not the status line
  world.screen = "the child said: 1 task on duty\n❯ ";
  world.ps = "4000 1 bash";
  expect((await freshnessTick(deps, "/home/test")).map((act) => act.kind)).toEqual(["stalled"]);
  expect(new Reports(state.dir).read(lane.key)?.lastEvent.text).toBe("idle prompt without Working or a fresh report");
});

test("a stalled lane that starts waiting on work it handed off runs again", () => {
  reports.report(lane.key, "milestone", "started", T0);
  expect(reports.observe(lane.key, "❯ ", T0 + 16 * MIN, 15 * MIN)?.state).toBe("stalled");
  const now = reports.observe(lane.key, "❯ ", T0 + 18 * MIN, 15 * MIN, true, "task:st_0e2e");
  expect([now?.state, now?.lastEvent.text]).toEqual(["running", "waiting on task:st_0e2e"]);
  expect(reports.observe(lane.key, "❯ ", T0 + 20 * MIN, 15 * MIN, true, "task:st_0e2e")?.lastEvent.at).toBe(new Date(T0 + 18 * MIN).toISOString());
});

test.each(["blocker", "halted", "done", "question"] as const)("freshness records a %s report without nudging the lane", async (kind) => {
  const world = newWorld();
  const deps = depsFor(world, fakeClock(T0 + 30 * MIN), state.dir);
  await deps.registry.write(lane);
  reports.report(lane.key, kind, "needs the owner", T0);
  expect(await freshnessTick(deps, "/home/test")).toEqual([]);
  expect((await deps.registry.read(lane.key))?.lastReport).toBe(`[REPORT] report-lane | ${kind} | needs the owner`);
  expect(sent(world).filter((text) => text.includes("[LEAD] your work thread"))).toEqual([]);
});

test("an adopted lane ignores a journal record and keeps the screen path", async () => {
  const world = newWorld();
  const deps = depsFor(world, fakeClock(T0 + 30 * MIN), state.dir);
  const { reportProtocol: _, ...adopted } = lane;
  await deps.registry.write(adopted);
  reports.report(lane.key, "blocker", "waiting on review", T0);
  expect((await freshnessTick(deps, "/home/test")).map((act) => act.kind)).toEqual(["nudged", "no-report"]);
  expect(sent(world).join("\n")).not.toContain("waiting on review");
});

test("structured lanes never fall back to unrelated pane report text", async () => {
  const world = newWorld();
  world.screen = `[REPORT] ${lane.key} | done | example, not durable`;
  const deps = depsFor(world, fakeClock(T0 + 30 * MIN), state.dir);
  await deps.registry.write({ ...lane, lastNudgeAt: T0 + 29 * MIN });
  expect((await freshnessTick(deps, "/home/test")).map((act) => act.kind)).toEqual(["no-report"]);
  expect(sent(world)).toEqual([]);
});

test("one corrupt journal is reported once and does not stop another lane", async () => {
  const world = newWorld();
  world.screen = "Working (1m)\n❯ ";
  const deps = depsFor(world, fakeClock(T0 + 30 * MIN), state.dir);
  await deps.registry.write({ ...lane, key: "bad-lane", pane: "w:p8" });
  await deps.registry.write(lane);
  reports.report("bad-lane", "milestone", "first", T0);
  appendFileSync(reports.path("bad-lane"), "{partial\n");
  reports.report(lane.key, "milestone", "started", T0);
  const first = await freshnessTick(deps, "/home/test");
  expect(first.map((act) => `${act.kind} ${act.lane}`).sort()).toEqual(["journal-error bad-lane", `nudged ${lane.key}`]);
  expect(first.find((act) => act.kind === "journal-error")?.detail).toContain("reports.jsonl:2:");
  expect((await freshnessTick(deps, "/home/test")).map((act) => act.kind)).toEqual([]);
});

test("a journal directory is a lane-scoped I/O error and the second lane still reports", async () => {
  const world = newWorld();
  world.screen = "Working (1m)\n❯ ";
  const deps = depsFor(world, fakeClock(T0 + 30 * MIN), state.dir);
  await deps.registry.write({ ...lane, key: "bad-lane", pane: "w:p8" });
  await deps.registry.write(lane);
  mkdirSync(reports.path("bad-lane"), { recursive: true });
  reports.report(lane.key, "milestone", "started", T0);
  const acts = await freshnessTick(deps, "/home/test");
  expect(acts.map((act) => `${act.kind} ${act.lane}`).sort()).toEqual(["journal-error bad-lane", `nudged ${lane.key}`]);
  expect((await deps.registry.read(lane.key))?.lastReport).toBe("[REPORT] report-lane | milestone | started");
  expect(acts.find((act) => act.kind === "journal-error")?.detail).toContain("EISDIR");
});

test("a readable nonwritable journal is a lane-scoped append error and the second lane continues", async () => {
  const world = newWorld();
  world.screen = "❯ ";
  const deps = depsFor(world, fakeClock(T0 + 30 * MIN), state.dir);
  await deps.registry.write({ ...lane, key: "bad-lane", pane: "w:p8" });
  await deps.registry.write(lane);
  reports.report("bad-lane", "milestone", "first", T0);
  chmodSync(reports.path("bad-lane"), 0o400);
  reports.report(lane.key, "milestone", "started", T0);
  const acts = await freshnessTick(deps, "/home/test");
  expect(acts.map((act) => `${act.kind} ${act.lane}`).sort()).toEqual(["journal-error bad-lane", `stalled ${lane.key}`]);
  expect(acts.find((act) => act.kind === "journal-error")?.detail).toContain("EACCES");
});
