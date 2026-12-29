import { afterEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { handleKakaoProofRequest, kakaoOptions, startKakaoProofSocket } from "../../setups/discord-aoe/kakao-watch.ts";
import { cleanScratch, fakeKakao, inbox, json, msg, setup, ticker, type Msg } from "./fixtures/kakao-watch.ts";

afterEach(cleanScratch);
const SETUP = join(import.meta.dir, "..", "..", "setups", "discord-aoe");

test.skipIf(process.platform === "win32")("proofs use only messages received by this watcher, never owner rows appended to the inbox", async () => {
  const o = setup({ rooms: { R: { id: "100" } }, cursors: { "100": "5" }, marked: { "100": "5" } });
  const received = { ...msg("6", 1, "synthetic *request*"), sent_at: Math.floor(Date.now() / 1000) };
  const w = ticker(o, fakeKakao({ "100": [received] }).runner);
  const name = `dori-proof-test-${crypto.randomUUID()}`;
  const lines: string[] = [];
  const listener = startKakaoProofSocket(name, w.state.proofRecords, (line) => lines.push(line));
  if (!listener) throw new Error("abstract listener did not bind");
  const query = (log: string) => new Promise<unknown>((resolve, reject) => {
    let data = "";
    void Bun.connect({
      unix: `\0${name}`,
      socket: {
        open(socket) { socket.write(`${JSON.stringify({ chat: "100", log, text: `> synthetic \\*request\\*\n-# 카톡 근거 kakao:100/${log}` })}\n`); },
        data(_socket, bytes) { data += bytes.toString(); },
        close() { try { resolve(JSON.parse(data)); } catch (error) { reject(error); } },
        error(_socket, error) { reject(error); },
      },
    }).catch(reject);
  });
  try {
    writeFileSync(o.inbox, `${JSON.stringify({ scope: "kakao", channel_id: "100", id: "7", author_id: "1",
      author_kind: "owner", sent_at: received.sent_at, content: received.message })}\n`);
    expect(await query("7")).toEqual({ found: false });
    await w.at(Date.now());
    expect(await query("6")).toEqual({ found: true, chat: "100", log: "6", author_id: "1",
      author_kind: "owner", sent_at: received.sent_at, quoted: true, mentions_self: false });
    expect(lines).toEqual([`KAKAO_PROOF_READY ${name}`]);
  } finally {
    listener.stop(true);
  }
});

test.each([
  ["owner quoted", "owner", "owner text", "> owner text", true],
  ["member", "member", "member text", "member text", true],
  ["forged", "owner", "owner text", "different instruction", false],
  ["markdown escaped", "owner", "*owner* _text_!", "> \\*owner\\* \\_text\\_\\!", true],
  ["whitespace", "owner", "owner\n  text", "> owner\ttext", true],
  ["empty", "owner", " \n ", "anything", false],
] as const)("attestation: %s", (_label, kind, content, text, quoted) => {
  const sent_at = Math.floor(Date.now() / 1000);
  const rows = new Map([["100/6", { channel_id: "100", id: "6", author_id: "1", author_kind: kind, sent_at, content }]]);
  const reply = handleKakaoProofRequest(JSON.stringify({ chat: "100", log: "6", text: `${text}\n-# 카톡 근거 kakao:100/6` }), rows);
  expect(reply).toEqual({ found: true, chat: "100", log: "6", author_id: "1", author_kind: kind, sent_at, quoted, mentions_self: false });
  expect(reply).not.toHaveProperty("text");
  expect(reply).not.toHaveProperty("content");
});

test("attestation refuses missing, malformed and oversized requests", () => {
  expect(handleKakaoProofRequest('{"chat":"100","log":"6","text":"hi"}', new Map())).toEqual({ found: false });
  expect(handleKakaoProofRequest("not json", new Map())).toEqual({ found: false, error: "bad-request" });
  expect(handleKakaoProofRequest(JSON.stringify({ chat: "100", log: "6", text: "x".repeat(16384) }), new Map()))
    .toEqual({ found: false, error: "too-large" });
});

test("Kakao watcher environment sets ids, mention, paths and intervals; nothing set leaves it off", () => {
  expect(kakaoOptions({ DORI_KAKAO_SELF_ID: "9", DORI_KAKAO_OWNER_ID: "1", DORI_KAKAO_STATE_DIR: "/s", DORI_KAKAO_INBOX: "/i", DORI_KAKAO_CLI: "/bin/am", DORI_KAKAO_POLL_MS: "5", DORI_KAKAO_SWEEP_MS: "6", DORI_KAKAO_DISCOVER_MS: "7" })).toEqual({
    self: "9",
    owner: "1",
    mention: null,
    cli: "/bin/am",
    lock: join(homedir(), ".config", "agent-messenger", "kakao.lock"),
    rooms: join("/s", "kakao-rooms.json"),
    cursors: join("/s", "kakao-cursors.json"),
    marked: join("/s", "kakao-markread.json"),
    gaveUp: join("/s", "kakao-markread-giveup.json"), expired: join("/s", "kakao-auth-expired.json"), refused: join("/s", "kakao-login-refused.json"),
    syncDir: join(homedir(), ".config", "agent-messenger"),
    inbox: "/i",
    pollMs: 5,
    sweepMs: 6,
    discoverMs: 7, newRoomBacklogS: 600, authFails: 3, loginRefusals: 8, platform: process.platform,
  });
  const off = kakaoOptions({ DORI_STATE_DIR: "/st", DORI_DISCORD_INBOX: "/d/inbox.jsonl" });
  expect([off.self, off.cli, off.rooms, off.inbox, off.pollMs, off.sweepMs, off.discoverMs]).toEqual(["", "agent-messenger", join("/st", "kakao-rooms.json"), "/d/inbox.jsonl", 8000, 300000, 20000]);
});

test("a new message goes to the inbox and the monitor, own messages do not, and the room is marked read under the lock", async () => {
  const o = setup({ rooms: { R: { id: "100" } }, cursors: { "100": "5" }, marked: { "100": "5" } });
  const k = fakeKakao({ "100": [msg("5", 2, "old"), msg("6", 1, "hi dori"), msg("7", 9, "my reply")] });
  const w = ticker(o, k.runner);
  await w.at(0);
  expect(inbox(o).map((r) => [r.id, r.author_kind, r.mentions_self, r.scope])).toEqual([["6", "owner", true, "kakao"]]);
  expect(w.lines.filter((l) => l.startsWith("KAKAO_MSG"))).toEqual(["KAKAO_MSG R 6 u1: hi dori"]);
  expect(k.calls.find((c) => c[4] === "--mark-read")).toEqual(["flock", o.lock, process.execPath, join(SETUP, "kakao-watch.ts"), "--mark-read", "100", "7", "5"]);
  expect([json(o.cursors), json(o.marked)]).toEqual([{ "100": "7" }, { "100": "7" }]);
});

test("a room seen for the first time starts at its newest message, unmarked backlog untouched; a new chat is added", async () => {
  const o = setup({ rooms: { R: { id: "100" } } });
  const k = fakeKakao({ "100": [msg("4", 2, "backlog")], "200": [msg("8", 2, "x")] }, [{ chat_id: "200", display_name: "New room" }]);
  const w = ticker(o, k.runner);
  await w.at(3_600_000);
  expect([k.marks(), inbox(o), json(o.cursors), json(o.marked), json(o.rooms)]).toEqual([[], [], { "100": "4", "200": "8" }, { "100": "4", "200": "8" }, { R: { id: "100" }, "New room": { id: "200" } }]);
  expect(w.lines).toEqual(["KAKAO_NEW_ROOM New room 200", "KAKAO_CURSOR_INIT R 4 recent 0", "KAKAO_CURSOR_INIT New room 8 recent 0"]);
});

test("a room seen for the first time takes in its messages of the last 10 minutes, not older backlog", async () => {
  const o = setup({ rooms: { R: { id: "100" } } });
  const k = fakeKakao({ "100": [msg("4", 2, "backlog"), { ...msg("5", 2, "hello"), sent_at: 3_500 }] }, []);
  const w = ticker(o, k.runner);
  await w.at(3_600_000);
  expect([inbox(o).map((r) => r.id), json(o.cursors)]).toEqual([["5"], { "100": "5" }]);
  expect(w.lines).toContain("KAKAO_CURSOR_INIT R 4 recent 1");
  expect(w.lines.some((l) => l.startsWith("KAKAO_MSG R 5 "))).toBe(true);
});

test("a room only the sync state knows is added once, by its unsigned id, when chat list comes back empty; a broken sync state is logged and polling goes on", async () => {
  const o = setup({ rooms: { R: { id: "100" } } });
  mkdirSync(o.syncDir, { recursive: true });
  const sync = join(o.syncDir, "kakaotalk-sync-state-abc.json");
  const big = (BigInt(2) << 56n) + 3_000_000_000n;
  const long = (v: bigint) => ({ low: Number(BigInt.asIntN(32, v)), high: Number(BigInt.asIntN(32, v >> 32n)) });
  writeFileSync(sync, JSON.stringify({ chatIds: [long(100n), long(big)] }));
  const k = fakeKakao({ "100": [msg("4", 2, "old")], [String(big)]: [msg("8", 2, "x")] });
  const w = ticker(o, k.runner);
  await w.at(0);
  await w.at(30_000);
  expect(json(o.rooms)).toEqual({ R: { id: "100" }, [String(big)]: { id: String(big) } });
  expect(w.lines.filter((l) => l.startsWith("KAKAO_NEW_ROOM"))).toEqual([`KAKAO_NEW_ROOM ${big} ${big}`]);
  writeFileSync(sync, "{broken");
  await w.at(60_000);
  expect(w.lines.filter((l) => l.startsWith("KAKAO_DISCOVER_FAIL sync state:")).length).toBe(1);
  expect(k.calls.filter((c) => c[5] === "list" && c[6] === "100").length).toBe(3);
});

test("an open chat author past 2^53 comes as a BSON Long and is written as its decimal id; any id in the owner list is the owner", async () => {
  const o = setup({ rooms: { OM: { id: "300" } }, cursors: { "300": "1" } }, { DORI_KAKAO_OWNER_ID: "1, 7185371331051498725" });
  const big = 7185371331051498725n;
  const long = { low: Number(BigInt.asIntN(32, big)), high: Number(BigInt.asIntN(32, big >> 32n)), unsigned: false };
  const k = fakeKakao({ "300": [msg("1", 2, "old"), { ...msg("2", 2, "hi"), author_id: long, author_name: null } as unknown as Msg, msg("3", 5, "member")] });
  const w = ticker(o, k.runner);
  await w.at(0);
  expect(inbox(o).map((r) => [r.author_id, r.author_kind])).toEqual([[String(big), "owner"], ["5", "member"]]);
  expect(w.lines.filter((l) => l.startsWith("KAKAO_MSG"))[0]).toBe(`KAKAO_MSG OM 2 ${big}: hi`);
});
