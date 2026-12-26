import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { answerFromText, cardFailure, findCardIdByMessage, handleInteraction } from "../src/cards/index.ts";
import type { CardDeps, Interaction } from "../src/cards/index.ts";
import { resolveInDori } from "../src/cards/settle.ts";

const question = {
  id: "Q42", text: "x".repeat(80) + " not in handoff", options: ["First", "Second"],
  channel: "123", thread: "124", message: "456", status: "open",
};
const line = `[ANSWER card=Q42 q=${"x".repeat(80)} pick=1 First by=owner msg=456]`;
const owner = "789";
const keys = ["DORI_TOOLS_STATE", "DORI_TOOLS_FORK_CARDS", "DORI_TOOLS_SHADOW", "DORI_DISCORD_TOKEN"] as const;
const delivered: { text: string; from: string }[] = [];
const requests: { method: string; path: string; body: unknown }[] = [];
const deps: CardDeps = { owner, shadow: false, editRetryMs: [], handoff: async (text, from) => {
  delivered.push({ text, from });
  return "QUEUED";
} };
let root: string;
let fork: string;
let state: string;
let originals: Readonly<Record<string, string>>;
let previous: readonly (string | undefined)[];
let restoreFetch: () => void;
let callbackStatus: number | undefined;
let editStatuses: number[];
let archived: boolean;
let gateFault: "down" | "refusing" | "slow" | undefined;

function seed(records: unknown) {
  originals = {
    "questions.json": JSON.stringify(records, null, 2) + "\n",
    "answers.jsonl": '{"id":"Q41","answer":"Earlier"}\n',
  };
  for (const [file, bytes] of Object.entries(originals)) writeFileSync(join(fork, file), bytes);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "dori-fork-cards-"));
  fork = join(root, "fork");
  state = join(root, "tool");
  mkdirSync(fork);
  previous = keys.map((key) => process.env[key]);
  process.env.DORI_TOOLS_STATE = state;
  process.env.DORI_TOOLS_FORK_CARDS = fork;
  process.env.DORI_DISCORD_TOKEN = "fake-token";
  delete process.env.DORI_TOOLS_SHADOW;
  seed({ seq: 42, questions: [question] });
  requests.length = 0;
  delivered.length = 0;
  gateFault = undefined;
  callbackStatus = undefined;
  editStatuses = [];
  archived = false;
  const fakeFetch = async (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const path = String(url);
    const method = init?.method ?? "GET";
    const body: unknown = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    requests.push({ method, path, body });
    if (new URL(path).hostname === "127.0.0.1" && gateFault) {
      if (gateFault === "down") throw new TypeError("connection refused");
      if (gateFault === "slow") await Bun.sleep(3_100);
      return new Response(null, { status: 403 });
    }
    if (path === threadPath && method === "PATCH") {
      archived = (body as { archived: boolean }).archived;
      return new Response(null, { status: 200 });
    }
    if (path === cardPath && archived) return Response.json({ message: "Thread is archived", code: 50083 }, { status: 400 });
    if (path === cardPath && method === "PATCH") return new Response(null, { status: editStatuses.shift() ?? 200 });
    if (path === original && method === "PATCH") return new Response(null, { status: 200 });
    if (path !== callback || method !== "POST") return new Response(null, { status: 404 });
    // Model the documented response forms; do not accept any arbitrary callback as a 204.
    const { type, data } = JSON.parse(String(init?.body));
    const valid = type === 4 && data?.flags === 64 ||
      type === 6 && data === undefined || type === 5 && data?.flags === 64 ||
      type === 9 && typeof data?.custom_id === "string";
    return new Response(null, { status: callbackStatus ?? (valid ? 204 : 400) });
  };
  const fake = spyOn(globalThis, "fetch").mockImplementation(Object.assign(fakeFetch, {
    preconnect: () => { throw new Error("unexpected Discord preconnect"); },
  }));
  restoreFetch = () => fake.mockRestore();
});

