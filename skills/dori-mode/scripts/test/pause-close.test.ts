import { afterEach, beforeEach, expect, test } from "bun:test";

import { defaultDiscordWords, type DiscordWords } from "../src/config.ts";
import { deadPaneTick, newDeadPaneState } from "../src/dead-panes.ts";
import { claimDone, closeLane, type FlowDeps, LaneStateError, pauseLane, resumeLane, watchTick } from "../src/done-flow.ts";
import { freshnessTick } from "../src/freshness.ts";
import { Discord } from "../src/messenger/discord.ts";
import { discordThreadId, setThreadStatus, type ThreadStatus } from "../src/messenger/discord-thread.ts";
import type { Http, HttpRequest, HttpResponse } from "../src/messenger/http.ts";
import { type Lane, statusOf } from "../src/registry.ts";
import { depsFor, fakeClock, newWorld, sent, withState, type World } from "./fakes.ts";

const T0 = Date.parse("2026-01-01T12:00:00.000Z");
const MIN = 60_000;
const PANE = "aoe_fix-a_abcdef12";
const THREAD_ID = "300000000000000003";
const lane: Lane = { key: "fix-a", title: "fix-a", thread: `discord:${THREAD_ID}`, pane: PANE, brief: "/b.md", done: "file /etc/hostname", cwd: "/repo", openedAt: new Date(T0 - 60 * MIN).toISOString() };

let state: ReturnType<typeof withState>;
let world: World;
const at = (ms: number, patch: Partial<FlowDeps> = {}): FlowDeps => ({
  ...depsFor(world, fakeClock(ms), state.dir, { backend: "aoe", leadPane: "aoe_Dori_0a1b2c3d", hooks: { threadReply: ["notify", "{thread}", "{text}"] } }),
  // the lane's session has no omo goal (pause-goal.test.ts covers one)
  readGoal: async () => "none",
  ...patch,
});
const read = async () => (await at(T0).registry.read("fix-a")) ?? lane;

beforeEach(async () => {
  state = withState();
  world = newWorld();
  world.aoe = [{ id: "abcdef1200112233", title: "fix-a", path: "/repo", tool: "omo", profile: "main" }];
  world.tmux = [PANE];
  await at(T0).registry.write(lane);
});
afterEach(() => state.done());

test("a paused lane gets no freshness nudge, thread post or DEAD_PANE; a report after resume resets the nudge interval", async () => {
  expect(await pauseLane(at(T0), lane, "waiting on the owner's pick")).toEqual(["LANE_PAUSED fix-a (was working) waiting on the owner's pick", `GOAL_SKIPPED fix-a ${PANE}: no goal in its session`]);
  const report = "[REPORT] fix-a | question | A or B?\n❯ ";
  world.screen = report;
  expect(await freshnessTick(at(T0 + 30 * MIN), "/home/test")).toEqual([]);
  expect((await read()).lastReport).toBeUndefined();
  world.screen = "omo has stopped\n$ ";
  const paused = (await at(T0).registry.open()).flatMap((l) => (statusOf(l) === "paused" && l.pane ? [l.pane] : []));
  const panes = newDeadPaneState();
  for (let i = 0; i < 3; i++) expect(await deadPaneTick(at(T0).run, at(T0).config, new Set(), "2026-01-01T12", paused, panes)).toEqual([]);
  expect(sent(world)).toEqual([]);
  expect(world.calls.some((c) => c[0] === "notify")).toBe(false);

  expect(await resumeLane(at(T0 + 40 * MIN), await read())).toEqual(["LANE_RESUMED fix-a working"]);
  const resumed = await read();
  expect(statusOf(resumed)).toBe("working");
  expect(resumed.history?.map((h) => [h.status, h.note])).toEqual([["paused", "PAUSED: waiting on the owner's pick"], ["working", "RESUMED"]]);
  world.screen = report;
  expect(await freshnessTick(at(T0 + 41 * MIN), "/home/test")).toEqual([]);
  // the report first read at +41 min is the last word from the lane, so the nudge is due a full interval after it
  expect((await freshnessTick(at(T0 + 41 * MIN + at(T0).config.nudgeAfterMin * MIN), "/home/test")).map((a) => a.kind)).toEqual(["nudged"]);
});

test("resume returns a lane to not-done when it was paused from not-done; pausing twice or resuming a running lane is refused", async () => {
  await at(T0).registry.write({ ...lane, status: "not-done" });
  await pauseLane(at(T0), await read(), "owner decides");
  await expect(pauseLane(at(T0), await read(), "again")).rejects.toBeInstanceOf(LaneStateError);
  await resumeLane(at(T0 + MIN), await read());
  expect(statusOf(await read())).toBe("not-done");
  await expect(resumeLane(at(T0), await read())).rejects.toBeInstanceOf(LaneStateError);
});

