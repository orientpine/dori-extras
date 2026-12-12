import { afterEach, beforeEach, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { sessionFor } from "../src/aoe.ts";
import { sessionFile } from "../src/background.ts";
import { procTable } from "../src/session-id.ts";
import { watchTick } from "../src/done-flow.ts";
import type { FlowDeps } from "../src/done-flow.ts";
import { type AnswerRow, currentTranscript, readAnswerHistory, reconcileRows } from "../src/missed-answers.ts";
import { QuestionStore, type Question } from "../src/messenger/discord-cards.ts";
import type { DoriConfig } from "../src/config.ts";
import { depsFor, fakeClock, newWorld, withState, type World } from "./fakes.ts";

const T0 = Date.parse("2026-01-01T12:00:00.000Z");
const MIN = 60_000;
const SESSION_ID = "40ccbe13-33d4-4c1e-9d0e-0123456789ab";
const PANE = "aoe_Dori_0a1b2c3d";
const iso = (ms: number) => new Date(ms).toISOString();
let state: ReturnType<typeof withState>;
let world: World;

beforeEach(() => {
  state = withState();
  world = newWorld();
  world.aoe = [{ id: "0a1b2c3d4e5f6a7b", title: "Dori", path: "/home/test/dori", tool: "omo", profile: "main" }];
  world.tmux = [PANE];
});
afterEach(() => state.done());

const at = (ms: number): FlowDeps => ({ ...depsFor(world, fakeClock(ms), state.dir, { backend: "aoe", leadPane: PANE }), readGoal: async () => ({ status: "active" }) });
const watching = (s: string) => `❯ \n Claude │ pool\n(OmO) mem:repo just now ◉ watching ${s}`;
const card = (id: string, answeredAt: number, thread: string): Question => ({ id, text: "도리방 말투?", options: ["a", "b"], channel: "c", thread, session: null, tmux: null, created: iso(answeredAt - MIN), status: "answered", answer: "a", answerKind: "button", answeredAt: iso(answeredAt) });

const answerWorld = () => {
  const sessionsDir = join(state.dir, "sessions");
  const leadDir = join(sessionsDir, "--home-test-dori--");
  mkdirSync(leadDir, { recursive: true });
  const leadFile = join(leadDir, `2026-01-01T10-00-00-000Z_${SESSION_ID}.jsonl`);
  writeFileSync(leadFile, "");
  const currentFile = join(leadDir, "2026-01-01T10-30-00-000Z_11111111-1111-1111-1111-111111111111.jsonl");
  const rows: AnswerRow[] = [];
  world.ps = `10 1 /bin/bash /tmp/aoe-pane-env\n11 10 /x/senpi/dist/bundle/cli.js --session-id ${SESSION_ID}\n`;
  const deps = (ms: number, patch: Partial<DoriConfig> = {}) => ({
    ...at(ms),
    config: { ...at(ms).config, ...patch, sessionsDir },
  });
  const row = (at: number, id: string, _content: string, extra: Partial<AnswerRow> & { kind?: string; answer?: string } = {}) => rows.push({ id, at, channel: "T-THREAD", ...extra });
  const current = (ms: number, entry: object) => appendFileSync(currentFile, `${JSON.stringify({ timestamp: iso(ms), ...entry })}\n`);
  const startCurrent = () => writeFileSync(currentFile, `${JSON.stringify({ type: "session", timestamp: iso(T0 - 90 * MIN), id: "11111111-1111-1111-1111-111111111111" })}\n${JSON.stringify({ type: "session_info", timestamp: iso(T0 - 89 * MIN), name: "Dori" })}\n`);
  const rollover = () => writeFileSync(join(leadDir, "2026-01-01T11-00-00-000Z_22222222-2222-2222-2222-222222222222.jsonl"), `${JSON.stringify({ type: "session", timestamp: iso(T0 - 80 * MIN), id: "22222222-2222-2222-2222-222222222222" })}\n${JSON.stringify({ type: "session_info", timestamp: iso(T0 - 79 * MIN), name: "Dori" })}\n`);
  const sendCall = (ms: number, call: { readonly id: string; readonly to: string; readonly reply?: string; readonly qid?: string }) => {
    current(ms, { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: call.id, name: "eval", arguments: { code: `dori send discord --to ${call.to}${call.reply ? ` --reply ${call.reply}` : ""} --text '${call.qid ?? "answer"}'` } }] } });
    return (sentId: string) => current(ms + 1000, { type: "message", message: { role: "toolResult", toolCallId: call.id, content: [{ type: "text", text: `SENT ${sentId} len=20 sha=12345678 first="answer"` }] } });
  };
  const reconcile = async (deps: FlowDeps) => {
    const table = await procTable(deps.run), session = sessionFor(world.aoe, deps.config.leadPane);
    const log = await sessionFile(deps.run, sessionsDir, deps.config.leadPane, session!.path!, table, state.dir);
    return reconcileRows({ rows, cards: deps.answeredCards?.() ?? [], lead: { pane: deps.config.leadPane, path: log!.path, title: session!.title, text: currentTranscript(log!, session!.title) }, sessions: world.aoe, table, deps });
  };
  return { deps, row, reconcile, current, startCurrent, rollover, sendCall, leadFile, currentFile };
};

