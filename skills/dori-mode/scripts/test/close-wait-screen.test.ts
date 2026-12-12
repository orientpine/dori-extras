import { afterEach, beforeEach, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { closeLane } from "../src/done-flow.ts";
import type { Lane } from "../src/registry.ts";
import { sessionDirFor } from "../src/session-id.ts";
import { terminal } from "./fake-hc.ts";
import { depsFor, fakeClock, newWorld, withState, type World } from "./fakes.ts";

// What a close reads as an idle screen (review 12 of #542): omo's idle input box with running child tasks under it is at
// rest, since their spinner rows do not push the box up (runtime/herdr/probe.ts CHILD_ROW, upstream #263).

const T0 = Date.parse("2026-01-01T12:00:00.000Z");
const SESSION = "0b4c9f2e-1111-4222-8333-944455556666";
const lane: Lane = { key: "talk-lane", title: "talk", thread: "none", pane: "w:p1", brief: "/briefs/talk.md", done: "merged acme/app#1", cwd: "/repo", session: SESSION, openedAt: new Date(T0 - 3_600_000).toISOString() };
const rule = "─".repeat(40);
// the idle screen of runtime-herdr-screen.test.ts: the box, two child-task rows, two footer lines
const CHILDREN = ["done.", "", rule, "❯", rule, " ⠇ child one · running", " ⠸ child two · running", "~/repo • main", "(OmO) Pursuing goal"].join("\n");

const THREAD = "discord:1566844859174756462";
const entry = (message: Record<string, unknown>) => `${JSON.stringify({ type: "message", timestamp: new Date().toISOString(), message })}\n`;
const logFile = () => join(sessionDirFor(join(state.dir, "sessions"), "/repo"), `2026-01-01T11-00-00-000Z_${SESSION}.jsonl`);

let state: ReturnType<typeof withState>;
let world: World;
const deps = () => depsFor(world, fakeClock(T0), state.dir, { sessionsDir: join(state.dir, "sessions") });

beforeEach(() => {
  state = withState();
  world = newWorld();
  const dir = sessionDirFor(join(state.dir, "sessions"), "/repo");
  mkdirSync(dir, { recursive: true });
  const answer = { type: "message", timestamp: new Date(Date.now() - 120_000).toISOString(), message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Done." }] } };
  writeFileSync(join(dir, `2026-01-01T11-00-00-000Z_${SESSION}.jsonl`), `${JSON.stringify({ type: "session", id: SESSION })}\n${JSON.stringify(answer)}\n`);
});
afterEach(() => state.done());

test.each([
  ["whose log shows its turn ended", lane],
  ["with no session log", { ...lane, session: undefined }],
])("a lane %s at omo's idle input box with child-task rows under it closes at once", async (_how, l) => {
  world.screens[lane.pane!] = CHILDREN;
  await deps().registry.write(l);
  const r = await closeLane(deps(), l, "closed by the lead", undefined, [], { waitMs: 300, lastWaitMs: 300, quietMs: 200 });
  expect(r.lines.at(-1)).toMatch(/^CLOSED talk-lane /);
  expect(r.closed).toBe(true);
});

// review 13 of #542: a dori set-thread during the first wait refuses the close too; the result posted was for the old thread
test("a set-thread during the first busy wait refuses the close: the new thread is not marked done, nothing closed", async () => {
  const l = { ...lane, thread: THREAD };
  await deps().registry.write(l);
  appendFileSync(logFile(), entry({ role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", name: "eval" }] }));
  const d = deps();
  const marked: string[] = [];
  let moved = false;
  // the first read of the busy lane's pane: the thread changes and the turn ends, so the close waits and then goes on
  const run: typeof d.run = async (argv, opts) => {
    if (!moved && argv[0] === "herdr" && argv[2] === "get") {
      moved = true;
      await d.registry.write({ ...l, thread: "discord:1566844859174756999" });
      appendFileSync(logFile(), entry({ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Done." }] }));
    }
    return d.run(argv, opts);
  };
  const r = await closeLane({ ...d, run, postInThread: async () => {}, markThreadDone: async (thread) => void marked.push(thread) }, l, "closed by the lead", "posted the result", [], { waitMs: 3_000, lastWaitMs: 300, quietMs: 200 });
  expect(moved).toBe(true);
  expect(r.closed).toBe(false);
  expect(r.lines.at(-1)).toMatch(/^CLOSE_THREAD_CHANGED talk-lane: /);
  expect(marked).toEqual([]);
  expect(world.calls.filter((c) => c.includes("close"))).toHaveLength(0);
});

// reviews 13 and 14 of #542: another agent (agentCommand no omo) draws no omo input box; its runtime's own status says if it
// rests, read from the runtime the pane is on (a herdr call for an hc terminal fails here, as it does for real)
test.each([
  ["w:p1", "idle", true],
  ["w:p1", "working", false],
  ["w:p1", "blocked", false],
  ["hc:t7", "idle", true],
  ["hc:t7", "working", false],
  ["hc:t7", "blocked", false],
])("a lane of another agent in %s that its runtime reports %s, with no session log: closed %p", async (pane, status, closes) => {
  world.screens[pane] = "claude: all done\n> ";
  world.terminals = { t7: terminal({ status: { state: status, app: "claude" }, foreground: { name: "claude", argv: ["claude"], pid: 4242 }, screen: "claude: all done\n> " }) };
  const d = depsFor(world, fakeClock(T0), state.dir, { sessionsDir: join(state.dir, "sessions"), backend: "herdr", agentCommand: ["claude"] });
  const run: typeof d.run = async (argv, opts) => {
    if (argv[0] === "herdr" && argv.some((x) => x.startsWith("hc:"))) return { code: 1, out: "", err: "herdr: no such pane" };
    if (argv[0] === "herdr" && argv[2] === "get") return { code: 0, out: JSON.stringify({ result: { pane: { pane_id: argv[3], agent: "claude", agent_status: status } } }), err: "" };
    return d.run(argv, opts);
  };
  const l = { ...lane, pane, session: undefined };
  await d.registry.write(l);
  const r = await closeLane({ ...d, run }, l, "closed by the lead", undefined, [], { waitMs: 300, lastWaitMs: 300, quietMs: 200 });
  expect(r.lines.at(-1)).toMatch(closes ? /^CLOSED talk-lane / : /^CLOSE_WAITING_LANE talk-lane: /);
  expect(r.closed).toBe(closes);
});
