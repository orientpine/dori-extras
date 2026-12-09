import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { answerFromText, findCardIdByMessage, handleInteraction } from "../src/cards/index.ts";
import type { CardDeps, Interaction } from "../src/cards/index.ts";

const question = {
  id: "Q42", text: "x".repeat(80) + " not in handoff", options: ["First", "Second"],
  channel: "123", thread: "124", message: "456", status: "open",
};
const line = `[ANSWER card=Q42 q=${"x".repeat(80)} pick=1 First by=owner msg=456]`;
const owner = "789";
const keys = ["DORI_TOOLS_STATE", "DORI_TOOLS_FORK_CARDS", "DORI_TOOLS_SHADOW"] as const;
const delivered: { text: string; from: string }[] = [];
const requests: { method: string; path: string; body: unknown }[] = [];
const deps: CardDeps = { owner, shadow: false, handoff: async (text, from) => {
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
  delete process.env.DORI_TOOLS_SHADOW;
  seed({ seq: 42, questions: [question] });
  requests.length = 0;
  delivered.length = 0;
  callbackStatus = undefined;
  const fakeFetch = async (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const path = String(url);
    const method = init?.method ?? "GET";
    const body: unknown = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    requests.push({ method, path, body });
    if (path !== callback || method !== "POST") return new Response(null, { status: 404 });
    // Model the documented response forms; do not accept any arbitrary callback as a 204.
    const { type, data } = JSON.parse(String(init?.body));
    const valid = type === 4 && data?.flags === 64 ||
      type === 7 && data?.flags === 32768 && data?.components?.[0]?.type === 17 && !("content" in data) ||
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
const click = {
  id: "555", token: "fake-interaction", type: 3, data: { custom_id: "q:Q42:0" },
  message: { id: question.message, channel_id: question.channel }, member: { user: { id: owner } },
} satisfies Interaction;
const other = { ...click, data: { custom_id: "q:Q42:other" } };
const modal = {
  id: click.id, token: click.token, type: 5, user: { id: owner },
  data: { custom_id: "m:Q42", components: [{ type: 1, components: [
    { type: 4, custom_id: "unrelated", value: "Wrong input" },
    { type: 4, custom_id: "answer", value: "  A custom answer  " },
  ] }] },
} satisfies Interaction;

test("fork index zero hands off pick one and updates the original V2 card", async () => {
  expect(await handleInteraction(click, deps)).toBe(true);
  expect(delivered).toEqual([{ text: line, from: "discord" }]);
  expect(requests).toEqual([{ method: "POST", path: callback, body: {
    type: 7, data: { flags: 32768, components: [{ type: 17, components: [
      { type: 10, content: expect.stringContaining("→ **1. First**") },
    ] }], allowed_mentions: { parse: [] } },
  } }]);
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
  expect(requests.map(({ body }) => body)).toMatchObject([{ type: 7 }, { type: 4, data: { flags: 64 } }]);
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
    { type: 4, data: { content: "Answer received.", flags: 64 } },
    { type: 4, data: { content: expect.stringContaining("already been answered"), flags: 64 } },
  ]);
});

test.each([click, { ...modal, message: click.message }, modal])("fork callback precedes receipt and handoff", async (event) => {
  const statuses: number[] = [];
  const handoff = async (text: string, from: string) => {
    expect(statuses).toEqual([204]);
    expect(requests).toMatchObject([{ method: "POST", path: callback }]);
    await Bun.sleep(event === click ? 5000 : 0);
    return deps.handoff(text, from);
  };
  await handleInteraction(event, { ...deps, handoff, callbackStatus: status => {
    expect(existsSync(join(state, "fork-answers", "Q42.json"))).toBe(false);
    statuses.push(status);
  } });
  expect(delivered).toHaveLength(1);
}, 7000);

test("a rejected callback logs the HTTP status, leaves no answer, and allows retry", async () => {
  const statuses: number[] = [];
  const logged = { ...deps, callbackStatus: (status: number) => statuses.push(status) };
  callbackStatus = 400;
  await expect(handleInteraction(click, logged)).rejects.toThrow("Discord request failed (HTTP 400)");
  expect(statuses).toEqual([400]);
  expect(delivered).toEqual([]);
  expect(existsSync(join(state, "fork-answers", "Q42.json"))).toBe(false);
  callbackStatus = undefined;
  await handleInteraction(click, logged);
  expect(statuses).toEqual([400, 204]);
  expect(delivered).toHaveLength(1);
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
