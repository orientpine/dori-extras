import { afterEach, beforeEach, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, readFileSync, watch, writeFileSync } from "node:fs";
import { join } from "node:path";
import { claimDone, closeLane, watchTick } from "../src/done-flow.ts";
import { lockWaits, withLaneLifecycle } from "../src/lane-lifecycle.ts";
import { type Lane, statusOf } from "../src/registry.ts";
import { sessionDirFor } from "../src/session-id.ts";
import { depsFor, fakeClock, newWorld, withState, type World } from "./fakes.ts";

// dori close of a lane still writing its last answer after its done claim (dori-superagent #298, read only): 44 of 68
// claimed closes on our accounts in 7 days cut that answer off (stopReason "aborted"). The close waits for the turn to end.

const T0 = Date.parse("2026-01-01T12:00:00.000Z");
const SESSION = "0b4c9f2e-1111-4222-8333-944455556666";
const lane: Lane = { key: "talk-lane", title: "talk", thread: "none", pane: "w:p1", brief: "/briefs/talk.md", done: "merged acme/app#1", cwd: "/repo", session: SESSION, openedAt: new Date(T0 - 3_600_000).toISOString() };

let state: ReturnType<typeof withState>;
let world: World;
let log: string;
const deps = (ms = T0) => depsFor(world, fakeClock(ms), state.dir, { sessionsDir: join(state.dir, "sessions") });
const closedVia = () => world.calls.filter((c) => c[0] === "herdr" && (c[1] === "pane" || c[1] === "tab") && c[2] === "close");
const entry = (message: Record<string, unknown>, at = Date.now()) => `${JSON.stringify({ type: "message", timestamp: new Date(at).toISOString(), message })}\n`;
const toolUse = entry({ role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", name: "eval" }] });
const toolResult = entry({ role: "toolResult", content: [{ type: "text", text: "claim 0 LANE_DONE_CLAIMED" }] });
const said = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Done: merged, report written." }] };
const answer = entry(said);
// an answer given two minutes ago: the lane has been quiet since
const oldAnswer = () => entry(said, Date.now() - 120_000);
// what senpi's stop hook injects right after an answer (todo owed, goal continuation): it starts the next turn
const followUp = `${JSON.stringify({ type: "custom_message", customType: "senpi.todo-owed", timestamp: new Date().toISOString(), content: "todo owed" })}\n`;
const QUIET = 200;

// resolves once the watch log holds a line matching re (subscribed before the close starts; bounded)
const logLine = (re: RegExp, ms = 5_000): Promise<string> => {
  const file = deps().config.watchLog;
  if (!existsSync(file)) writeFileSync(file, "");
  return new Promise((resolve, reject) => {
    const hit = () => readFileSync(file, "utf8").split("\n").find((l) => re.test(l));
    const w = watch(file, () => {
      const line = hit();
      if (line) finish(() => resolve(line));
    });
    const timer = setTimeout(() => finish(() => reject(new Error(`no watch-log line ${re} in ${ms} ms`))), ms);
    const finish = (f: () => void) => { w.close(); clearTimeout(timer); f(); };
    const line = hit();
    if (line) finish(() => resolve(line));
  });
};

beforeEach(async () => {
  state = withState();
  world = newWorld();
  const dir = sessionDirFor(join(state.dir, "sessions"), "/repo");
  mkdirSync(dir, { recursive: true });
  log = join(dir, `2026-01-01T11-00-00-000Z_${SESSION}.jsonl`);
  writeFileSync(log, `${JSON.stringify({ type: "session", id: SESSION })}\n${toolUse}${toolResult}`);
  await deps().registry.write(lane);
});
afterEach(() => state.done());

test("a close while the lane's turn runs waits for its answer and closes the lane after it", async () => {
  const waiting = logLine(/CLOSE_WAIT_LANE talk-lane/);
  const closing = closeLane(deps(), lane, "closed by the lead", undefined, [], { quietMs: QUIET });
  await waiting;
  expect(closedVia()).toHaveLength(0);
  appendFileSync(log, answer);
  const r = await closing;
  expect(r.closed).toBe(true);
  expect(r.lines).toContainEqual(expect.stringMatching(/^CLOSE_WAITED talk-lane \d+ s: its turn ended$/));
  expect(closedVia()).toHaveLength(1);
  expect(statusOf((await deps().registry.read(lane.key))!)).toBe("closed");
});

test("a lane still busy at the bound is not closed: CLOSE_WAITING_LANE, nothing changed; --force cuts it", async () => {
  const r = await closeLane(deps(), lane, "closed by the lead", undefined, [], { waitMs: 300 });
  expect(r.closed).toBe(false);
  expect(r.lines.at(-1)).toMatch(/^CLOSE_WAITING_LANE talk-lane: it is writing its answer after \d+ s; nothing was closed\..*--force/);
  expect(closedVia()).toHaveLength(0);
  expect(statusOf((await deps().registry.read(lane.key))!)).toBe("working");
  const forced = await closeLane(deps(), lane, "closed by the lead", undefined, [], { force: true });
  expect(forced.closed).toBe(true);
  expect(closedVia()).toHaveLength(1);
});

test("a follow-up injected right after the answer is a new turn: the close waits for that one too", async () => {
  appendFileSync(log, answer);
  const waiting = logLine(/CLOSE_WAIT_LANE talk-lane/);
  const closing = closeLane(deps(), lane, "closed by the lead", undefined, [], { quietMs: 60_000, waitMs: 60_000 });
  await waiting;
  appendFileSync(log, followUp);
  const busy = logLine(/CLOSE_WAIT_BUSY talk-lane: a follow-up was injected \(senpi.todo-owed\)/);
  await busy;
  expect(closedVia()).toHaveLength(0);
  appendFileSync(log, oldAnswer());
  const r = await closing;
  expect(r.closed).toBe(true);
  expect(closedVia()).toHaveLength(1);
});

test("a lane whose turn already ended closes at once", async () => {
  appendFileSync(log, oldAnswer());
  const r = await closeLane(deps(), lane, "closed by the lead", undefined, [], { waitMs: 60_000 });
  expect(r.closed).toBe(true);
  expect(r.lines.some((l) => l.startsWith("CLOSE_WAITED "))).toBe(false);
});

test("a lane with no session log and a running turn on its screen is refused at once", async () => {
  world.screen = "── • Working (4s • esc to interrupt) ──\n❯ \n────────";
  const r = await closeLane(deps(), { ...lane, session: undefined }, "closed by the lead");
  expect(r.closed).toBe(false);
  expect(r.lines.at(-1)).toMatch(/^CLOSE_WAITING_LANE talk-lane: its screen shows a running turn/);
});

// runs act once, at the first gh pr call of the deps (the Done check): the moment between a check and the close's wait
const atDoneCheck = (d: ReturnType<typeof deps>, act: () => void | Promise<void>): ReturnType<typeof deps> => {
  let done = false;
  return { ...d, run: async (argv, opts) => {
    if (!done && argv[0] === "gh" && argv[1] === "pr") { done = true; await act(); }
    return d.run(argv, opts);
  } };
};

test("a follow-up injected while the watcher checks a claimed lane defers the close to the next pass, the claim kept", async () => {
  await claimDone(deps(), lane, "merged acme/app#1");
  appendFileSync(log, oldAnswer());
  await watchTick(deps(T0 + 60_000));
  const out = await watchTick(atDoneCheck(deps(T0 + 6 * 60_000), () => appendFileSync(log, followUp)));
  expect(out.at(-1)).toStartWith("CLOSE_WAITING_LANE talk-lane");
  const kept = (await deps().registry.read(lane.key))!;
  expect(statusOf(kept)).toBe("done-claimed");
  expect(kept.objection).toBeUndefined();
  expect(world.calls.some((c) => c.join(" ").includes("[LEAD] not done:"))).toBe(false);
  expect(closedVia()).toHaveLength(0);
  appendFileSync(log, oldAnswer());
  expect((await watchTick(deps(T0 + 7 * 60_000))).at(-1)).toStartWith("LANE_CLOSED talk-lane");
});

test("a revive that gives the lane a new busy pane while the close runs is waited for before that pane closes", async () => {
  appendFileSync(log, oldAnswer());
  const revived = "1c5d0a3f-2222-4333-8444-a55566667777";
  const fresh = join(sessionDirFor(join(state.dir, "sessions"), "/repo"), `2026-01-01T11-30-00-000Z_${revived}.jsonl`);
  const d = atDoneCheck(deps(), async () => {
    writeFileSync(fresh, `${JSON.stringify({ type: "session", id: revived })}\n${toolUse}`);
    await deps().registry.write({ ...lane, pane: "w:p2", session: revived });
  });
  const waiting = logLine(/CLOSE_WAIT_LANE talk-lane/);
  const closing = closeLane(d, lane, "closed by the lead", undefined, [], { quietMs: QUIET });
  await waiting;
  expect(closedVia()).toHaveLength(0);
  appendFileSync(fresh, answer);
  const r = await closing;
  expect(r.closed).toBe(true);
  expect(closedVia().length).toBeGreaterThan(0);
});

test("a revive that types its prompt while the close waits for the lane's lock is waited for", async () => {
  appendFileSync(log, oldAnswer());
  const d = deps();
  let written!: () => void;
  const published = new Promise<void>((r) => (written = r));
  const blocked = new Promise<void>((r) => lockWaits.addEventListener("wait", () => r(), { once: true }));
  // the revive's section: the new pane written, then (the close now waits for the lock) its prompt typed
  const revive = withLaneLifecycle(d, lane.key, async () => {
    await d.registry.write({ ...lane, pane: "w:p2" });
    written();
    await blocked;
    appendFileSync(log, entry({ role: "user", content: [{ type: "text", text: "[DORI] you were revived, carry on" }] }));
  });
  await published;
  const waiting = logLine(/CLOSE_WAIT_LANE talk-lane/);
  const closing = closeLane(d, lane, "closed by the lead", undefined, [], { quietMs: QUIET });
  await revive;
  await waiting;
  expect(closedVia()).toHaveLength(0);
  appendFileSync(log, answer);
  const r = await closing;
  expect(r.closed).toBe(true);
});

// After /new the new conversation answers unnamed: only the pane's busy mark shows it (qa-drift.log, review 3 of #542).
test("a lane whose agent moved to another conversation in its pane (/new) is waited for while its screen shows the turn, and closes once it ended", async () => {
  appendFileSync(log, oldAnswer());
  const nowLog = join(sessionDirFor(join(state.dir, "sessions"), "/repo"), "2026-01-01T11-45-00-000Z_2d6e1b40-3333-4444-8555-b66677778888.jsonl");
  writeFileSync(nowLog, `${JSON.stringify({ type: "session", id: "2d6e1b40-3333-4444-8555-b66677778888" })}\n`);
  world.screens[lane.pane!] = "⠋ Working... (esc to interrupt)\n────────\n❯ \n────────";
  const waiting = logLine(/CLOSE_WAIT_LANE talk-lane/);
  const closing = closeLane(deps(), lane, "closed by the lead", undefined, [], { quietMs: QUIET });
  await waiting;
  expect(closedVia()).toHaveLength(0);
  world.screens[lane.pane!] = "────────\n❯ \n────────";
  appendFileSync(nowLog, answer);
  const r = await closing;
  expect(r.closed).toBe(true);
  expect(closedVia()).toHaveLength(1);
});

test("a Done line replaced while the close waits is read again: a signal no longer live refuses the close, the new line kept", async () => {
  const d = deps();
  const waiting = logLine(/CLOSE_WAIT_LANE talk-lane/);
  const closing = closeLane(d, lane, "closed by the lead", undefined, [], { quietMs: QUIET });
  await waiting;
  const done = "file /definitely/missing/close-wait-REPORT.md";
  await d.registry.write({ ...lane, done });
  appendFileSync(log, answer);
  const r = await closing;
  expect(r.closed).toBe(false);
  expect(r.lines.at(-1)).toBe("REFUSED talk-lane: a Done signal is not live");
  expect(closedVia()).toHaveLength(0);
  const now = (await deps().registry.read(lane.key))!;
  expect(statusOf(now)).toBe("working");
  expect(now.done).toBe(done);
});

test("the usage of a turn the last wait waited for is in the lane's cost", async () => {
  appendFileSync(log, oldAnswer());
  const d = deps();
  let reads = 0;
  // the last wait reads the record first: a turn that uses 500 tokens runs and ends right then
  const registry = new Proxy(d.registry, { get: (t, p) => p === "read" ? async (key: string) => { if (reads++ === 0) appendFileSync(log, entry({ ...said, usage: { totalTokens: 500 } })); return t.read(key); } : (Reflect.get(t, p) as unknown) instanceof Function ? (Reflect.get(t, p) as (...a: unknown[]) => unknown).bind(t) : Reflect.get(t, p) });
  const r = await closeLane({ ...d, registry }, lane, "closed by the lead", undefined, [], { quietMs: QUIET });
  expect(r.closed).toBe(true);
  expect(r.lines).toContainEqual(expect.stringMatching(/^COST talk-lane tokens=500 /));
});

// A normal close never cuts a turn begun right as its last wait reads the record (the challenge after review 3 of #542).
test("a turn begun after the first wait and still running at the last bound refuses the close: no summary posted, nothing closed", async () => {
  appendFileSync(log, oldAnswer());
  const d = deps();
  const threaded: Lane = { ...lane, thread: "discord:1566844859174756462" };
  await d.registry.write(threaded);
  let reads = 0;
  const posts: string[] = [];
  const registry = new Proxy(d.registry, { get: (t, p) => p === "read" ? async (key: string) => { if (reads++ === 0) appendFileSync(log, toolUse); return t.read(key); } : (Reflect.get(t, p) as unknown) instanceof Function ? (Reflect.get(t, p) as (...a: unknown[]) => unknown).bind(t) : Reflect.get(t, p) });
  const r = await closeLane({ ...d, registry, postInThread: async (_thread, text) => void posts.push(text), markThreadDone: async () => {} }, threaded, "closed by the lead", undefined, [], { quietMs: QUIET, lastWaitMs: 300 });
  expect(r.closed).toBe(false);
  expect(r.lines.at(-1)).toMatch(/^CLOSE_WAITING_LANE talk-lane: its last tool call has not been answered yet after \d+ s; nothing was closed/);
  expect(posts).toEqual([]);
  expect(closedVia()).toHaveLength(0);
  expect(statusOf((await deps().registry.read(lane.key))!)).toBe("working");
});

test("the watcher does not settle a claimed lane while its turn runs, and does once it ended", async () => {
  await claimDone(deps(), lane, "merged acme/app#1");
  await watchTick(deps(T0 + 60_000));
  expect(await watchTick(deps(T0 + 6 * 60_000))).toEqual([]);
  expect(statusOf((await deps().registry.read(lane.key))!)).toBe("done-claimed");
  expect(closedVia()).toHaveLength(0);
  appendFileSync(log, oldAnswer());
  expect((await watchTick(deps(T0 + 7 * 60_000))).at(-1)).toStartWith("LANE_CLOSED talk-lane");
});
