import { afterEach, expect, test } from "bun:test";
import { type KakaoSession, syncAndMark } from "../../setups/discord-aoe/kakao-core.ts";
import { cleanScratch, fakeKakao, inbox, json, MIN, msg, setup, watch } from "./fixtures/kakao-watch.ts";

afterEach(cleanScratch);
const room = { rooms: { R: { id: "100" } }, cursors: { "100": "5" }, marked: { "100": "5" } };

test("new messages mark their room read once, synced from the last mark, and the unread count confirms it", async () => {
  const o = setup(room);
  const k = fakeKakao({ "100": [msg("5", 2, "old")] });
  const w = watch(o, k);
  await w.pass(MIN);
  for (const id of ["6", "7", "8"]) k.arrive("100", msg(id, 2, "hi"));
  await w.pass(MIN);
  expect([k.marks(), k.calls.filter((c) => c.startsWith("SYNCMSG")), json(o.marked)]).toEqual([["100 8"], ["SYNCMSG 100 5 8"], { "100": "8" }]);
  expect(w.lines.filter((l) => l.startsWith("KAKAO_MARKREAD"))).toEqual(["KAKAO_MARKREAD_OK R 8 server 8"]);
  await w.quit();
});

test("a sync from a read mark below the server's floor (isOK false, minLogId) is sent again from the floor before NOTIREAD, which the server drops otherwise", async () => {
  const calls: string[] = [];
  const session: KakaoSession = {
    syncMessages: async (c, n, cur, max) => (calls.push(`SYNCMSG ${c} ${n} ${cur} ${max}`), { statusCode: 0, body: BigInt(String(cur)) >= 6n ? { isOK: true } : { isOK: false, minLogId: { low: 6, high: 0 } } }),
    markRead: async (c, wm) => (calls.push(`NOTIREAD ${c} ${wm}`), { statusCode: 0, body: { status: 0 } }),
    getChannelInfo: async () => ({ statusCode: 0, body: {} }),
    getConnection: () => null,
  };
  expect(await syncAndMark(session, String, "100", "7", "4", null)).toBe(0);
  expect(calls).toEqual(["SYNCMSG 100 80 4 7", "SYNCMSG 100 80 6 7", "NOTIREAD 100 7"]);
});

test("a channel room (PlusChat) is never marked and gets one SKIP line; an open chat is marked with its link id", async () => {
  const o = setup({ rooms: { C: { id: "100" }, O: { id: "200" } }, cursors: { "100": "5", "200": "5" }, marked: { "100": "5", "200": "5" } });
  const k = fakeKakao({});
  Object.assign(k.types, { "100": "PlusChat", "200": "OM" });
  const w = watch(o, k);
  await w.pass(MIN);
  for (const log of ["6", "7"]) for (const id of ["100", "200"]) k.arrive(id, msg(log, 2, "hi"));
  await w.pass(MIN);
  k.arrive("100", msg("8", 2, "hi"));
  await w.pass(MIN);
  expect([k.marks(), w.kinds().filter((l) => l === "KAKAO_MARKREAD_SKIP").length, json(o.cursors)]).toEqual([["200 7 li 77"], 1, { "100": "8", "200": "7" }]);
  await w.quit();
});

