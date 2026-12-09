import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { answerFromText, findCardIdByMessage, handleInteraction, type CardDeps } from "../src/cards/index.ts";
import { runCards } from "../src/cards/main.ts";

const channel = "123";
const message = "456";
const owner = "789";
const followupId = "888";
const threadId = "321";
const question = "Which plan?";
const args = ["ask", "--channel", channel, "--question", question, "--option", "Plan A", "--option", "Plan B", "--recommended", "2"];

type Button = { readonly type: number; readonly custom_id: string; readonly label: string; readonly style: number };
type Payload = {
  readonly type?: number;
  readonly allowed_mentions?: object;
  readonly content?: string;
  readonly components?: readonly { readonly type: number; readonly components: readonly Button[] }[];
  readonly data?: Payload & { readonly flags?: number };
};
type Request = { readonly method: string; readonly url: string; readonly auth: string | null; readonly body: Payload };

let state: string;
const requests: Request[] = [];
const delivered: { text: string; from: string }[] = [];
const deps: CardDeps = { owner, shadow: false, handoff: async (text, from) => {
  delivered.push({ text, from });
  return "QUEUED";
} };
const keys = ["DORI_TOOLS_STATE", "DORI_TOOLS_SHADOW", "DORI_DISCORD_TOKEN"] as const;
let previous: readonly (string | undefined)[];
let restoreFetch: () => void;

