// What was missed while there was no connection, or could not be taken in at once: fetched later, in order, never passed over.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, rmdirSync } from "node:fs";
import { cleanScratch, fakeKakao, inbox, json, MIN, msg, offline, setup, watch } from "./fixtures/kakao-watch.ts";

afterEach(cleanScratch);

test("missed messages that cannot be fetched at first are fetched again on the same connection, and a message pushed meanwhile waits for them", async () => {
  const o = setup({ rooms: { R: { id: "100" } }, cursors: { "100": "5" } });
  const k = fakeKakao({ "100": [msg("6", 2, "missed")] });
  k.failPages["100"] = 2;
  const w = watch(o, k);
  await w.pass(1000);
  k.arrive("100", msg("7", 2, "live"));
  await w.pass(1000);
  expect([inbox(o), json(o.cursors)]).toEqual([[], { "100": "5" }]);
  await w.pass(MIN);
  expect([inbox(o).map((r) => r.id), k.at.length, w.kinds().filter((l) => l === "KAKAO_POLL_FAIL").length]).toEqual([["6", "7"], 1, 1]);
  await w.quit();
  // KakaoTalk may bring only the newer of the missed ones: what was pushed before them is still taken in
  const o2 = setup({ rooms: { R: { id: "100" } }, cursors: { "100": "5" } });
  const k2 = fakeKakao({});
  k2.failPages["100"] = 1;
  const w2 = watch(o2, k2);
  await w2.pass(1000);
  for (const id of ["6", "7"]) k2.arrive("100", msg(id, 2, "live"));
  k2.rooms["100"]?.shift();
  await w2.pass(MIN);
  expect(inbox(o2).map((r) => r.id)).toEqual(["6", "7"]);
  await w2.quit();
});

test("when they cannot be fetched at all the gap is said once and new messages come in; a connection that ends first leaves them to the next login", async () => {
  const o = setup({ rooms: { R: { id: "100" } }, cursors: { "100": "5" } });
  const k = fakeKakao({ "100": [msg("6", 2, "missed")] });
  k.failPages["100"] = 3;
  const w = watch(o, k);
  await w.pass(1000);
  k.arrive("100", msg("7", 2, "live"));
  k.event("disconnected");
  await w.pass(10 * MIN);
  expect(inbox(o).map((r) => r.id)).toEqual(["6", "7"]);
  k.failPages["100"] = 99;
  k.event("disconnected");
  await w.pass(5 * MIN);
  k.arrive("100", msg("8", 2, "later"));
  await w.pass(5 * MIN);
  k.arrive("100", msg("9", 2, "last"));
  await w.pass(MIN);
  expect([inbox(o).map((r) => r.id), w.lines.filter((l) => l.startsWith("KAKAO_MISSED_FAIL")).length]).toEqual([["6", "7", "8", "9"], 1]);
  await w.quit();
});

test("a long absence is fetched to its end, page by page", async () => {
  const o = setup({ rooms: { R: { id: "100" } }, cursors: { "100": "5" } });
  const k = fakeKakao({ "100": Array.from({ length: 2500 }, (_, i) => msg(String(6 + i), i === 2499 ? 2 : 9, "x")) });
  const w = watch(o, k);
  await w.pass(MIN);
  expect([inbox(o).map((r) => r.id), json(o.cursors), k.calls.filter((c) => c.startsWith("page")).length]).toEqual([["2505"], { "100": "2505" }, 25]);
  await w.quit();
});

test("a room known from before that the login brings back, whose messages cannot be fetched at first, is not passed over by a push", async () => {
  const o = setup({ cursors: { "400": "5" } });
  const k = fakeKakao({ "400": [msg("6", 2, "before")] }, [], [{ chat_id: "400", display_name: "Back" }]);
  k.failPages["400"] = 1;
  const w = watch(o, k);
  await w.pass(1000);
  k.arrive("400", msg("7", 2, "after"));
  await w.pass(MIN);
  expect(inbox(o).map((r) => r.id)).toEqual(["6", "7"]);
  await w.quit();
});