test("Q538 and other card answers leave waiting only when their session got them or their own Discord thread got a qid reply", async () => {
  const l = answerWorld();
  world.screen = watching("5: Dori inbox");
  l.startCurrent();
  l.row(T0 - 20 * MIN, "q538", "", { kind: "answer", qid: "Q538", thread: "T-CARD", answer: "continue" });
  l.row(T0 - 19 * MIN, "q539", "", { kind: "answer", qid: "Q539", thread: "T-SECOND", answer: "second" });
  l.row(T0 - 18 * MIN, "q540", "", { kind: "answer", qid: "Q540", thread: "T-PENDING", answer: "pending" });
  l.current(T0 - 15 * MIN, { type: "custom_message", customType: "senpi-monitor:notification", content: `<system-reminder>{"kind":"answer","qid":"Q538","id":"q538","ts":"${iso(T0 - 20 * MIN)}","answer":"continue"}</system-reminder>` });
  l.sendCall(T0 - 14 * MIN, { id: "send-q539", to: "T-SECOND", qid: "Q539" })("153000000000000001");
  const deps = { ...l.deps(T0), answeredCards: () => [card("Q538", T0 - 20 * MIN, "T-CARD"), card("Q539", T0 - 19 * MIN, "T-SECOND"), card("Q540", T0 - 18 * MIN, "T-PENDING")] };
  expect(await watchTick(deps)).toEqual([
    `CARD_ANSWER_REDELIVERED Q539 ${PANE}: answered ${iso(T0 - 19 * MIN)}, not in that session's transcript; typed it there (SUBMITTED)`,
    `CARD_ANSWER_REDELIVERED Q540 ${PANE}: answered ${iso(T0 - 18 * MIN)}, not in that session's transcript; typed it there (SUBMITTED)`,
  ]);
  expect((await l.reconcile(deps)).waiting.map((r) => r.id)).toEqual(["q540"]);
  l.current(T0 - 13 * MIN, { type: "message", message: { role: "user", content: [{ type: "text", text: `[DORI] ANSWER Q540 (button, ${iso(T0 - 18 * MIN)}): pending` }] } });
  expect(await watchTick({ ...deps, clock: fakeClock(T0 + MIN) })).toEqual([]);
});

test("a visible Discord reply clears only its own owner message, never a different question or a send without a receipt", async () => {
  const l = answerWorld();
  world.screen = watching("5: Dori inbox");
  l.startCurrent();
  l.row(T0 - 20 * MIN, "m-1", "first");
  l.row(T0 - 19 * MIN, "m-2", "second");
  l.sendCall(T0 - 18 * MIN, { id: "send-m1", to: "T-THREAD", reply: "m-1" })("153000000000000002");
  const receipt = l.sendCall(T0 - 17 * MIN, { id: "send-m2", to: "T-THREAD", reply: "m-2" });
  expect((await l.reconcile(l.deps(T0))).waiting.map((r) => r.id)).toEqual(["m-2"]);
  receipt("153000000000000003");
  expect((await l.reconcile(l.deps(T0 + MIN))).waiting).toEqual([]);
});

