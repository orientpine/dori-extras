import { afterEach, expect, test } from "bun:test";
import { markReadConfirmed, type KakaoSession, type OpenSession } from "../../setups/discord-aoe/kakao-watch.ts";
import { cleanScratch, fakeKakao, inbox, json, msg, plain, setup, ticker } from "./fixtures/kakao-watch.ts";
import type { Runner } from "../src/run.ts";

afterEach(cleanScratch);

test("a mark-read the server acks but does not apply fails with the server's read mark and is retried until the read-back reaches the target", async () => {
  const o = setup({ rooms: { R: { id: "100" } }, cursors: { "100": "5" }, marked: { "100": "5" } });
  const k = fakeKakao({ "100": [msg("5", 2, "old"), msg("6", 1, "hi")] }, [], {}, { "100": 1 });
  const w = ticker(o, k.runner);
  await w.at(0);
  expect(json(o.marked)).toEqual({ "100": "5" });
  await w.at(1000);
  expect(k.marks()).toEqual(["100 6", "100 6"]);
  expect(w.lines.filter((l) => l.startsWith("KAKAO_MARKREAD"))).toEqual([
    "KAKAO_MARKREAD_FAIL R 6 attempt 1, retry in 1s: server read mark 0 is behind 6",
    "KAKAO_MARKREAD_OK R 6 server 6 after 1 failed",
  ]);
  expect(json(o.marked)).toEqual({ "100": "6" });
});

test("a mark reads the server's read mark, syncs from it and marks in a fresh session, and reads the mark back in another", async () => {
  const sessions: string[][] = [];
  let server = "4";
  let applies = true;
  // Each session records its packets; the server moves the account's read mark only when NOTIREAD applies.
  const open: OpenSession = async (fn) => {
    const calls: string[] = [];
    sessions.push(calls);
    return fn({
      syncMessages: async (c, n, cur, max) => (calls.push(`SYNCMSG ${c} ${n} ${cur} ${max}`), { statusCode: 0, body: {} }),
      markRead: async (c, wm) => { calls.push(`NOTIREAD ${c} ${wm}`); if (applies) server = String(wm); return { statusCode: 0, body: { status: 0 } }; },
      getChatInfo: async (c) => (calls.push(`CHATONROOM ${c}`), { statusCode: 0, body: { a: [1, 9], w: ["8", server] } }),
      getChannelInfo: async (c) => (calls.push(`CHATINFO ${c}`), { statusCode: 0, body: { chatInfo: { li: 0 } } }),
    });
  };
  expect(await markReadConfirmed(open, String, "100", "7", "5", "9")).toEqual({ status: 0, watermark: "7" });
  expect(sessions.splice(0)).toEqual([["CHATONROOM 100"], ["SYNCMSG 100 80 4 7", "NOTIREAD 100 7"], ["CHATONROOM 100"]]);
  applies = false;
  expect(await markReadConfirmed(open, String, "100", "8", "5", "9")).toEqual({ status: 0, watermark: "7" });
  expect(sessions.splice(0)).toEqual([["CHATONROOM 100"], ["SYNCMSG 100 80 7 8", "NOTIREAD 100 8"], ["CHATONROOM 100"]]);
  expect(await markReadConfirmed(open, String, "100", "6", "5", "9")).toEqual({ status: 0, watermark: "7" });
  expect(sessions.splice(0)).toEqual([["CHATONROOM 100"]]);
  expect(await markReadConfirmed(open, String, "100", "8", "5", "2")).toEqual({ status: 0, watermark: null });
  expect(sessions.splice(0)[1]).toEqual(["SYNCMSG 100 80 5 8", "NOTIREAD 100 8"]);
});

test("a sync from a read mark below the server's floor (isOK false, minLogId) is sent again from the floor before NOTIREAD, which the server drops otherwise", async () => {
  const sessions: string[][] = [];
  let server = "4";
  // The server keeps nothing older than log 6: a sync from below it is not OK, and a NOTIREAD after it changes nothing.
  const open: OpenSession = async (fn) => {
    const calls: string[] = [];
    sessions.push(calls);
    let synced = false;
    return fn({
      syncMessages: async (c, n, cur, max) => {
        calls.push(`SYNCMSG ${c} ${n} ${cur} ${max}`);
        synced = BigInt(String(cur)) >= 6n;
        return { statusCode: 0, body: synced ? { isOK: true } : { isOK: false, minLogId: { low: 6, high: 0 } } };
      },
      markRead: async (c, wm) => { calls.push(`NOTIREAD ${c} ${wm}`); if (synced) server = String(wm); return { statusCode: 0, body: { status: 0 } }; },
      getChatInfo: async (c) => (calls.push(`CHATONROOM ${c}`), { statusCode: 0, body: { a: [1, 9], w: ["8", server] } }),
      getChannelInfo: async (c) => (calls.push(`CHATINFO ${c}`), { statusCode: 0, body: {} }),
    });
  };
  expect(await markReadConfirmed(open, String, "100", "7", "5", "9")).toEqual({ status: 0, watermark: "7" });
  expect(sessions).toEqual([["CHATONROOM 100"], ["SYNCMSG 100 80 4 7", "SYNCMSG 100 80 6 7", "NOTIREAD 100 7"], ["CHATONROOM 100"]]);
});

