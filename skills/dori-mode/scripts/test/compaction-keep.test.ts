import { afterEach, beforeEach, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { keepTick, laneSessionFile } from "../src/compaction-keep.ts";
import { freshnessTick } from "../src/freshness.ts";
import { Reports } from "../src/reports.ts";
import type { Lane } from "../src/registry.ts";
import { sessionDirFor } from "../src/session-id.ts";
import { depsFor, fakeClock, newWorld, sent, withState, type World } from "./fakes.ts";

const T0 = Date.parse("2026-11-07T14:00:00.000Z");
let state: ReturnType<typeof withState>;
let world: World;
beforeEach(() => {
  state = withState();
  world = newWorld();
});
afterEach(() => state.done());

const deps = (ms: number) => depsFor(world, fakeClock(ms), state.dir, { sessionsDir: join(state.dir, "sessions") });

const lane = (brief: string, extra: Partial<Lane> = {}): Lane => ({ key: "keep-lane", title: "keep", thread: "none", pane: "w:p7", brief, done: "file /tmp/ok", goal: "형 원문 그대로", cwd: "/w", session: "sid", openedAt: new Date(T0).toISOString(), lastReplyAt: T0, ...extra });

const log = (): string => {
  const dir = sessionDirFor(join(state.dir, "sessions"), "/w");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "2026-11-07T14-00-00-000Z_sid.jsonl");
  writeFileSync(file, "");
  return file;
};
const turn = (k: number) => `${JSON.stringify({ type: "message", message: { role: "assistant", usage: { input: 2, cacheRead: k * 1000, cacheWrite: 0, output: 10 } } })}\n`;
const compaction = (summary: string, schema = "senpi.compaction.summary.v1") => `${JSON.stringify({ type: "compaction", summary, details: { schema } })}\n`;

test("a compaction whose summary lost the brief path re-anchors the lane once with its goal, Done and the owner's words; one that kept it does not", async () => {
  // Given a working lane whose session log the sweep has read once
  const brief = join(state.dir, "brief.md");
  writeFileSync(brief, "ulw\n\n[목표] 압축 뒤에도 과제를 잃지 않게 한다.\n");
  const file = log();
  appendFileSync(file, turn(100));
  await deps(T0).registry.write(lane(brief));
  world.screens["w:p7"] = "❯ ";
  expect(await keepTick(deps(T0), lane(brief))).toEqual([]);
  // When omo's deterministic fallback compacts it
  appendFileSync(file, compaction("[Deterministic compaction recovery checkpoint]", "senpi.compaction.deterministic-fallback.v1"));
  const first = await keepTick(deps(T0 + 60_000), (await deps(T0).registry.read("keep-lane"))!);
  // Then the lane is told once, with the anchor
  expect(first.map((a) => a.kind)).toEqual(["reanchored"]);
  expect(sent(world)).toHaveLength(1);
  expect(sent(world)[0]).toContain(`re-read the brief at ${brief}`);
  expect(sent(world)[0]).toContain("[목표] 압축 뒤에도 과제를 잃지 않게 한다.");
  expect(sent(world)[0]).toContain("Done = file /tmp/ok");
  expect(sent(world)[0]).toContain(`your reports so far at ${join(state.dir, "lanes", "keep-lane", "reports.jsonl")}`);
  expect(sent(world)[0]).toContain(`Owner's words: "형 원문 그대로"`);
  expect(await keepTick(deps(T0 + 120_000), (await deps(T0).registry.read("keep-lane"))!)).toEqual([]);
  // And a generated summary that kept the brief path is left alone
  appendFileSync(file, compaction(`## 1. User Requests (Verbatim)\n- "Read and execute the lane brief at ${brief} in full."`));
  expect(await keepTick(deps(T0 + 180_000), (await deps(T0).registry.read("keep-lane"))!)).toEqual([]);
  expect(sent(world)).toHaveLength(1);
});