test("a done claim on a paused lane is announced once and never closes it; resume points at the waiting claim", async () => {
  await pauseLane(at(T0), lane, "owner approval");
  expect(await claimDone(at(T0 + MIN), await read(), "merged #3")).toBe(`LANE_DONE_CLAIMED_PAUSED fix-a ${PANE} merged #3`);
  expect(sent(world)[0]).toContain("does not close automatically");
  expect(await watchTick(at(T0 + 2 * MIN))).toEqual([`LANE_DONE_CLAIMED_PAUSED fix-a ${PANE} merged #3`]);
  expect(await watchTick(at(T0 + 20 * MIN))).toEqual([]);
  expect(statusOf(await read())).toBe("paused");
  expect(world.calls.some((c) => c[0] === "aoe" && c[1] === "rm")).toBe(false);
  const lines = await resumeLane(at(T0 + 21 * MIN), await read());
  expect(lines[1]).toStartWith("NOTE fix-a claimed done while paused (merged #3)");
});

// a fake Discord thread: GET returns its name and archive flag, PATCHes are recorded (or refused)
const fakeThread = (name: string, archived: boolean, refuse = false) => {
  const seen: HttpRequest[] = [];
  const http: Http = async (req): Promise<HttpResponse> => {
    seen.push(req);
    if (refuse && req.method === "PATCH") return { status: 403, headers: {}, body: JSON.stringify({ code: 50013, message: "Missing Permissions" }) };
    return { status: 200, headers: {}, body: JSON.stringify(req.method === "GET" ? { name, type: 11, thread_metadata: { archived } } : {}) };
  };
  const dc = new Discord(http, fakeClock(0), "bot");
  const markThreadDone = (ref: string) => setThreadStatus(dc, discordThreadId(ref), "done", { ...defaultDiscordWords, statusStyle: "emoji" });
  const calls = () => seen.map((r) => `${r.method} ${r.url.replace("https://discord.com/api/v10", "")}${r.body ? ` ${r.body}` : ""}`);
  // the status calls alone (GET and PATCH)
  const marks = () => calls().filter((c) => !c.startsWith("POST"));
  const close = { markThreadDone };
  return { markThreadDone, calls, marks, close, dc };
};
const T = `/channels/${THREAD_ID}`;

test("close posts nothing, then marks the lane's Discord thread done and archives it", async () => {
  const f = fakeThread("🔄 fix login", false);
  const r = await closeLane(at(T0, f.close), lane, "closed by the lead");
  expect(r.closed).toBe(true);
  expect(f.calls()).toEqual([`GET ${T}`, `PATCH ${T} {"name":"✅ fix login"}`, `PATCH ${T} {"archived":true}`]);
  expect(r.lines.some((line) => line.includes("CLOSE_SUMMARY"))).toBe(false);
  expect(JSON.stringify((await read()).receipt)).toContain("thread set done and archived");
});

test("an archived thread is opened, renamed and archived again, since Discord will not rename an archived thread; one already done is left alone", async () => {
  const f = fakeThread("🔄 fix login", true);
  await closeLane(at(T0, f.close), lane, "closed");
  expect(f.marks()).toEqual([`GET ${T}`, `PATCH ${T} {"archived":false}`, `PATCH ${T} {"name":"✅ fix login"}`, `PATCH ${T} {"archived":true}`]);
  await at(T0).registry.write(lane);
  const done = fakeThread("✅ fix login", true);
  await closeLane(at(T0, done.close), lane, "closed");
  expect(done.marks()).toEqual([`GET ${T}`]);
});

test("close strips every stacked status mark from a thread name, so it ends with one", async () => {
  const f = fakeThread("🔄 🔄 fix login", false);
  await closeLane(at(T0, f.close), lane, "closed");
  expect(f.marks()).toEqual([`GET ${T}`, `PATCH ${T} {"name":"✅ fix login"}`, `PATCH ${T} {"archived":true}`]);
});

// the name setThreadStatus sends for a thread currently called `name`
const renamed = async (name: string, status: ThreadStatus, words: DiscordWords = { ...defaultDiscordWords, statusStyle: "emoji" }) => {
  let sent: string | undefined;
  const http: Http = async (req) => {
    if (req.method === "PATCH") sent = (JSON.parse(String(req.body ?? "{}")) as { name?: string }).name ?? sent;
    return { status: 200, headers: {}, body: "{}" };
  };
  await setThreadStatus(new Discord(http, fakeClock(0), "bot"), THREAD_ID, status, words, { name, type: 11 });
  return sent ?? name;
};