test("a mark in a room of a type the server keeps no read mark in (a KakaoTalk channel) reads the type and sends no SYNCMSG or NOTIREAD", async () => {
  const sessions: string[][] = [];
  const open: OpenSession = async (fn) => {
    const calls: string[] = [];
    sessions.push(calls);
    const session: KakaoSession = {
      syncMessages: async (c) => (calls.push(`SYNCMSG ${c}`), { statusCode: 0, body: {} }),
      markRead: async (c) => (calls.push(`NOTIREAD ${c}`), { statusCode: 0, body: { status: 0 } }),
      getChatInfo: async (c) => (calls.push(`CHATONROOM ${c}`), { statusCode: 0, body: { t: "PlusChat", a: [1, 9], w: ["3", "4"] } }),
      getChannelInfo: async (c) => (calls.push(`CHATINFO ${c}`), { statusCode: 0, body: {} }),
    };
    return fn(session);
  };
  expect(await markReadConfirmed(open, String, "100", "7", "5", "9")).toEqual({ status: 0, watermark: "4", type: "PlusChat" });
  expect(sessions).toEqual([["CHATONROOM 100"]]);
});

test("a mark in an open chat sends the room's link id from CHATINFO with NOTIREAD; without one it fails and marks nothing", async () => {
  const sessions: string[][] = [];
  let server = "4";
  let li: unknown = { low: 77777, high: 1 };
  // The server applies a NOTIREAD in an open chat only when it carries the room's link id.
  const open: OpenSession = async (fn) => {
    const calls: string[] = [];
    sessions.push(calls);
    return fn({
      syncMessages: async (c, n, cur, max) => (calls.push(`SYNCMSG ${c} ${n} ${cur} ${max}`), { statusCode: 0, body: {} }),
      markRead: async (c, wm, link) => { calls.push(`NOTIREAD ${c} ${wm} li ${link}`); if (link !== undefined) server = String(wm); return { statusCode: 0, body: { status: link === undefined ? -1 : 0 } }; },
      getChatInfo: async (c) => (calls.push(`CHATONROOM ${c}`), { statusCode: 0, body: { t: "OM", a: [1, 9], w: ["8", server] } }),
      getChannelInfo: async (c) => (calls.push(`CHATINFO ${c}`), { statusCode: 0, body: { chatInfo: { chatId: 100, li } } }),
    });
  };
  expect(await markReadConfirmed(open, String, "100", "7", "5", "9")).toEqual({ status: 0, watermark: "7" });
  expect(sessions.splice(0)).toEqual([["CHATONROOM 100"], ["CHATINFO 100", "SYNCMSG 100 80 4 7", "NOTIREAD 100 7 li 4295045073"], ["CHATONROOM 100"]]);
  li = 0;
  await expect(markReadConfirmed(open, String, "100", "8", "5", "9")).rejects.toThrow("CHATINFO gave no link id for open chat 100");
  expect(sessions.splice(0)).toEqual([["CHATONROOM 100"], ["CHATINFO 100"]]);
});

