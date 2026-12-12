import { expect, test } from "bun:test";
import { LOAD_WINDOW_MS, loadingReserveKb } from "../src/heavy-reserve.ts";

const G = 1024 ** 2;
const NOW = Date.parse("2026-12-11T06:00:00Z");
const MIN = 60_000;

test("a docker server that loaded holds nothing, at once with a baseline and after the window without one", () => {
  const server = { memKb: 78 * G, usedKb: 14 * 1024, since: NOW - 5 * MIN };
  expect(loadingReserveKb([{ ...server, claimAvailKb: 95 * G }], 16 * G, NOW)).toBe(0);
  expect(loadingReserveKb([server], 16 * G, NOW)).toBe(78 * G - 14 * 1024);
  expect(loadingReserveKb([{ ...server, since: 0 }], 16 * G, NOW)).toBe(78 * G - 14 * 1024);
  expect(loadingReserveKb([{ ...server, since: NOW - LOAD_WINDOW_MS }], 16 * G, NOW)).toBe(0);
});

test("memory another process took is not counted as a loading job's load (reviews of #637)", () => {
  // Given: a 78G job loaded nothing while a lane took 20G
  expect(loadingReserveKb([{ memKb: 78 * G, usedKb: 0, since: NOW - 5 * MIN, claimAvailKb: 95 * G }], 75 * G, NOW)).toBe(78 * G);
  // Given: a 10G job loaded and something else took 40G before a 35G job claimed at 50G, which has loaded nothing yet
  const first = { memKb: 10 * G, usedKb: 0, since: NOW - 3 * MIN, claimAvailKb: 100 * G };
  const second = { memKb: 35 * G, usedKb: 0, since: NOW - 1 * MIN, claimAvailKb: 50 * G };
  expect(loadingReserveKb([first, second], 50 * G, NOW)).toBe(45 * G);
  // Given: a 70G docker job past the window; a 20G job claimed beside it while it was still held, so its baseline is net
  const beside = { memKb: 20 * G, usedKb: 0, since: NOW - 25 * MIN, claimAvailKb: 100 * G - 70 * G };
  expect(loadingReserveKb([{ memKb: 70 * G, usedKb: 0, since: NOW - LOAD_WINDOW_MS - MIN, claimAvailKb: 100 * G }, beside], 30 * G, NOW)).toBe(20 * G);
  // Given: a visible 40G job at 10G, and a 30G docker job claimed after it that loaded and aged out: its fall is its own
  const visible = { memKb: 40 * G, usedKb: 10 * G, since: NOW - 33 * MIN, claimAvailKb: 100 * G };
  const docker = { memKb: 30 * G, usedKb: 14 * 1024, since: NOW - 32 * MIN, claimAvailKb: 60 * G };
  expect(loadingReserveKb([visible, docker], 60 * G, NOW)).toBe(30 * G);
});

test("past the window a job whose own tree shows its memory keeps the rest held, and a slot without a baseline falls back to the trees", () => {
  expect(loadingReserveKb([{ memKb: 40 * G, usedKb: 10 * G, since: NOW - 3 * LOAD_WINDOW_MS }], 20 * G, NOW)).toBe(30 * G);
  const withBase = { memKb: 78 * G, usedKb: 0, since: NOW - 5 * MIN, claimAvailKb: 100 * G };
  expect(loadingReserveKb([withBase, { memKb: 5 * G, usedKb: 0, since: NOW - 4 * MIN }], 5 * G, NOW)).toBe(83 * G);
});