test("later narration and a failed send do not erase eligible owner rows", async () => {
  const l = answerWorld();
  world.screen = watching("5: Dori inbox");
  l.startCurrent();
  l.row(T0 - 20 * MIN, "m-1", "first");
  l.row(T0 - 19 * MIN, "m-2", "second");
  const narration = { type: "message", message: { role: "assistant", content: [{ type: "text", text: "I replied" }] } };
  l.current(T0 - 10 * MIN, narration);
  l.current(T0 - 9 * MIN, { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "failed", name: "eval", arguments: { code: "dori send discord --to T-THREAD --reply m-1 --text answer" } }] } });
  l.current(T0 - 8 * MIN, { type: "message", message: { role: "toolResult", toolCallId: "failed", isError: true, content: [{ type: "text", text: "FAILED" }] } });
  expect((await l.reconcile(l.deps(T0))).waiting.map((r) => r.id)).toEqual(["m-1", "m-2"]);
});

test.each([SESSION_ID, "11111111-1111-1111-1111-111111111111"])("an older same-name session selected by resume keeps its own answer evidence (argv %s)", async (argvSession) => {
  const l = answerWorld();
  world.screen = watching("5: Dori inbox");
  l.startCurrent();
  l.rollover();
  l.row(T0 - 20 * MIN, "q1", "", { kind: "answer", qid: "Q1", thread: "T-CARD", answer: "yes" });
  l.row(T0 - 19 * MIN, "m-2", "still waiting");
  l.current(T0 - 10 * MIN, { type: "custom_message", customType: "senpi-monitor:notification", content: JSON.stringify({ kind: "answer", qid: "Q1", id: "q1" }) });
  appendFileSync(join(l.currentFile, "..", "2026-01-01T11-00-00-000Z_22222222-2222-2222-2222-222222222222.jsonl"), `${JSON.stringify({ type: "message", timestamp: iso(T0 - 5 * MIN), message: { role: "assistant", stopReason: "error", errorMessage: "All Claude accounts are blocked. Soonest automatic retry: 2026-01-01T13:00:00Z" } })}\n`);
  utimesSync(l.leadFile, new Date(T0 - MIN), new Date(T0 - MIN));
  utimesSync(l.currentFile, new Date(T0), new Date(T0));
  utimesSync(join(l.currentFile, "..", "2026-01-01T11-00-00-000Z_22222222-2222-2222-2222-222222222222.jsonl"), new Date(T0 - 2 * MIN), new Date(T0 - 2 * MIN));
  world.ps += "12 11 /bin/sleep 100\n";
  world.ps = world.ps.replace(SESSION_ID, argvSession);
  const deps = l.deps(T0);
  const run: FlowDeps["run"] = async (argv, opts) => argv[0] === "ps" && argv[1] === "eww" && argv.at(-1) === "12"
    ? { code: 0, out: `/bin/sleep 100 PI_SESSION_ID=11111111-1111-1111-1111-111111111111 PI_SESSION_FILE=${l.currentFile}\n`, err: "" }
    : deps.run(argv, opts);
  expect((await l.reconcile({ ...deps, run })).waiting.map((r) => r.id)).toEqual(["m-2"]);
});

test("a card resolved before the first reconciliation keeps its answer row's asking pane", async () => {
  const l = answerWorld();
  world.screen = watching("5: Dori inbox");
  l.startCurrent();
  const pane = "aoe_Lane_fedcba09", session = "33333333-3333-3333-3333-333333333333";
  world.aoe.push({ id: "fedcba0987654321", title: "Lane", path: "/home/test/lane", tool: "omo", profile: "main" });
  world.tmux.push(pane);
  world.ps += `20 1 /bin/bash\n21 20 /x/senpi/dist/bundle/cli.js --session-id ${session}\n`;
  const deps = l.deps(T0), store = new QuestionStore(join(state.dir, "cards"));
  const q = store.create("continue?", ["yes"], "T-CARD", { tmux: pane, thread: "T-CARD" }, iso(T0 - 30 * MIN));
  store.answer(q.id, "yes", "button", iso(T0 - 20 * MIN));
  l.row(T0 - 20 * MIN, "q1", "", { kind: "answer", qid: q.id, ...(q.tmux ? { tmux: q.tmux } : {}), ...(q.thread ? { thread: q.thread } : {}), answer: "yes" });
  store.resolve(q.id);
  l.row(T0 - 19 * MIN, "q2", "", { kind: "answer", qid: "Q2", tmux: pane, thread: "T-CARD", answer: "undelivered" });
  const dir = join(deps.config.sessionsDir, "--home-test-lane--");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `2026-01-01T10-00-00-000Z_${session}.jsonl`), `${JSON.stringify({ type: "session", timestamp: iso(T0 - 120 * MIN) })}\n${JSON.stringify({ type: "message", message: { role: "toolResult", content: [{ type: "text", text: JSON.stringify({ kind: "answer", qid: q.id, id: "q1" }) }] } })}\n`);
  const run: FlowDeps["run"] = async (argv, opts) => argv[0] === "tmux" && argv[1] === "display-message" && argv.some((arg) => arg.includes(pane))
    ? { code: 0, out: "20", err: "" }
    : deps.run(argv, opts);
  expect((await l.reconcile({ ...deps, run, answeredCards: () => store.all() })).waiting.map((r) => r.id)).toEqual(["q2"]);
});