test("a channel room is never marked read: once its type is known (from the mark or from chat list) it gets one SKIP line, its messages still come in, other rooms are marked", async () => {
  const o = setup({ rooms: { R: { id: "100" }, S: { id: "300" } }, cursors: { "100": "5", "300": "5" }, marked: { "100": "5", "300": "5" } });
  const sys = [msg("5", 4, "old"), msg("6", 4, "notice")];
  const chats: object[] = [];
  const k = fakeKakao({ "100": [msg("5", 2, "old"), msg("6", 2, "new")], "300": sys, "400": [msg("8", 4, "x")] }, chats, {}, {}, { "300": "PlusChat" });
  const w = ticker(o, k.runner);
  await w.at(0);
  expect(k.marks()).toEqual(["100 6", "300 6"]);
  expect(w.lines.filter((l) => l.startsWith("KAKAO_MARKREAD"))).toEqual([
    "KAKAO_MARKREAD_OK R 6 server 6",
    "KAKAO_MARKREAD_SKIP S 300 PlusChat: the server keeps no read mark in this room type, it is not marked read",
  ]);
  sys.push(msg("7", 4, "another notice"));
  chats.push({ chat_id: "300", display_name: "S", type: "PlusChat", unread_count: 1 }, { chat_id: "400", display_name: "Channel", type: "PlusChat", unread_count: 1 });
  await w.at(30_000);
  await w.at(60_000);
  await w.at(10 * 60_000);
  expect(k.marks().filter((m) => !m.startsWith("100 "))).toEqual(["300 6"]);
  expect(inbox(o).map((r) => [r.room, r.id])).toEqual([["R", "6"], ["S", "6"], ["S", "7"]]);
  expect(json(o.rooms)).toEqual({ R: { id: "100" }, S: { id: "300", type: "PlusChat" }, Channel: { id: "400", type: "PlusChat" } });
  expect(w.lines.filter((l) => l.startsWith("KAKAO_MARKREAD_SKIP"))).toHaveLength(2);
  expect(w.lines.filter((l) => l.startsWith("KAKAO_MARKREAD_FAIL"))).toEqual([]);
});

test("a mark that keeps failing gives up after five tries with one GIVEUP line, stays quiet through sweeps and a restart, and starts over at a newer message", async () => {
  const o = setup({ rooms: { R: { id: "100" } }, cursors: { "100": "5" }, marked: { "100": "5" } });
  const msgs = [msg("5", 2, "old"), msg("6", 2, "new")];
  const failMarks = { "100": 99 };
  const k = fakeKakao({ "100": msgs }, [], failMarks);
  const w = ticker(o, k.runner);
  for (const t of [0, 1000, 3000, 7000, 15_000, 16_000, 60_000, 120_000, 600_000]) await w.at(t);
  expect(k.marks()).toEqual(["100 6", "100 6", "100 6", "100 6", "100 6"]);
  expect(w.lines.filter((l) => l.startsWith("KAKAO_MARKREAD"))).toEqual([
    "KAKAO_MARKREAD_FAIL R 6 attempt 1, retry in 1s: NOTIREAD failed",
    "KAKAO_MARKREAD_FAIL R 6 attempt 2, retry in 2s: NOTIREAD failed",
    "KAKAO_MARKREAD_FAIL R 6 attempt 3, retry in 4s: NOTIREAD failed",
    "KAKAO_MARKREAD_FAIL R 6 attempt 4, retry in 8s: NOTIREAD failed",
    "KAKAO_MARKREAD_GIVEUP R 6 after 5 failed, not marked again until a newer message: NOTIREAD failed",
  ]);
  expect(json(o.gaveUp)).toEqual({ "100": "6" });
  const restarted = ticker(o, k.runner);
  await restarted.at(700_000);
  expect(k.marks()).toHaveLength(5);
  failMarks["100"] = 0;
  msgs.push(msg("7", 2, "newer"));
  await restarted.at(701_000);
  expect(k.marks().slice(5)).toEqual(["100 7"]);
  expect(restarted.lines.filter((l) => l.startsWith("KAKAO_MARKREAD"))).toEqual(["KAKAO_MARKREAD_OK R 7 server 7"]);
  expect([json(o.marked), json(o.gaveUp)]).toEqual([{ "100": "7" }, {}]);
});

test("a failed mark-read waits out its backoff, is retried, and the marked id catches up with the cursor", async () => {
  const o = setup({ rooms: { R: { id: "100" } }, cursors: { "100": "5" }, marked: { "100": "5" } });
  const k = fakeKakao({ "100": [msg("5", 2, "old"), msg("6", 2, "new")] }, [], { "100": 2 });
  const w = ticker(o, k.runner);
  await w.at(0);
  await w.at(500);
  expect(k.marks()).toEqual(["100 6"]);
  await w.at(1000);
  await w.at(2500);
  await w.at(3000);
  expect(k.marks()).toEqual(["100 6", "100 6", "100 6"]);
  expect(w.lines.filter((l) => l.startsWith("KAKAO_MARKREAD"))).toEqual([
    "KAKAO_MARKREAD_FAIL R 6 attempt 1, retry in 1s: NOTIREAD failed",
    "KAKAO_MARKREAD_FAIL R 6 attempt 2, retry in 2s: NOTIREAD failed",
    "KAKAO_MARKREAD_OK R 6 server 6 after 2 failed",
  ]);
  expect(json(o.marked)).toEqual({ "100": "6" });
  expect(inbox(o)).toHaveLength(1);
});