test("a room KakaoTalk refuses is asked once a login and named as that, not as missed messages", async () => {
  const o = setup({ rooms: { Gone: { id: "300" }, R: { id: "100" } }, cursors: { "300": "5", "100": "5" } });
  const k = fakeKakao({ "100": [msg("6", 2, "hi")] });
  k.shut.add("300");
  const w = watch(o, k);
  await w.pass(10 * MIN);
  expect([k.calls.filter((c) => c.startsWith("page 300")).length, w.kinds().filter((l) => /^KAKAO_(ROOM_REFUSED|MISSED_FAIL|POLL_FAIL)$/.test(l ?? "")), k.at.length, inbox(o).map((r) => r.id)]).toEqual([1, ["KAKAO_ROOM_REFUSED"], 1, ["6"]]);
  await w.quit();
});

test("a burst in a room never seen before comes in whole, though the room is asked for its latest messages meanwhile", async () => {
  const o = setup({});
  const k = fakeKakao({});
  const w = watch(o, k);
  await w.pass(MIN);
  for (let i = 1; i <= 40; i++) k.arrive("400", msg(String(i), 2, "x", w.time.now() / 1000));
  await w.pass(MIN);
  expect(inbox(o).map((r) => Number(r.id))).toEqual(Array.from({ length: 40 }, (_, i) => i + 1));
  await w.quit();
});

test("a message that cannot be written down is not passed over: its room waits, for as long as it takes, and nothing is logged in again for it", async () => {
  const o = setup({ rooms: { R: { id: "100" } }, cursors: { "100": "5" } });
  const k = fakeKakao({ "100": [msg("5", 2, "old")] });
  const w = watch(o, k);
  await w.pass(MIN);
  mkdirSync(o.inbox); // no row can be appended to a folder, as on a full disk
  k.arrive("100", msg("6", 2, "first"));
  await w.pass(1000);
  k.arrive("100", msg("7", 2, "second"));
  await w.pass(60 * MIN);
  expect([w.state.cursors["100"], k.at.length, w.lines.some((l) => l.startsWith("KAKAO_MISSED_FAIL"))]).toEqual(["5", 1, false]);
  rmdirSync(o.inbox);
  await w.pass(6 * MIN);
  expect([inbox(o).map((r) => r.id), json(o.cursors)]).toEqual([["6", "7"], { "100": "7" }]);
  await w.quit();
});

test("a new room whose earlier messages cannot be asked for at first still brings the message that opened it", async () => {
  const o = setup({});
  const k = fakeKakao({});
  const w = watch(o, k);
  await w.pass(MIN);
  k.arrive("400", msg("7", 2, "opened it", w.time.now() / 1000), false);
  k.failPages["400"] = 2;
  k.arrive("400", msg("8", 2, "pushed", w.time.now() / 1000));
  await w.pass(MIN);
  expect(inbox(o).map((r) => r.id)).toEqual(["7", "8"]);
  await w.quit();
});

test("a message that cannot be written as its connection ends is not passed over by the one after it", async () => {
  const o = setup({ rooms: { R: { id: "100" } }, cursors: { "100": "5" } });
  const k = fakeKakao({});
  const w = watch(o, k);
  await w.pass(MIN);
  mkdirSync(o.inbox);
  k.arrive("100", msg("6", 2, "first"));
  k.arrive("100", msg("7", 2, "second"));
  k.event("disconnected");
  await w.idle();
  rmdirSync(o.inbox);
  await w.pass(5 * MIN);
  expect(inbox(o).map((r) => r.id)).toEqual(["6", "7"]);
  await w.quit();
});

test("a room made while there was no connection is taken in from there, also when that was long ago", async () => {
  const o = setup({ rooms: { R: { id: "100" } }, cursors: { "100": "5" } });
  const k = fakeKakao({}, ["taken", ...Array(7).fill(offline)], [{ chat_id: "400", display_name: "New" }]);
  const w = watch(o, k);
  await w.pass(MIN);
  k.event("disconnected");
  await w.pass(MIN);
  k.arrive("400", msg("7", 2, "opened it", w.time.now() / 1000), false);
  await w.pass(4 * 60 * MIN);
  expect([inbox(o).filter((r) => r.scope === "kakao").map((r) => r.id), w.lines.filter((l) => l.startsWith("KAKAO_SESSION_FAIL")).length]).toEqual([["7"], 1]);
  await w.quit();
});
