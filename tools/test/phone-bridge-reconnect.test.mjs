import { expect, test } from "bun:test";
import { reconnectWaits } from "../phone-bridge/reconnect.mjs";

const tries = (n, waits = reconnectWaits()) => Array.from({ length: n }, () => waits.next());

test("a voice server that restarts is back at the usual 2 s pace; one that stays off is tried once a minute", () => {
  const all = tries(40);
  expect(all.slice(0, 30)).toEqual(Array.from({ length: 30 }, () => 2000));
  expect(all.slice(30)).toEqual([4, 8, 16, 32, 60, 60, 60, 60, 60, 60].map((s) => s * 1000));
});

test("a day with the server off is about 1,500 tries, not 43,200", () => {
  const waits = reconnectWaits();
  let count = 0;
  for (let ms = 0; ms < 86_400_000; ms += waits.next()) count++;
  expect(count).toBeLessThan(1500);
});

test("ready starts over", () => {
  const waits = reconnectWaits();
  tries(40, waits);
  waits.ready();
  expect(waits.next()).toBe(2000);
});