test("a re-anchor that did not reach the pane is tried again on the next sweep, and a draft in the input box is never sent", async () => {
  const brief = join(state.dir, "brief.md");
  writeFileSync(brief, "[목표] x\n");
  const file = log();
  await deps(T0).registry.write(lane(brief, { compactionsSeen: 0 }));
  const read = async () => (await deps(T0).registry.read("keep-lane"))!;
  appendFileSync(file, compaction("[Deterministic compaction recovery checkpoint]", "senpi.compaction.deterministic-fallback.v1"));
  // Given an agent that shows no input box: the text does not arrive
  world.screens["w:p7"] = "omo has stopped\n$ ";
  expect((await keepTick(deps(T0), await read())).map((a) => a.kind)).toEqual(["reanchor-failed"]);
  expect((await read()).compactionsSeen).toBe(0);
  // When the owner left a draft in the box, nothing is typed
  world.screens["w:p7"] = "❯ half-typed note to the lane";
  const before = sent(world).length;
  expect(await keepTick(deps(T0), await read())).toEqual([]);
  expect(sent(world)).toHaveLength(before);
  // Then the next sweep with an empty box delivers it once
  world.screens["w:p7"] = "❯ ";
  expect((await keepTick(deps(T0), await read())).map((a) => a.kind)).toEqual(["reanchored"]);
  expect((await read()).compactionsSeen).toBe(1);
  expect(await keepTick(deps(T0), await read())).toEqual([]);
});

test("a lane told not-done keeps both: freshness re-anchors it after a compaction that lost its brief", async () => {
  const brief = join(state.dir, "brief.md");
  writeFileSync(brief, "[목표] x\n");
  const file = log();
  const d = deps(T0);
  await d.registry.write(lane(brief, { status: "not-done", compactionsSeen: 0 }));
  world.screens["w:p7"] = "❯ ";
  appendFileSync(file, compaction("[Deterministic compaction recovery checkpoint]", "senpi.compaction.deterministic-fallback.v1"));
  expect((await freshnessTick(d, "/home/test")).map((a) => a.kind)).toContain("reanchored");
  expect(sent(world).some((t) => t.includes(`re-read the brief at ${brief}`))).toBe(true);
});

test("a stalled structured lane still gets compaction recovery without a nudge", async () => {
  const brief = join(state.dir, "brief.md");
  writeFileSync(brief, "[목표] x\n");
  const file = log();
  const d = deps(T0 + 21 * 60_000);
  await d.registry.write(lane(brief, { reportProtocol: "jsonl-v1", compactionsSeen: 0 }));
  new Reports(state.dir).report("keep-lane", "milestone", "started", T0);
  world.screens["w:p7"] = "❯ ";
  appendFileSync(file, compaction("[Deterministic compaction recovery checkpoint]", "senpi.compaction.deterministic-fallback.v1"));
  const acts = await freshnessTick(d, "/home/test");
  expect(acts.map((a) => a.kind)).toContain("stalled");
  expect(acts.map((a) => a.kind)).toContain("reanchored");
  expect(acts.filter((a) => a.kind === "nudged" || a.kind === "nudge-failed")).toEqual([]);
});

test("a lane whose cwd is a symlink can resolve its session under the real path", () => {
  const real = join(state.dir, "real-w");
  const link = join(state.dir, "link-w");
  mkdirSync(real, { recursive: true });
  symlinkSync(real, link);
  const sessions = join(state.dir, "sessions");
  const at = (cwd: string, id: string, text: string) => {
    const dir = sessionDirFor(sessions, cwd);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `2026-11-07T14-00-00-000Z_${id}.jsonl`), text);
  };
  at(real, "new", turn(100) + turn(200));
  expect(laneSessionFile(sessions, link, "new")).toContain("real-w");
});

test("an adopted lane whose recorded cwd is not its session's directory is still found by its exact session id", async () => {
  const brief = join(state.dir, "brief.md");
  writeFileSync(brief, "[목표] x\n");
  const dir = sessionDirFor(join(state.dir, "sessions"), "/elsewhere/really");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "2026-11-07T14-00-00-000Z_sid.jsonl"), compaction("[Deterministic compaction recovery checkpoint]", "senpi.compaction.deterministic-fallback.v1"));
  await deps(T0).registry.write(lane(brief, { cwd: "/w", compactionsSeen: 0 }));
  world.screens["w:p7"] = "❯ ";
  expect((await keepTick(deps(T0), (await deps(T0).registry.read("keep-lane"))!)).map((a) => a.kind)).toEqual(["reanchored"]);
});
