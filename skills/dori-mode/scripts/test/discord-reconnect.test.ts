import { expect, test } from "bun:test";
import { DiscordReconnect } from "../src/messenger/discord-reconnect.ts";

const DAY_MS = 24 * 60 * 60_000;

test("every close code Discord marks do-not-reconnect is a refusal: 5 min, doubled up to 1 h, noted once until READY", () => {
  for (const code of [4004, 4010, 4011, 4012, 4013, 4014]) {
    const reconnect = new DiscordReconnect(() => 0);
    const tries = Array.from({ length: 5 }, () => reconnect.closed(code));
    expect(tries.map((r) => r.waitMs / 60_000)).toEqual([5, 10, 20, 40, 60]);
    expect(tries.map((r) => r.note !== undefined)).toEqual([true, false, false, false, false]);
    reconnect.ready();
    expect(reconnect.closed(code).note).toBeDefined();
  }
});

test("each refusal says what fixes it: the token, the intent switch, or a newer listener", () => {
  const note = (code: number) => new DiscordReconnect(() => 0).closed(code).note;
  expect(note(4004)).toContain("DORI_DISCORD_TOKEN");
  expect(note(4014)).toContain("Message Content Intent");
  for (const code of [4010, 4011, 4012, 4013]) expect(note(code)).toContain("Update the listener");
});

test("connections that identify and drop all day stay under half of Discord's 1,000 identifies; the first 19 keep the usual pace", () => {
  let now = 0;
  const reconnect = new DiscordReconnect(() => now);
  const waits: number[] = [];
  while (now < DAY_MS) {
    reconnect.identified();
    reconnect.ready();
    const { waitMs } = reconnect.closed(4000);
    waits.push(waitMs);
    now += waitMs;
  }
  expect(waits.slice(0, 20)).toEqual([...Array.from({ length: 19 }, () => 1000), 5 * 60_000]);
  expect(waits.length).toBeLessThan(500);
});

test("a dead network, which never identifies, keeps the 10 s pace however long it lasts", () => {
  const reconnect = new DiscordReconnect(() => 0);
  const waits = Array.from({ length: 200 }, () => reconnect.closed(1006).waitMs);
  expect(Math.max(...waits)).toBe(10_000);
});
