import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { defaultDiscordWords } from "../src/config.ts";
import { Discord } from "../src/messenger/discord.ts";
import { QuestionCards, QuestionStore } from "../src/messenger/discord-cards.ts";
import type { Http } from "../src/messenger/http.ts";
import { fakeClock, withState } from "./fakes.ts";

let state: ReturnType<typeof withState>;
afterEach(() => state?.done());

const setup = async (posted: unknown[]) => {
  state = withState();
  const methods: string[] = [];
  const http: Http = async (req) => {
    methods.push(req.method);
    return { status: 200, headers: {}, body: JSON.stringify(req.method === "GET" ? { components: posted } : { id: "900" }) };
  };
  const store = new QuestionStore(`${state.dir}/discord`);
  const cards = new QuestionCards(new Discord(http, fakeClock(0), "bot"), store, { channel: "2", owner: "1", words: defaultDiscordWords }, () => 0);
  await cards.ask("Ship?", ["Yes"]);
  return { cards, store, methods };
};

const card = (disabled: boolean) => [{ type: 17, components: [{ type: 9, accessory: { type: 2, style: 3, disabled } }, { type: 1, components: [{ type: 2, disabled }] }] }];

test.each([
  ["its buttons locked", card(true)],
  ["folded into text", [{ type: 17, components: [{ type: 10, content: "✅ **Q1** Ship?\n→ **1. Yes**" }] }]],
])("a card dori-tools intake answered (%s) is not repainted, is logged as answered, and a second resolve finds it", async (_shape, posted) => {
  const { cards, store, methods } = await setup(posted);
  expect(await cards.resolve("Q1")).toBe("kept");
  expect(methods).toEqual(["POST", "GET"]);
  expect(JSON.parse(readFileSync(store.answersFile, "utf8"))).toMatchObject({ id: "Q1", answer: "answered", answerKind: "reply" });
  expect(store.all()).toEqual([]);
  expect(await cards.resolve("Q1")).toBe("already");
});

test("--answer on a card dori-tools intake answered is logged without repainting the card", async () => {
  const { cards, store, methods } = await setup(card(true));
  expect(await cards.resolve("Q1", "Yes, today")).toBe("kept");
  expect(methods).toEqual(["POST", "GET"]);
  expect(JSON.parse(readFileSync(store.answersFile, "utf8"))).toMatchObject({ id: "Q1", answer: "Yes, today", answerKind: "reply" });
});

test("a card still open is closed without an answer", async () => {
  const { cards, store, methods } = await setup(card(false));
  expect(await cards.resolve("Q1")).toBe("folded");
  expect(methods).toEqual(["POST", "GET", "PATCH"]);
  expect(JSON.parse(readFileSync(store.answersFile, "utf8"))).toMatchObject({ id: "Q1", answerKind: "closed" });
});