test("a mark-read still pending when the watcher restarts is retried without taking the message in again", async () => {
  const o = setup({ rooms: { R: { id: "100" } }, cursors: { "100": "6" }, marked: { "100": "5" } });
  const k = fakeKakao({ "100": [msg("5", 2, "old"), msg("6", 2, "new")] });
  const w = ticker(o, k.runner);
  await w.at(0);
  expect([k.marks(), inbox(o), json(o.marked)]).toEqual([["100 6"], [], { "100": "6" }]);
});

test("every room is marked once at start; a sweep marks again only an unread room the server was never seen to confirm", async () => {
  const o = setup({ rooms: { A: { id: "100" }, B: { id: "200" }, C: { id: "300" }, D: { id: "400" } }, cursors: { "100": "5", "200": "9", "300": "3" }, marked: { "100": "5", "200": "9", "300": "3" } });
  const chats = [{ chat_id: "200", display_name: "B", unread_count: 2 }, { chat_id: "400", display_name: "D", unread_count: 1 }];
  const k = fakeKakao({ "100": [msg("5", 2, "old"), msg("6", 2, "new")], "200": [msg("9", 2, "read")], "300": [msg("3", 2, "idle")], "400": [msg("8", 2, "backlog")] }, chats);
  const w = ticker(o, k.runner);
  await w.at(0);
  await w.at(30_000);
  expect(k.marks()).toEqual(["100 6", "200 9", "300 3"]);
  await w.at(60_000);
  expect(k.marks()).toEqual(["100 6", "200 9", "300 3", "400 8"]);
  await w.at(120_000);
  chats.length = 0;
  await w.at(6 * 60_000 + 1);
  expect(k.marks()).toEqual(["100 6", "200 9", "300 3", "400 8"]);
});

test("a room the server confirmed sends nothing in later sweeps, even with an unread hint and a recent message; a new message is marked once", async () => {
  const o = setup({ rooms: { R: { id: "100" } }, cursors: { "100": "5" }, marked: { "100": "5" } });
  const msgs = [msg("5", 2, "old"), msg("6", 2, "new")];
  const k = fakeKakao({ "100": msgs }, [{ chat_id: "100", display_name: "R", unread_count: 1 }]);
  // The --mark-read child's real packets against a server that keeps the read mark between sessions.
  const packets: string[] = [];
  let server = "4";
  const open: OpenSession = async (fn) =>
    fn({
      syncMessages: async (c, _n, cur, max) => (packets.push(`SYNCMSG ${c} ${cur} ${max}`), { statusCode: 0, body: {} }),
      markRead: async (c, wm) => { packets.push(`NOTIREAD ${c} ${wm}`); server = String(wm); return { statusCode: 0, body: { status: 0 } }; },
      getChatInfo: async (c) => (packets.push(`CHATONROOM ${c}`), { statusCode: 0, body: { a: [9], w: [server] } }),
      getChannelInfo: async (c) => (packets.push(`CHATINFO ${c}`), { statusCode: 0, body: {} }),
    });
  const runner: Runner = async (raw, opts) => {
    const argv = plain(raw);
    if (argv[4] !== "--mark-read") return k.runner(raw, opts);
    return { code: 0, out: JSON.stringify(await markReadConfirmed(open, String, argv[5] ?? "", argv[6] ?? "", argv[7] ?? "", "9")), err: "" };
  };
  const w = ticker(o, runner);
  await w.at(0);
  expect(packets.splice(0)).toEqual(["CHATONROOM 100", "SYNCMSG 100 4 6", "NOTIREAD 100 6", "CHATONROOM 100"]);
  await w.at(60_000);
  await w.at(120_000);
  expect(packets.splice(0)).toEqual([]);
  msgs.push(msg("7", 2, "newer"));
  await w.at(121_000);
  expect(packets.splice(0)).toEqual(["CHATONROOM 100", "SYNCMSG 100 6 7", "NOTIREAD 100 7", "CHATONROOM 100"]);
  await w.at(180_000);
  expect(packets).toEqual([]);
  expect(w.lines.filter((l) => l.startsWith("KAKAO_MARKREAD"))).toEqual(["KAKAO_MARKREAD_OK R 6 server 6", "KAKAO_MARKREAD_OK R 7 server 7"]);
});
