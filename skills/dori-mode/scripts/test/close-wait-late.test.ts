import { afterEach, beforeEach, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, readFileSync, watch, writeFileSync } from "node:fs";
import { join } from "node:path";
import { claimDone, closeLane, watchTick } from "../src/done-flow.ts";
import { type Lane, statusOf } from "../src/registry.ts";
import { sessionDirFor } from "../src/session-id.ts";
import { depsFor, fakeClock, newWorld, withState, type World } from "./fakes.ts";

// What happens between the close's last wait and its teardown (reviews 4 and 5 of #542): a turn begun during the Done
// check is not cut, what the close read before the lock (the thread, its holders) is read again, the revived pane is
// closed first, a conversation the screen alone shows is waited for by its screen's quiet, and the watcher waits short.

const T0 = Date.parse("2026-01-01T12:00:00.000Z");
const SESSION = "0b4c9f2e-1111-4222-8333-944455556666";
const THREAD = "discord:1566844859174756462";
const lane: Lane = { key: "talk-lane", title: "talk", thread: THREAD, pane: "w:p1", brief: "/briefs/talk.md", done: "merged acme/app#1", cwd: "/repo", session: SESSION, openedAt: new Date(T0 - 3_600_000).toISOString() };

let state: ReturnType<typeof withState>;
let world: World;
let log: string;
const deps = (ms = T0) => depsFor(world, fakeClock(ms), state.dir, { sessionsDir: join(state.dir, "sessions") });
const closedVia = () => world.calls.filter((c) => c[0] === "herdr" && (c[1] === "pane" || c[1] === "tab") && c[2] === "close");
const entry = (message: Record<string, unknown>, at = Date.now()) => `${JSON.stringify({ type: "message", timestamp: new Date(at).toISOString(), message })}\n`;
const toolUse = entry({ role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", name: "eval" }] });
const answerAt = (at = Date.now()) => entry({ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Done." }] }, at);
const oldAnswer = () => answerAt(Date.now() - 120_000);
const followUp = () => `${JSON.stringify({ type: "custom_message", customType: "senpi.todo-owed", timestamp: new Date().toISOString(), content: "todo owed" })}\n`;
const BUSY = "⠋ Working... (esc to interrupt)\n────────\n❯ \n────────";
const IDLE = "────────\n❯ \n────────";
const QUIET = 200;
// the registry of d, with act run once at the read that matches nth (counted from 0)
const onRead = (d: ReturnType<typeof deps>, nth: number, act: () => void | Promise<void>): ReturnType<typeof deps>["registry"] => {
  let reads = 0;
  return new Proxy(d.registry, { get: (t, p) => p === "read" ? async (key: string) => { if (reads++ === nth) await act(); return t.read(key); } : (Reflect.get(t, p) as unknown) instanceof Function ? (Reflect.get(t, p) as (...a: unknown[]) => unknown).bind(t) : Reflect.get(t, p) });
};
// resolves once the watch log holds a line matching re (subscribed before the act that writes it; bounded)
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
  writeFileSync(log, `${JSON.stringify({ type: "session", id: SESSION })}\n${oldAnswer()}`);
  await deps().registry.write(lane);
});
afterEach(() => state.done());

test("a turn begun during the Done check under the lock is not cut: CLOSE_WAITING_LANE, nothing posted", async () => {
  const posts: string[] = [];
  const d = deps();
  // the last wait reads the record first: the Done line changes right then, so the close checks it again under the lock
  const registry = onRead(d, 0, () => d.registry.write({ ...lane, done: "merged acme/app#2" }));
  const run: typeof d.run = async (argv, opts) => {
    if (argv[0] === "gh" && argv.includes("2")) appendFileSync(log, toolUse);
    return d.run(argv, opts);
  };
  const r = await closeLane({ ...d, run, registry, postInThread: async (_thread, text) => void posts.push(text), markThreadDone: async () => {} }, lane, "closed by the lead", undefined, [], { quietMs: QUIET, lastWaitMs: 300 });
  expect(r.closed).toBe(false);
  expect(r.lines.at(-1)).toMatch(/^CLOSE_WAITING_LANE talk-lane: its last tool call has not been answered yet; nothing was closed/);
  expect(posts).toEqual([]);
  expect(closedVia()).toHaveLength(0);
});

test("a lane that joins the thread while the close waits keeps the thread open: nothing posted, the thread not marked done", async () => {
  const posts: string[] = [];
  let marked = 0;
  const d = deps();
  // the close's last wait reads the record first: another lane opens on the same thread right then
  const registry = onRead(d, 0, () => d.registry.write({ ...lane, key: "other-lane", pane: "w:p9", session: undefined }));
  const r = await closeLane({ ...d, registry, postInThread: async (_thread, text) => void posts.push(text), markThreadDone: async () => void marked++ }, lane, "closed by the lead", undefined, [], { quietMs: QUIET, lastWaitMs: 300 });
  expect(r.closed).toBe(true);
  expect(marked).toBe(0);
  expect(posts).toEqual([]);
});

test("a thread changed while the close waits refuses the close: nothing posted in either thread, nothing closed", async () => {
  const posts: string[] = [];
  const d = deps();
  // the record is read before the last wait, then under the lock: the thread changes between the two
  const registry = onRead(d, 1, () => d.registry.write({ ...lane, thread: "discord:1566844859174756999" }));
  const r = await closeLane({ ...d, registry, postInThread: async (_thread, text) => void posts.push(text), markThreadDone: async () => {} }, lane, "closed by the lead", undefined, [], { quietMs: QUIET, lastWaitMs: 300 });
  expect(r.closed).toBe(false);
  expect(r.lines.at(-1)).toMatch(/^CLOSE_THREAD_CHANGED talk-lane: /);
  expect(posts).toEqual([]);
  expect(closedVia()).toHaveLength(0);
});

test.each([["while the summary is written", false], ["alongside a revive's move", true]])("a set-thread %s refuses the close: nothing posted in either thread, nothing closed", async (_when, moved) => {
  const posts: string[] = [];
  const d = deps();
  // the summary was made for the old thread; the close's last wait reads the record first, and the thread changed by then
  const registry = onRead(d, 0, () => d.registry.write({ ...lane, thread: "discord:1566844859174756999", ...(moved ? { pane: "w:p2" } : {}) }));
  const r = await closeLane({ ...d, registry, postInThread: async (_thread, text) => void posts.push(text), markThreadDone: async () => {} }, lane, "closed by the lead", undefined, [], { quietMs: QUIET, lastWaitMs: 300 });
  expect(r.lines.at(-1)).toMatch(/^CLOSE_THREAD_CHANGED talk-lane: /);
  expect(posts).toEqual([]);
  expect(closedVia()).toHaveLength(0);
});

test("a lane a revive moved is closed at its new pane first, before the old pane and its worktrees", async () => {
  const d = deps();
  const session = "1c5d0a3f-2222-4333-8444-a55566667777";
  writeFileSync(join(sessionDirFor(join(state.dir, "sessions"), "/repo"), `2026-01-01T11-30-00-000Z_${session}.jsonl`), `${JSON.stringify({ type: "session", id: session })}\n${oldAnswer()}`);
  const registry = onRead(d, 0, () => d.registry.write({ ...lane, thread: "none", pane: "w:p2", session }));
  const r = await closeLane({ ...d, registry }, { ...lane, thread: "none" }, "closed by the lead", undefined, [], { quietMs: QUIET, lastWaitMs: 300 });
  expect(r.closed).toBe(true);
  const at = (p: (c: readonly string[]) => boolean) => world.calls.findIndex(p);
  const revived = at((c) => c[0] === "herdr" && c.includes("close") && c.some((a) => a.endsWith("p2")));
  expect(revived).toBeGreaterThanOrEqual(0);
  expect(revived).toBeLessThan(at((c) => c[0] === "git" && c.includes("worktree")));
});

test("a conversation the screen alone shows (/new) is closed only after its screen stayed quiet, not at once by the old log's quiet", async () => {
  const nowLog = join(sessionDirFor(join(state.dir, "sessions"), "/repo"), "2026-01-01T11-45-00-000Z_2d6e1b40-3333-4444-8555-b66677778888.jsonl");
  writeFileSync(nowLog, `${JSON.stringify({ type: "session", id: "2d6e1b40-3333-4444-8555-b66677778888" })}\n`);
  world.screens[lane.pane!] = BUSY;
  const quiet = 1_500;
  const waiting = logLine(/CLOSE_WAIT_LANE talk-lane/);
  const closing = closeLane({ ...deps(), postInThread: async () => {}, markThreadDone: async () => {} }, lane, "closed by the lead", undefined, [], { quietMs: quiet, waitMs: 30_000, lastWaitMs: 30_000 });
  await waiting;
  const idle = logLine(/CLOSE_WAIT_QUIET talk-lane/);
  world.screens[lane.pane!] = IDLE;
  appendFileSync(nowLog, answerAt());
  await idle;
  // the follow-up senpi injects right after that answer: the screen shows the next turn
  const busy = logLine(/CLOSE_WAIT_BUSY talk-lane/);
  world.screens[lane.pane!] = BUSY;
  appendFileSync(nowLog, followUp());
  await busy;
  expect(closedVia()).toHaveLength(0);
  world.screens[lane.pane!] = IDLE;
  appendFileSync(nowLog, answerAt());
  const r = await closing;
  expect(r.closed).toBe(true);
});

test("a conversation the screen alone shows that goes idle just before the bound is not closed at the bound by the old log's quiet", async () => {
  const nowLog = join(sessionDirFor(join(state.dir, "sessions"), "/repo"), "2026-01-01T11-45-00-000Z_2d6e1b40-3333-4444-8555-b66677778888.jsonl");
  writeFileSync(nowLog, `${JSON.stringify({ type: "session", id: "2d6e1b40-3333-4444-8555-b66677778888" })}\n`);
  world.screens[lane.pane!] = BUSY;
  const waiting = logLine(/CLOSE_WAIT_LANE talk-lane/);
  // the bound (2 s) comes before the screen has been idle for the quiet time (4 s)
  const closing = closeLane({ ...deps(), postInThread: async () => {}, markThreadDone: async () => {} }, lane, "closed by the lead", undefined, [], { quietMs: 4_000, waitMs: 2_000, lastWaitMs: 500 });
  await waiting;
  const idle = logLine(/CLOSE_WAIT_QUIET talk-lane/);
  world.screens[lane.pane!] = IDLE;
  appendFileSync(nowLog, answerAt());
  await idle;
  const r = await closing;
  expect(r.closed).toBe(false);
  expect(r.lines.at(-1)).toMatch(/^CLOSE_WAITING_LANE talk-lane: its screen has shown no running turn for only \d+ s/);
  expect(closedVia()).toHaveLength(0);
});

// a probe that fails, or a screen with no idle input box, is no proof of rest (reviews 8 to 11 of #542): only a pane gone
// for sure skips the wait. ASK and ALLOW are what omo draws for an open question and a permission dialog (no ❯ line).
const failing = (pick: (a: readonly string[]) => boolean, out = "") => (d: ReturnType<typeof deps>): typeof d.run => async (argv, opts) => (pick(argv) ? { code: 1, out, err: "probe failed" } : d.run(argv, opts));
const asIs = (d: ReturnType<typeof deps>): typeof d.run => d.run;
const ASK = " Ask user · 2m\n dori-qa: pick A or B?\n → 1. A\n Submit (0/1 answered) — Enter advances";
const ALLOW = "─────\nPermission required: external_directory\n→ Allow once\n  Always\n  Reject\n─────\n(OmO) watching 6";
test.each([
  ["a failed herdr pane process-info", true, "w:p1", failing((a) => a[0] === "herdr" && a[2] === "process-info"), "", false],
  ["a failed herdr pane get", true, "w:p1", failing((a) => a[0] === "herdr" && a[2] === "get"), "", false],
  ["a failed herdr pane read that prints its error", false, "w:p1", failing((a) => a[0] === "herdr" && a[2] === "read", '{"error":{"code":"server_error"}}'), "", false],
  ["a failed herdr pane read that prints nothing", false, "w:p1", failing((a) => a[0] === "herdr" && a[2] === "read"), "", false],
  ["a failed tmux has-session", true, "aoe_talk_lane", failing((a) => a[0] === "tmux" && a[1] === "has-session"), "", false],
  ["an open question over an old ended log", false, "w:p1", asIs, ASK, false],
  ["a permission dialog over an old ended log", false, "w:p1", asIs, ALLOW, false],
  ["a permission dialog in a lane with no session log", false, "w:p1", asIs, ALLOW, true],
] as const)("%s is no proof of rest: the close refuses and cuts nothing", async (_probe, inTool, pane, run, screen, noLog) => {
  if (inTool) appendFileSync(log, toolUse);
  if (screen) world.screens[pane] = screen;
  const d = deps();
  const l: Lane = { ...lane, pane, ...(noLog ? { session: undefined } : {}) };
  await d.registry.write(l);
  const r = await closeLane({ ...d, run: run(d), postInThread: async () => {}, markThreadDone: async () => {} }, l, "closed by the lead", undefined, [], { quietMs: QUIET, waitMs: 300, lastWaitMs: 300 });
  expect(r.closed).toBe(false);
  expect(r.lines.at(-1)).toMatch(/^CLOSE_WAITING_LANE talk-lane: /);
  expect(world.calls.filter((c) => c.includes("close") || c.includes("kill-session"))).toHaveLength(0);
});

test("a wait cut short by a revive still checks Done again on the retry, even if the moved lane is quiet at once", async () => {
  const posts: string[] = [];
  const d = deps();
  const session = "1c5d0a3f-2222-4333-8444-a55566667777";
  writeFileSync(join(sessionDirFor(join(state.dir, "sessions"), "/repo"), `2026-01-01T11-30-00-000Z_${session}.jsonl`), `${JSON.stringify({ type: "session", id: session })}\n${oldAnswer()}`);
  // the last wait's first read: the lane starts a tool call, so that wait really waits
  const registry = onRead(d, 0, () => appendFileSync(log, toolUse));
  const waiting = logLine(/CLOSE_WAIT_LANE talk-lane/);
  const closing = closeLane({ ...d, registry, postInThread: async (_thread, text) => void posts.push(text), markThreadDone: async () => {} }, lane, "closed by the lead", undefined, [], { quietMs: QUIET, lastWaitMs: 30_000 });
  await waiting;
  // during that wait the PR is reopened and a revive moves the lane; then the old turn ends
  world.prState = "OPEN";
  await d.registry.write({ ...lane, pane: "w:p2", session });
  appendFileSync(log, answerAt());
  const r = await closing;
  expect(r.closed).toBe(false);
  expect(posts).toEqual([]);
  expect(closedVia()).toHaveLength(0);
});

test("the watcher's last wait is as short as its first: a turn begun after the first wait leaves the close to the next pass", async () => {
  const quiet: Lane = { ...lane, thread: "none" };
  await deps().registry.write(quiet);
  await claimDone(deps(), quiet, "merged acme/app#1");
  await watchTick(deps(T0 + 60_000));
  const d = deps(T0 + 6 * 60_000);
  let gh = 0;
  let armed = false;
  // the close's own Done check is the watcher's second gh pr call: the next record read is its last wait's
  const run: typeof d.run = async (argv, opts) => {
    const out = await d.run(argv, opts);
    if (argv[0] === "gh" && argv[1] === "pr" && ++gh === 2) armed = true;
    return out;
  };
  const registry = new Proxy(d.registry, { get: (t, p) => p === "read" ? async (key: string) => { if (armed) { armed = false; appendFileSync(log, toolUse); } return t.read(key); } : (Reflect.get(t, p) as unknown) instanceof Function ? (Reflect.get(t, p) as (...a: unknown[]) => unknown).bind(t) : Reflect.get(t, p) });
  const out = await watchTick({ ...d, run, registry });
  expect(out.at(-1)).toMatch(/^CLOSE_WAITING_LANE talk-lane: its last tool call has not been answered yet after [0-4] s/);
  expect(statusOf((await deps().registry.read(lane.key))!)).toBe("done-claimed");
  expect(closedVia()).toHaveLength(0);
});

test("the watcher leaves a close refused for a changed thread to its next pass: its claim stands, no objection", async () => {
  await claimDone(deps(), lane, "merged acme/app#1");
  await watchTick(deps(T0 + 60_000));
  const d = deps(T0 + 6 * 60_000);
  let gh = 0;
  // once the close's own Done check ran (the watcher's second gh pr call), a dori set-thread lands at the next record read
  const run: typeof d.run = async (argv, opts) => { const out = await d.run(argv, opts); if (argv[0] === "gh" && argv[1] === "pr") gh++; return out; };
  const moved = new Proxy(d.registry, { get: (r, p) => p === "read" ? async (key: string) => { if (gh === 2) { gh++; const cur = await d.registry.read(key); await d.registry.write({ ...cur!, thread: "discord:1566844859174756999" }); } return r.read(key); } : (Reflect.get(r, p) as unknown) instanceof Function ? (Reflect.get(r, p) as (...x: unknown[]) => unknown).bind(r) : Reflect.get(r, p) });
  const out = await watchTick({ ...d, run, registry: moved, postInThread: async () => {}, markThreadDone: async () => {} });
  expect(out.at(-1)).toMatch(/^CLOSE_THREAD_CHANGED talk-lane: /);
  expect(statusOf((await deps().registry.read(lane.key))!)).toBe("done-claimed");
  expect(closedVia()).toHaveLength(0);
});