test("every status change leaves exactly one status mark in front of the title", async () => {
  expect(await renamed("✅ 🔄 fix login", "working")).toBe("🔄 fix login");
  expect(await renamed("fix login", "working")).toBe("🔄 fix login");
  expect(await renamed("🔔⏳ ⏸ 🔄  fix login", "waiting")).toBe("🔔 fix login");
  expect(await renamed("[working] [working] [api] fix login", "done", defaultDiscordWords)).toBe("[done] [api] fix login");
  expect(await renamed("🔄 [done] fix login", "working", defaultDiscordWords)).toBe("[working] fix login");
});

test("an Autophagy end mark is one mark too: it is never stacked on, done keeps it, so a failure never shows ✅", async () => {
  expect(await renamed("✅ 완료 · ✉️ 메일 발신 · x", "working")).toBe("🔄 ✉️ 메일 발신 · x");
  expect(await renamed("⛔ 취소 · 🔄 x", "working")).toBe("🔄 x");
  expect(await renamed("⛔ 취소 · ↩️ 메일 회신 · x", "done")).toBe("⛔ ↩️ 메일 회신 · x");
  expect(await renamed("✅ ❗ 실패 · 🔐 묶음 승인 · x", "done")).toBe("❗ 🔐 묶음 승인 · x");
  expect(await renamed("✅ ⛔ 취소 · ↩️ x", "done")).toBe("⛔ ↩️ x");
  expect(await renamed("🔄 완료 · ✉️ x", "done")).toBe("✅ ✉️ x");
  expect(await renamed("⌛ 만료 · ✉️ x", "done")).toBe("💤 ✉️ x");
  expect(await renamed("💤 ✉️ x", "done")).toBe("💤 ✉️ x");
  expect(await renamed("⌛ 만료 · ✉️ x", "waiting")).toBe("🔔 ✉️ x");
  expect(await renamed("❗ 🔐 x", "waiting")).toBe("🔔 🔐 x");
});

test("a thread that cannot be renamed is a warning, the lane still closes; a lane without a thread or sharing it with an open lane is not touched", async () => {
  const refused = fakeThread("🔄 fix login", false, true);
  const r = await closeLane(at(T0, refused.close), lane, "closed");
  expect(r.closed).toBe(true);
  expect(r.lines.some((l) => l.startsWith(`THREAD_DONE_WARN fix-a discord:${THREAD_ID}: discord PATCH`))).toBe(true);
  expect(statusOf(await read())).toBe("closed");

  const none = fakeThread("🔄 fix login", false);
  await at(T0).registry.write({ ...lane, thread: "none" });
  expect((await closeLane(at(T0, none.close), { ...lane, thread: "none" }, "closed")).closed).toBe(true);
  expect(none.calls()).toEqual([]);
  await at(T0).registry.write(lane);
  await at(T0).registry.write({ ...lane, key: "fix-b", pane: "aoe_fix-b_00000000" });
  await closeLane(at(T0, none.close), lane, "closed");
  expect(none.marks()).toEqual([]);
  expect(JSON.stringify((await read()).receipt)).toContain("thread left open: open lane fix-b uses it too");
});

// both thread hooks, told apart in the recorded argv
const bothHooks = (deps: FlowDeps): FlowDeps => ({ ...deps, config: { ...deps.config, hooks: { ...deps.config.hooks, threadReply: ["notify", "reply", "{thread}", "{text}"], threadDone: ["notify", "done", "{thread}", "{text}"] } } });
const hookCalls = () => world.calls.filter((c) => c[0] === "notify").map((c) => `${c[1]} ${c[3]}`);

test("two lanes in one thread: the automatic close posts nothing and leaves it open; closing the last marks it done", async () => {
  const f = fakeThread("🔄 dedup", false);
  const deps = (ms: number) => bothHooks(at(ms, { markThreadDone: f.markThreadDone }));
  await deps(T0).registry.write({ ...lane, key: "fix-b", title: "fix-b", pane: "aoe_fix-b_00000000" });
  await claimDone(deps(T0), lane, "merged #47");
  const out = await watchTick(deps(T0 + 10 * MIN));
  expect(out.some((l) => l.startsWith("LANE_CLOSED fix-a "))).toBe(true);
  expect(hookCalls()).toEqual([]);
  expect(f.calls()).toEqual([]);
  expect(JSON.stringify((await read()).receipt)).toContain("thread left open: open lane fix-b uses it too; nothing posted");

  const last = (await deps(T0).registry.read("fix-b")) ?? lane;
  expect((await closeLane(deps(T0 + 11 * MIN), last, "closed by the lead")).closed).toBe(true);
  expect(hookCalls()).toEqual([]);
  expect(f.calls()).toEqual([`GET ${T}`, `PATCH ${T} {"name":"✅ dedup"}`, `PATCH ${T} {"archived":true}`]);
});