afterEach(() => {
  restoreFetch();
  keys.forEach((key, i) => {
    const value = previous[i];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  });
  try {
    // Every case exercises the deployed adapter against an immutable fork directory.
    expect(readdirSync(fork).sort()).toEqual(Object.keys(originals).sort());
    for (const [file, bytes] of Object.entries(originals)) {
      expect(readFileSync(join(fork, file))).toEqual(Buffer.from(bytes));
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const callback = "https://discord.com/api/v10/interactions/555/fake-interaction/callback";
const threadPath = "https://discord.com/api/v10/channels/123";
const cardPath = `${threadPath}/messages/456`;
const original = "https://discord.com/api/v10/webhooks/111/fake-interaction/messages/@original";
const click = {
  id: "555", application_id: "111", token: "fake-interaction", type: 3, data: { custom_id: "q:Q42:0" },
  message: { id: question.message, channel_id: question.channel }, member: { user: { id: owner } },
  channel: { id: "321", type: 11 },
} satisfies Interaction;
const other = { ...click, data: { custom_id: "q:Q42:other" } };
const modal = {
  id: click.id, application_id: click.application_id, token: click.token, type: 5, user: { id: owner },
  data: { custom_id: "m:Q42", components: [{ type: 1, components: [
    { type: 4, custom_id: "answer", value: "  A custom answer  " },
  ] }] },
} satisfies Interaction;

const labelModal = { ...modal, data: { ...modal.data, components: [{ type: 18, id: 1,
  component: { type: 4, custom_id: "answer", value: "  A custom answer  " },
}] } };
const receipt = () => join(state, "fork-answers", "Q42.json");

type Drawn = { readonly components: readonly [{ readonly components: readonly {
  readonly type: number; readonly content?: string; readonly accessory?: object; readonly components?: readonly object[];
}[] }] };
const drawn = (request = requests.at(-1)) => (request?.body as Drawn).components[0].components;
const lock = (label: string, custom_id: string, style = 2) => ({ type: 2, style, label, custom_id, disabled: true });

test("an answered fork card is closed in dori once the card shows the answer, and a failure there keeps the delivered answer", async () => {
  const settled: unknown[] = [];
  const settle = async (id: string, answer: string) => { settled.push([id, answer, requests.at(-1)?.path]); };
  expect(await handleInteraction(click, { ...deps, settle })).toBe(true);
  expect(settled).toEqual([["Q42", "First", cardPath]]);
  rmSync(receipt());
  const failing = handleInteraction(modal, { ...deps, settle: resolveInDori((() => ({ exited: Promise.resolve(4) })) as unknown as typeof Bun.spawn) });
  const error = await failing.catch((cause: unknown) => cause);
  expect(cardFailure(error)).toBe("AnswerError: answered card stays open in dori: CardError: dori resolve exited 4");
  expect(delivered.at(-1)?.text).toBe("[ANSWER card=Q42 text=A custom answer]");
  expect(existsSync(receipt())).toBe(true);
});

test("dori resolve is called with an answer that may look like an option", async () => {
  const calls: unknown[] = [];
  await resolveInDori(((argv: string[]) => { calls.push(argv.slice(2)); return { exited: Promise.resolve(0) }; }) as unknown as typeof Bun.spawn)("Q42", "--no");
  expect(calls).toEqual([["resolve", "Q42", "--answer=--no"]]);
});

test("fork button answer shows the pick on the card without posting another Discord message", async () => {
  expect(await handleInteraction(click, deps)).toBe(true);
  expect(delivered).toEqual([{ text: line, from: "discord" }]);
  expect(requests).toEqual([{ method: "POST", path: callback, body: { type: 6 } },
    { method: "PATCH", path: cardPath, body: {
    flags: 32768, components: [{ type: 17, accent_color: expect.any(Number), components: [
      { type: 10, content: `✅ **Q42** ${question.text}` },
      { type: 9, components: [{ type: 10, content: "**1.** First" }], accessory: lock("✅ 1", "q:Q42:0", 3) },
      { type: 9, components: [{ type: 10, content: "**2.** Second" }], accessory: lock("2", "q:Q42:1") },
      { type: 1, components: [lock("직접 입력", "q:Q42:other")] },
      { type: 10, content: expect.stringMatching(/^형 선택: \*\*1\. First\*\* · \d\d-\d\d \d\d:\d\d$/) },
    ] }], allowed_mentions: { parse: [] },
  } }]);
  expect(JSON.parse(readFileSync(receipt(), "utf8")).answer).toBe(line);
});

test.each([
  ["non-owner pick", { ...click, member: { user: { id: "111" } } }],
  ["non-owner other", { ...other, member: { user: { id: "111" } } }],
  ["non-owner modal", { ...modal, user: { id: "111" } }],
  ["an unknown card", { ...click, data: { custom_id: "q:Q99:0" } }],
  ["an invalid option", { ...click, data: { custom_id: "q:Q42:2" } }],
] satisfies [string, Interaction][])("acknowledges %s privately with no handoff", async (_name, event) => {
  expect(await handleInteraction(event, deps)).toBe(true);
  expect(delivered).toEqual([]);
  expect(requests).toMatchObject([{ body: { type: 4, data: { flags: 64 } } }]);
});

test("ignores a copied button on a different message", async () => {
  expect(await handleInteraction({ ...click, message: { ...click.message, id: "457" } }, deps)).toBe(false);
  expect(requests).toEqual([]);
  expect(delivered).toEqual([]);
});

test.each([
  { ...question, status: "answered" },
  { ...question, answer: "Earlier" },
])("does not hand off if the fork record is closed or already has an answer", async (record) => {
  seed([record]);
  await handleInteraction(click, deps);
  expect(delivered).toEqual([]);
  expect(requests).toMatchObject([{ body: { type: 4, data: { flags: 64 } } }]);
});

test("a duplicate fork click cannot hand off or update again", async () => {
  await handleInteraction(click, deps);
  await handleInteraction({ ...click, data: { custom_id: "q:Q42:1" } }, deps);
  expect(delivered).toEqual([{ text: line, from: "discord" }]);
  expect(requests).toMatchObject([{ body: { type: 6 } }, { method: "PATCH" }, { body: { type: 4, data: { flags: 64 } } }]);
  expect(JSON.parse(readFileSync(join(state, "fork-answers", "Q42.json"), "utf8")).answer).toBe(line);
});

test("shadow fork pick hands off without non-GET requests", async () => {
  await handleInteraction(click, { ...deps, shadow: true });
  expect(delivered).toEqual([{ text: line, from: "discord" }]);
  expect(requests.filter(({ method }) => method !== "GET")).toEqual([]);
});

test("other opens the fork modal in live mode without recording an answer", async () => {
  expect(await handleInteraction(other, deps)).toBe(true);
  expect(delivered).toEqual([]);
  expect(requests).toMatchObject([{ method: "POST", path: callback, body: {
    type: 9, data: { custom_id: "m:Q42", components: [
      { type: 1, components: [{ type: 4, custom_id: "answer" }] },
    ] },
  } }]);
});

test("other opens no modal in shadow mode", async () => {
  expect(await handleInteraction(other, { ...deps, shadow: true })).toBe(true);
  expect(delivered).toEqual([]);
  expect(requests.filter(({ method }) => method !== "GET")).toEqual([]);
});

test("owner modal submission reads the answer input and shares the pick deduplication", async () => {
  expect(await handleInteraction(modal, deps)).toBe(true);
  await handleInteraction(click, deps);
  expect(delivered).toEqual([{ text: "[ANSWER card=Q42 text=A custom answer]", from: "discord" }]);
  expect(requests.map(({ body }) => body)).toMatchObject([
    { type: 5, data: { flags: 64 } },
    { flags: 32768 },
    { content: "Answer received." },
    { type: 4, data: { content: expect.stringContaining("already been recorded"), flags: 64 } },
  ]);
});

test.each([["legacy", modal], ["label", labelModal]] as const)("fork %s modal defers, saves, hands off, then folds", async (_name, payload) => {
  const statuses: number[] = [];
  const handoff = async (text: string, from: string) => {
    expect(statuses).toEqual([204]);
    expect(requests).toEqual([{ method: "POST", path: callback, body: { type: 6 } }]);
    expect(JSON.parse(readFileSync(receipt(), "utf8")).answer).toBe(text);
    return deps.handoff(text, from);
  };
  await handleInteraction({ ...payload, message: click.message }, { ...deps, handoff, callbackStatus: status => {
    expect(existsSync(receipt())).toBe(false);
    statuses.push(status);
  } });
  expect(delivered).toEqual([{ text: "[ANSWER card=Q42 text=A custom answer]", from: "discord" }]);
  expect(requests[1]).toMatchObject({ method: "PATCH", path: cardPath });
  expect(drawn().at(-2)?.components).toEqual([lock("✅ 직접 입력", "q:Q42:other", 3)]);
  expect(drawn().at(-1)?.content).toStartWith("형 선택: **A custom answer** · ");
});

test.each(["ACK", "edit"])("fork modal saves and hands off despite Discord %s failure", async (stage) => {
  if (stage === "ACK") callbackStatus = 400;
  else editStatuses = [500];
  const event = { ...modal, message: click.message };
  await expect(handleInteraction(event, deps)).rejects.toThrow(`Discord request failed (HTTP ${stage === "ACK" ? 400 : 500})`);
  expect(delivered).toEqual([{ text: "[ANSWER card=Q42 text=A custom answer]", from: "discord" }]);
  expect(JSON.parse(readFileSync(receipt(), "utf8")).answer).toBe(delivered[0]?.text);
  expect(requests.filter(({ method }) => method === "PATCH")).toHaveLength(1);
});

test("a refused callback still leaves the pick on the card once Discord takes edits again", async () => {
  callbackStatus = 503;
  editStatuses = [503, 503];
  await expect(handleInteraction(click, { ...deps, editRetryMs: [0, 0] })).rejects.toThrow("interaction ACK failed");
  expect(delivered).toEqual([{ text: line, from: "discord" }]);
  expect(requests.filter(({ path }) => path === cardPath)).toHaveLength(3);
  expect(drawn().at(-1)?.content).toStartWith("형 선택: **1. First** · ");
});

test("an edit Discord rejects for good is not repeated", async () => {
  editStatuses = [404];
  await expect(handleInteraction(click, { ...deps, editRetryMs: [0, 0] })).rejects.toThrow("Discord answer edit failed");
  expect(requests.filter(({ path }) => path === cardPath)).toHaveLength(1);
});

test("a card in an archived thread shows the pick once the thread is opened", async () => {
  archived = true;
  expect(await handleInteraction(click, deps)).toBe(true);
  expect(requests.map(({ path }) => path)).toEqual([callback, cardPath, threadPath, cardPath]);
  expect(drawn().at(-1)?.content).toStartWith("형 선택: **1. First** · ");
  expect(archived).toBe(false);
});

test("a stopping intake gives up a waiting edit", async () => {
  const stop = new AbortController();
  editStatuses = [503];
  const handled = handleInteraction(click, { ...deps, editRetryMs: [3_600_000], signal: stop.signal });
  stop.abort();
  await expect(handled).rejects.toThrow("Discord answer edit failed");
});

test("options too long to redraw fold into the answer alone", async () => {
  seed([{ ...question, options: ["First", ...Array.from({ length: 4 }, () => "y".repeat(990))] }]);
  await handleInteraction(click, deps);
  expect(drawn()).toEqual([{ type: 10, content: expect.stringMatching(/^✅ \*\*Q42\*\* [^]*\n→ \*\*1\. First\*\*$/) }]);
});

test("fork modal keeps the receipt but never folds when handoff fails", async () => {
  const handoff: CardDeps["handoff"] = async (text) => {
    expect(JSON.parse(readFileSync(receipt(), "utf8")).answer).toBe(text);
    throw new Error(`send lead exited 7: ${text} private stderr`);
  };
  const event = { ...labelModal, message: click.message };
  const failure = await handleInteraction(event, { ...deps, handoff }).catch((error: unknown) => error);
  expect(cardFailure(failure)).toBe("AnswerError: answer handoff failed: Error: send lead exited 7");
  expect(requests).toEqual([{ method: "POST", path: callback, body: { type: 6 } }]);
  await handleInteraction(event, deps);
  expect(delivered).toEqual([]);
});

test("fork modal does not fold or hand off when saving fails", async () => {
  writeFileSync(state, "");
  const failure = await handleInteraction({ ...modal, message: click.message }, deps).catch((error: unknown) => error);
  expect(cardFailure(failure)).toBe("AnswerError: answer receipt write failed: Error: ENOTDIR");
  expect(requests).toEqual([{ method: "POST", path: callback, body: { type: 6 } }]);
  expect(delivered).toEqual([]);
});

test("reply lookup matches a fork card by channel or thread and records its text answer once", async () => {
  seed({ Q42: question });
  const log = join(root, "handoffs.jsonl");
  process.env.DORI_TOOLS_SHADOW = log;
  expect(findCardIdByMessage(question.channel, question.message)).toBe("Q42");
  expect(findCardIdByMessage("125", question.message)).toBeUndefined();
  const id = findCardIdByMessage(question.thread, question.message);
  if (!id) throw new Error("fork card not found by thread");
  expect(await answerFromText(id, "Reply from the owner")).toBe(true);
  expect(await answerFromText(id, "Duplicate")).toBe(false);
  expect(readFileSync(log, "utf8").trim().split("\n").map((entry) => JSON.parse(entry))).toEqual([
    { at: expect.any(Number), from: "discord", text: "[ANSWER card=Q42 text=Reply from the owner]" },
  ]);
  expect(requests).toEqual([]);
});

test("ignores fork IDs when fork support is disabled", async () => {
  delete process.env.DORI_TOOLS_FORK_CARDS;
  expect(await handleInteraction(click, deps)).toBe(false);
  expect(delivered).toEqual([]);
  expect(requests).toEqual([]);
});

// Exercise the live-mode handler, but intercept every transport. This is the route
// that previously delegated the only initial response to the gate at localhost.
for (const fault of ["down", "refusing", "slow"] as const) {
  test.each([
    ["numbered", click, 6, line],
    ["open modal", other, 9, undefined],
    ["submit modal", { ...labelModal, message: click.message, channel: click.channel }, 6, "[ANSWER card=Q42 text=A custom answer]"],
  ] as const)(`intake ACKs %s with gate ${fault}`, async (_label, event, type, answer) => {
    gateFault = fault;
    const start = performance.now();
    const acknowledgments: number[] = [];
    expect(await handleInteraction(event, { ...deps, callbackStatus: status => {
      expect(status).toBe(204);
      acknowledgments.push(performance.now() - start);
      expect(delivered).toHaveLength(0);
      expect(existsSync(receipt())).toBe(false);
    } })).toBe(true);
    expect(acknowledgments).toHaveLength(1);
    expect(acknowledgments[0]!).toBeLessThan(3_000);
    expect(requests.map(r => r.path)).toEqual(answer ? [callback, cardPath] : [callback]);
    expect(requests[0]?.body).toMatchObject({ type });
    expect(delivered.map(r => r.text)).toEqual(answer ? [answer] : []);
    if (answer) expect(JSON.parse(readFileSync(receipt(), "utf8")).answer).toBe(answer);
  });
}