test("redelivery followed by resolution preserves the immutable answer version in reconciliation and cache", async () => {
  const l = answerWorld(), store = new QuestionStore(join(state.dir, "cards"));
  world.screen = watching("5: Dori inbox");
  l.startCurrent();
  const q = store.create("continue?", ["yes"], "T-CARD", { tmux: PANE, thread: "T-CARD" }, iso(T0 - 30 * MIN));
  store.answer(q.id, "yes", "button", iso(T0 - 20 * MIN));
  l.row(T0 - 20 * MIN + 300, "old-version", "", { kind: "answer", qid: q.id, tmux: PANE, ...(q.thread ? { thread: q.thread } : {}), answer: "yes" });
  l.current(T0 - 19 * MIN, { type: "message", message: { role: "user", content: [{ type: "text", text: `[DORI] ANSWER ${q.id} (button, ${iso(T0 - 20 * MIN)}): yes` }] } });
  store.reopen(q.id);
  store.answer(q.id, "yes", "button", iso(T0 - 15 * MIN));
  l.row(T0 - 15 * MIN + 400, "new-version", "", { kind: "answer", qid: q.id, tmux: PANE, ...(q.thread ? { thread: q.thread } : {}), answer: "yes" });
  store.resolve(q.id);
  const deps = {
    ...l.deps(T0), answeredCards: () => store.all(),
    answerHistory: () => readAnswerHistory(store.answersFile),
  };
  expect((await l.reconcile(deps)).waiting.map((r) => r.id)).toEqual(["new-version"]);
  expect(JSON.parse(readFileSync(join(state.dir, "lead-answered.json"), "utf8"))).toEqual(["old-version"]);
});

test("a reopened card needs its own later answer delivery, not the previous answer", async () => {
  const l = answerWorld();
  world.screen = watching("5: Dori inbox");
  l.startCurrent();
  l.row(T0 - 20 * MIN, "old-answer", "", { kind: "answer", qid: "Q1", thread: "T-CARD", answer: "first" });
  l.current(T0 - 19 * MIN, { type: "custom_message", customType: "senpi-monitor:notification", content: '<system-reminder>{"kind":"answer","qid":"Q1","id":"old-answer","ts":"2026-01-01T11:40:00.000Z"}</system-reminder>' });
  l.row(T0 - 15 * MIN, "new-answer", "", { kind: "answer", qid: "Q1", thread: "T-CARD", answer: "second" });
  l.current(T0 - 14 * MIN, { type: "message", message: { role: "assistant", content: [{ type: "text", text: "Still waiting for Q1" }] } });
  l.current(T0 - 13 * MIN, { type: "custom_message", customType: "senpi-monitor:notification", content: '<system-reminder>{"kind":"answer","qid":"Q1","id":"old-answer","ts":"2026-01-01T11:40:00.000Z"}</system-reminder>' });
  l.current(T0 - 12 * MIN, { type: "custom_message", customType: "senpi-monitor:notification", content: '<system-reminder>{"kind":"answer","qid":"Q2","id":"other-card","ts":"2026-01-01T11:48:00.000Z","answer":"Q1 mention"}</system-reminder>' });
  l.current(T0 - 11 * MIN, { type: "message", message: { role: "user", content: [{ type: "text", text: `[DORI] ANSWER Q1 (button, ${iso(T0 - 20 * MIN)}): first` }] } });
  const deps = { ...l.deps(T0), answeredCards: () => [card("Q1", T0 - 15 * MIN, "T-CARD")] };
  expect((await l.reconcile(deps)).waiting.map((r) => r.id)).toEqual(["new-answer"]);
  l.current(T0 - MIN, { type: "message", message: { role: "user", content: [{ type: "text", text: `[DORI] ANSWER Q1 (button, ${iso(T0 - 15 * MIN)}): second` }] } });
  expect((await l.reconcile(deps)).waiting).toEqual([]);
});