test("with a Discord token a waiting shared thread is left open and receives no post", async () => {
  const f = fakeThread("🔔 shared", false);
  await at(T0).registry.write({ ...lane, key: "fix-b", title: "fix-b", pane: "aoe_fix-b_00000000", status: "paused" });
  const deps = bothHooks(at(T0, { markThreadDone: f.markThreadDone }));
  expect((await closeLane(deps, lane, "closed")).closed).toBe(true);
  expect(f.calls().filter((c) => c.startsWith("PATCH") || c.startsWith("GET"))).toEqual([]);
  expect(f.calls()).toEqual([]);
  expect(hookCalls()).toEqual([]);
  expect(JSON.stringify((await read()).receipt)).toContain("thread left open: open lane fix-b uses it too; nothing posted");
});

test("a thread with an open question card is not marked done when its only lane closes; nothing is posted", async () => {
  const f = fakeThread("🔔 dedup", false);
  const r = await closeLane(bothHooks(at(T0, { markThreadDone: f.markThreadDone, openCards: (ref) => (ref === lane.thread ? ["Q7"] : []) })), lane, "closed");
  expect(r.closed).toBe(true);
  expect(hookCalls()).toEqual([]);
  expect(f.calls()).toEqual([]);
  expect(JSON.stringify((await read()).receipt)).toContain("thread left open: open card Q7; nothing posted");
});

test("a card answered while the lane's close cleans up gives the thread back to work: no waiting is asked for", async () => {
  // the close reads the open cards twice: for the holders before it leaves the thread open, and again after its cleanup
  let reads = 0;
  const asked: string[] = [];
  const deps = at(T0, {
    openCards: () => (reads++ === 0 ? ["Q7"] : []),
    requestThreadStatus: async (_ref, status) => (asked.push(status), "applied"),
  });
  expect((await closeLane(deps, lane, "closed")).closed).toBe(true);
  expect(asked).toEqual([]);
  await at(T0).registry.write(lane);
  await closeLane({ ...deps, openCards: () => ["Q7"] }, lane, "closed");
  expect(asked).toEqual(["waiting"]);
});

// lead 2026-11-02 23:15 KST: the upstream-port thread stays open between ports; a lane closing there must not archive it
test("a standing thread is left waiting, not done and archived, when its last lane closes; nothing is posted", async () => {
  const f = fakeThread("🔄 upstream ports", false);
  const emoji = { ...defaultDiscordWords, statusStyle: "emoji" as const };
  const requestThreadStatus = async (ref: string, status: "working" | "waiting") => String(await setThreadStatus(f.dc, discordThreadId(ref), status, emoji));
  const r = await closeLane(at(T0, { ...f.close, requestThreadStatus, standingThread: (ref) => ref === lane.thread }), lane, "closed");
  expect(r.closed).toBe(true);
  expect(f.marks()).toEqual([`GET ${T}`, `PATCH ${T} {"name":"🔔 upstream ports"}`]);
  expect(JSON.stringify((await read()).receipt)).toContain("thread left open: standing thread; nothing posted");
});

test("a standing thread another lane still works in keeps its working mark when one lane closes", async () => {
  const f = fakeThread("🔄 upstream ports", false);
  const asked: string[] = [];
  const deps = at(T0, { ...f.close, requestThreadStatus: async (_ref, status) => (asked.push(status), "applied"), standingThread: () => true });
  await deps.registry.write({ ...lane, key: "fix-b", title: "fix-b", pane: "aoe_fix-b_00000000" });
  expect((await closeLane(deps, lane, "closed")).closed).toBe(true);
  expect(asked).toEqual([]);
  expect(f.marks()).toEqual([]);
});

// owner Q740 (2026-12-04): no model writes a summary for a lane; a close without one posts nothing
test("a lane with a thread closes without a post and the thread is marked done", async () => {
  const f = fakeThread("🔄 fix login", false);
  const r = await closeLane(at(T0, f.close), lane, "closed by the lead");
  expect(r.closed).toBe(true);
  expect(f.calls().some((c) => c.startsWith(`POST ${T}/messages`))).toBe(false);
  expect(f.calls().filter((c) => !c.endsWith("/typing"))).toEqual([`GET ${T}`, `PATCH ${T} {"name":"✅ fix login"}`, `PATCH ${T} {"archived":true}`]);
});

test("the automatic close of a claim posts nothing and closes the lane", async () => {
  const f = fakeThread("🔄 fix login", false);
  await claimDone(at(T0, f.close), lane, "merged #47");
  const out = await watchTick(at(T0 + 10 * MIN, f.close));
  expect(out.at(-1)).toStartWith("LANE_CLOSED fix-a ");
  expect(f.calls().some((c) => c.startsWith(`POST ${T}/messages`))).toBe(false);
});