test("a mark the server acks but does not apply is tried again with longer waits, then given up until a newer message", async () => {
  const o = setup(room);
  const k = fakeKakao({});
  k.dropMarks["100"] = 1;
  const w = watch(o, k);
  await w.pass(MIN);
  k.arrive("100", msg("6", 2, "hi"));
  await w.pass(MIN);
  expect(w.lines.filter((l) => l.startsWith("KAKAO_MARKREAD"))).toEqual(["KAKAO_MARKREAD_FAIL R 6 attempt 1, retry in 8s: server read mark missing is behind 6", "KAKAO_MARKREAD_OK R 6 server 6 after 1 failed"]);
  k.dropMarks["100"] = 99;
  k.arrive("100", msg("7", 2, "hi"));
  await w.pass(24 * 60 * MIN);
  expect([w.lines.filter((l) => l.startsWith("KAKAO_MARKREAD_GIVEUP")).length, k.marks().filter((m) => m === "100 7").length, json(o.gaveUp)]).toEqual([1, 5, { "100": "7" }]);
  expect(w.lines.flatMap((l) => /^KAKAO_MARKREAD_FAIL R 7 .*retry in (\d+)s/.exec(l)?.[1] ?? [])).toEqual(["8", "16", "32", "64"]);
  await w.quit();
  // given up over a restart too
  k.dropMarks["100"] = 0;
  const again = watch(o, k, undefined, w.time);
  await again.pass(60 * MIN);
  expect(k.marks().filter((m) => m === "100 7").length).toBe(5);
  k.arrive("100", msg("8", 2, "hi"));
  await again.pass(MIN);
  expect([json(o.marked), json(o.gaveUp), k.at.length]).toEqual([{ "100": "8" }, {}, 2]);
  await again.quit();
});

test("a mark that nothing can confirm, because a newer message came in, is not called confirmed", async () => {
  const o = setup(room);
  const k = fakeKakao({});
  const w = watch(o, k);
  await w.pass(MIN);
  k.arrive("100", msg("6", 2, "hi"));
  k.arrive("100", msg("7", 2, "not pushed yet"), false);
  await w.pass(MIN);
  expect(w.lines.filter((l) => l.startsWith("KAKAO_MARKREAD"))).toEqual(["KAKAO_MARKREAD_SENT R 6 not confirmed: a newer message came in"]);
  await w.quit();
});

test("a room KakaoTalk refuses is not marked again until a newer message; a newer message has its own tries at once", async () => {
  const o = setup(room);
  const k = fakeKakao({});
  const w = watch(o, k);
  await w.pass(MIN);
  k.shut.add("100");
  k.arrive("100", msg("6", 2, "hi"));
  await w.pass(60 * MIN);
  expect(w.lines.filter((l) => l.startsWith("KAKAO_MARKREAD"))).toEqual(["KAKAO_MARKREAD_GIVEUP R 6 KakaoTalk refuses the room (status -401), not marked again until a newer message"]);
  k.shut.clear();
  k.dropMarks["100"] = 4;
  k.arrive("100", msg("7", 2, "hi"));
  await w.pass(MIN);
  k.dropMarks["100"] = 0;
  k.arrive("100", msg("8", 2, "hi"));
  await w.pass(3000);
  expect(w.lines.at(-1)).toBe("KAKAO_MARKREAD_OK R 8 server 8");
  await w.quit();
});

test("a mark that was still to come when the watcher stopped is made after the next login, and its message is not taken in again", async () => {
  const o = setup({ ...room, cursors: { "100": "6" } });
  const k = fakeKakao({ "100": [msg("6", 2, "hi")] });
  const w = watch(o, k);
  await w.pass(MIN);
  expect([k.marks(), json(o.marked), inbox(o)]).toEqual([["100 6"], { "100": "6" }, []]);
  await w.quit();
});

test("an open chat's link id past 2^32 goes with the mark whole, and without one no mark is sent", async () => {
  const o = setup(room);
  const k = fakeKakao({});
  k.types["100"] = "OM";
  k.links["100"] = { low: 77777, high: 1 };
  const w = watch(o, k);
  await w.pass(MIN);
  k.arrive("100", msg("6", 2, "hi"));
  await w.pass(MIN);
  expect(k.marks()).toEqual(["100 6 li 4295045073"]);
  k.links["100"] = 0;
  k.arrive("100", msg("7", 2, "hi"));
  await w.pass(24 * 60 * MIN);
  expect([k.marks().length, w.kinds().filter((l) => l === "KAKAO_MARKREAD_GIVEUP").length]).toEqual([1, 1]);
  await w.quit();
});