beforeEach(() => {
  state = mkdtempSync(join(tmpdir(), "dori-cards-"));
  previous = keys.map((key) => process.env[key]);
  process.env.DORI_TOOLS_STATE = state;
  process.env.DORI_DISCORD_TOKEN = "fake-token";
  delete process.env.DORI_TOOLS_SHADOW;
  requests.length = 0;
  delivered.length = 0;
  const fakeFetch = async (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const request = {
      method: init?.method ?? "GET",
      url: String(url),
      auth: new Headers(init?.headers).get("Authorization"),
      body: typeof init?.body === "string" ? JSON.parse(init.body) : {},
    };
    requests.push(request);
    if (request.url === `https://discord.com/api/v10/channels/${channel}/messages` && request.method === "POST") {
      return Response.json({ id: message });
    }
    if (request.url === `https://discord.com/api/v10/channels/${channel}` && request.method === "GET") {
      return Response.json({ guild_id: "999" });
    }
    if (/^https:\/\/discord\.com\/api\/v10\/interactions\/\d+\/fake-interaction\/callback$/.test(request.url) &&
        request.method === "POST") return new Response(null, { status: 204 });
    if (request.url === "https://discord.com/api/v10/webhooks/111/fake-interaction/messages/@original" &&
        request.method === "PATCH") return new Response(null, { status: 200 });
    if (request.url === "https://discord.com/api/v10/webhooks/111/fake-interaction?wait=true" &&
        request.method === "POST") return Response.json({ id: followupId, channel_id: threadId });
    return new Response(null, { status: 404 });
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
  rmSync(state, { recursive: true, force: true });
});

async function postedCard(questionText = question) {
  const output = await runCards(args.map((arg) => arg === question ? questionText : arg));
  const cardId = findCardIdByMessage(channel, message);
  const button = requests[0]?.body.components?.[0]?.components[1];
  if (!cardId || !button) throw new Error("ask did not post and record the card");
  const click = {
    id: "555", application_id: "111", token: "fake-interaction", type: 3, data: { custom_id: button.custom_id },
    message: { id: message, channel_id: channel }, member: { user: { id: owner } },
    channel: { id: threadId, type: 11 },
  };
  return { output, cardId, click };
}

test("ask posts one numbered button per option and prints the saved card's link", async () => {
  const { cardId, output } = await postedCard();
  const posts = requests.filter(({ method }) => method === "POST");
  expect(posts).toHaveLength(1);
  expect(posts[0]?.auth).toBe("Bot fake-token");
  expect(posts[0]?.body.content).toContain("1. Plan A\n2. Plan B (Recommended)");
  const buttons = posts[0]?.body.components?.flatMap((row) => row.components);
  expect(buttons?.map(({ type, label, style }) => ({ type, label, style }))).toEqual([
    { type: 2, label: "1", style: 2 }, { type: 2, label: "2 (Recommended)", style: 1 },
  ]);
  expect(output).toBe(`ASKED ${cardId} https://discord.com/channels/999/${channel}/${message}`);
});

test("owner click edits the card once and hands off the numbered choice", async () => {
  const longQuestion = "x".repeat(80) + " omitted from the handoff";
  const { cardId, click } = await postedCard(longQuestion);
  requests.length = 0;

  expect(await handleInteraction(click, deps)).toBe(true);

  expect(delivered).toEqual([{
    text: `[ANSWER card=${cardId} q=${"x".repeat(80)} pick=2 Plan B by=owner msg=${message}]`, from: "discord",
  }]);
  expect(requests).toMatchObject([
    { body: { type: 6 } }, { method: "PATCH", body: { components: [] } },
    { method: "POST", auth: null, url: "https://discord.com/api/v10/webhooks/111/fake-interaction?wait=true" },
  ]);
  expect(requests[1]?.body.content).toContain("→ **2. Plan B**");
});

test("owner answer posts exactly one interaction follow-up and records its id on the card", async () => {
  const { cardId, click } = await postedCard();
  requests.length = 0;

  await handleInteraction(click, deps);

  const followups = requests.filter(({ method, url }) => method === "POST" && url.includes("/webhooks/"));
  expect(followups).toHaveLength(1);
  expect(followups[0]?.body).toEqual({ content: "형 답: Plan B", allowed_mentions: { parse: [] } });
  const saved = JSON.parse(readFileSync(join(state, "cards", `${cardId}.json`), "utf8"));
  expect(saved).toMatchObject({ followupMessageId: followupId, followupChannelId: threadId });
  expect(saved.followupSkipped).toBeUndefined();
});

test.each([{ id: channel, type: 0 }, undefined])("a card outside a thread (%j) gets no follow-up and records the skip", async (where) => {
  const { cardId, click } = await postedCard();
  requests.length = 0;

  await handleInteraction({ ...click, channel: where }, deps);

  expect(delivered).toHaveLength(1);
  expect(requests.filter(({ url }) => url.includes("/webhooks/111/fake-interaction?wait=true"))).toEqual([]);
  const saved = JSON.parse(readFileSync(join(state, "cards", `${cardId}.json`), "utf8"));
  expect(saved.followupSkipped).toBe("not-in-thread");
  expect(saved.followupMessageId).toBeUndefined();
});

test("a repeated owner press in a thread posts one follow-up in total", async () => {
  const { click } = await postedCard();
  requests.length = 0;

  await handleInteraction(click, deps);
  await handleInteraction({ ...click, id: "556" }, deps);

  expect(requests.filter(({ url }) => url.includes("/webhooks/111/fake-interaction?wait=true"))).toHaveLength(1);
});

test("owner modal answer posts the typed text as the follow-up", async () => {
  const { click, cardId } = await postedCard();
  requests.length = 0;

  await handleInteraction({ ...click, type: 5, data: { custom_id: `dori-card:${cardId}`, components: [
    { type: 18, component: { type: 4, custom_id: "answer", value: "Neither plan" } },
  ] } }, deps);

  const followups = requests.filter(({ url }) => url.includes("/webhooks/111/fake-interaction?wait=true"));
  expect(followups.map(({ body }) => body.content)).toEqual(["형 답: Neither plan"]);
});

test("non-owner click is refused without a handoff", async () => {
  const { click } = await postedCard();
  requests.length = 0;

  await handleInteraction({ ...click, member: { user: { id: "111" } } }, deps);

  expect(delivered).toEqual([]);
  expect(requests).toHaveLength(1);
  expect(requests[0]?.body).toMatchObject({ type: 4, data: { flags: 64 } });
  expect(requests.some(({ url }) => url.includes("/webhooks/"))).toBe(false);
});

test("a repeated click is acknowledged without editing or handing off a second time", async () => {
  const { click } = await postedCard();
  await handleInteraction(click, deps);
  requests.length = 0;

  await handleInteraction({ ...click, id: "556" }, deps);

  expect(delivered).toHaveLength(1);
  expect(requests).toMatchObject([{ body: { type: 4, data: { flags: 64 } } }]);
  expect(requests.some(({ url }) => url.includes("/webhooks/"))).toBe(false);
});

test.each([3, 5])("native callback is the first REST call and precedes saving and handoff (type %i)", async (type) => {
  const { click, cardId } = await postedCard();
  requests.length = 0;
  const ev = type === 3 ? click : { ...click, type, data: { custom_id: `dori-card:${cardId}`, components: [
    { type: 18, component: { type: 4, custom_id: "answer", value: "Native answer" } },
  ] } };
  const handoff: CardDeps["handoff"] = async (text, from) => {
    expect(requests).toMatchObject([{ method: "POST", auth: null, body: { type: 6 } }]);
    expect(JSON.parse(readFileSync(join(state, "cards", `${cardId}.json`), "utf8")).answer).toBe(text);
    return deps.handoff(text, from);
  };
  await handleInteraction({ ...ev, type }, { ...deps, handoff, callbackStatus: status => {
    expect(status).toBe(204);
    expect(JSON.parse(readFileSync(join(state, "cards", `${cardId}.json`), "utf8")).answer).toBeUndefined();
  } });
  if (type === 5) expect(requests[1]?.body.content).toContain("Native answer");
  expect(delivered).toHaveLength(1);
});

test("a copied button on a different message is not a recorded card", async () => {
  const { click } = await postedCard();
  requests.length = 0;

  expect(await handleInteraction({ ...click, message: { ...click.message, id: "457" } }, deps)).toBe(false);

  expect(delivered).toEqual([]);
  expect(requests).toEqual([]);
});

test("shadow click records and hands off the same answer without Discord writes", async () => {
  const { cardId, click } = await postedCard();
  const line = `[ANSWER card=${cardId} q=${question} pick=2 Plan B by=owner msg=${message}]`;
  requests.length = 0;

  await handleInteraction(click, { ...deps, shadow: true });

  expect(delivered).toEqual([{ text: line, from: "discord" }]);
  expect(requests.filter(({ method }) => method !== "GET")).toEqual([]);
  expect(JSON.parse(readFileSync(join(state, "cards", `${cardId}.json`), "utf8")).answer).toBe(line);
});

test("ask refuses in shadow without reaching Discord", async () => {
  process.env.DORI_TOOLS_SHADOW = join(state, "handoffs.jsonl");
  await expect(runCards(args)).rejects.toThrow("ask refuses to post in shadow mode");
  expect(requests).toEqual([]);
});

test("an owner text reply closes the card and uses the configured handoff", async () => {
  const { cardId, click } = await postedCard();
  const log = join(state, "handoffs.jsonl");
  process.env.DORI_TOOLS_SHADOW = log;
  requests.length = 0;

  expect(await answerFromText(cardId, "Neither plan")).toBe(true);
  await handleInteraction(click, deps);

  expect(readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line))).toEqual([
    { at: expect.any(Number), from: "discord", text: `[ANSWER card=${cardId} text=Neither plan]` },
  ]);
  expect(delivered).toEqual([]);
  expect(requests).toMatchObject([{ body: { type: 4, data: { flags: 64 } } }]);
});
