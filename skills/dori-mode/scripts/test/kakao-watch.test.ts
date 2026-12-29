import { afterEach, expect, test } from "bun:test";
import { mkdirSync, rmdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { addRoom, cliScript, kakaoOptions } from "../../setups/discord-aoe/kakao-core.ts";
import { handleKakaoProofRequest, startKakaoProofSocket } from "../../setups/discord-aoe/kakao-proof.ts";
import { cleanScratch, fakeKakao, inbox, json, MIN, msg, setup, START, watch } from "./fixtures/kakao-watch.ts";

afterEach(cleanScratch);

test.skipIf(process.platform === "win32")("proofs use only messages received by this watcher, never owner rows appended to the inbox", async () => {
  const o = setup({ rooms: { R: { id: "100" } }, cursors: { "100": "5" }, marked: { "100": "5" } });
  const received = msg("6", 1, "synthetic *request*", Math.floor(Date.now() / 1000));
  const k = fakeKakao({});
  const w = watch(o, k, undefined, { now: Date.now, sleep: Bun.sleep, pass: Bun.sleep });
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
    const taken = new Promise<void>((done) => {
      const push = w.lines.push.bind(w.lines);
      w.lines.push = (...l) => (l.some((x) => x.startsWith("KAKAO_MSG")) && done(), push(...l));
    });
    k.arrive("100", received);
    await taken;
    expect(await query("6")).toEqual({ found: true, chat: "100", log: "6", author_id: "1",
      author_kind: "owner", sent_at: received.sent_at, quoted: true, mentions_self: false });
    expect(lines).toEqual([`KAKAO_PROOF_READY ${name}`]);
  } finally {
    listener.stop(true);
    w.stop();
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

test("on native Windows the proof socket is off with one KAKAO_PROOF_OFF line and the watcher goes on", () => {
  const lines: string[] = [];
  expect(startKakaoProofSocket("dori-kakao-proof", new Map(), (l) => lines.push(l), "win32")).toBeNull();
  expect(lines).toEqual(["KAKAO_PROOF_OFF win32: no abstract Unix sockets on native Windows"]);
});

test("the environment sets ids, paths and limits; nothing set leaves the watcher off; two Dori on one login share its lock", () => {
  const o = kakaoOptions({ DORI_KAKAO_SELF_ID: "9", DORI_KAKAO_STATE_DIR: "/s", DORI_KAKAO_LOGINS_A_DAY: "5", DORI_KAKAO_FILES_A_DAY: "6", DORI_KAKAO_SEND_GAP_MS: "7", DORI_KAKAO_ROOM_GAP_MS: "8" }, "linux");
  expect([o.self, o.rooms, o.socket, o.lock, o.loginsADay, o.filesADay, o.anyGapMs, o.roomGapMs]).toEqual(["9", join("/s", "kakao-rooms.json"), join("/s", "kakao-watch.sock"), join(homedir(), ".config", "agent-messenger", "kakao.lock"), 5, 6, 7, 8]);
  const off = kakaoOptions({ DORI_STATE_DIR: "/st", DORI_DISCORD_INBOX: "/d/inbox.jsonl" }, "win32");
  expect([off.self, off.cli, off.inbox, off.loginsADay, off.filesADay, off.anyGapMs, off.roomGapMs, off.lock === o.lock]).toEqual(["", "agent-messenger", "/d/inbox.jsonl", 20, 60, 2000, 5000, true]);
  expect(off.socket).toMatch(/^\\\\\.\\pipe\\dori-kakao-[0-9a-f]+$/);
  expect(() => kakaoOptions({ DORI_KAKAO_LOGINS_A_DAY: "0" })).toThrow("DORI_KAKAO_LOGINS_A_DAY");
});

test("the SDK is found beside the script an npm .cmd shim on native Windows starts; any other path is the script", () => {
  const dir = setup({}).syncDir;
  const shim = join(dir, "agent-messenger.cmd");
  writeFileSync(shim, '@ECHO off\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\agent-messenger\\dist\\src\\cli.js" %*\r\n');
  expect(cliScript(shim)).toBe(join(dir, "node_modules", "agent-messenger", "dist", "src", "cli.js"));
  expect(cliScript("/usr/lib/node_modules/agent-messenger/dist/src/cli.js")).toBe("/usr/lib/node_modules/agent-messenger/dist/src/cli.js");
});

test("a pushed message is one inbox row and one KAKAO_MSG line in the order it came; own messages move the cursor only; a photo has no text and is no proof", async () => {
  const o = setup({ rooms: { R: { id: "100" } }, cursors: { "100": "5" }, marked: { "100": "5" } });
  const k = fakeKakao({});
  const w = watch(o, k);
  await w.pass(MIN);
  k.arrive("100", msg("6", 1, "hi dori", START / 1000));
  k.arrive("100", msg("7", 9, "my reply"));
  k.arrive("100", msg("8", 1, null, START / 1000));
  await w.pass(MIN);
  expect(inbox(o).map((r) => [r.id, r.room, r.author_id, r.author_name, r.author_kind, r.mentions_self, r.scope, r.content])).toEqual([["6", "R", "1", null, "owner", true, "kakao", "hi dori"], ["8", "R", "1", null, "owner", false, "kakao", ""]]);
  expect(w.lines.filter((l) => l.startsWith("KAKAO_MSG"))).toEqual(["KAKAO_MSG R 6 1: hi dori", "KAKAO_MSG R 8 1: [no text]"]);
  expect([json(o.cursors), [...w.state.proofRecords.keys()]]).toEqual([{ "100": "8" }, ["100/6"]]);
  await w.quit();
});

test("messages pushed while the missed ones are still being fetched come in once and in order", async () => {
  const o = setup({ rooms: { A: { id: "100" }, B: { id: "200" } }, cursors: { "100": "5", "200": "5" } });
  const k = fakeKakao({ "100": [msg("6", 2, "missed")], "200": [msg("6", 2, "missed")] });
  const w = watch(o, k);
  const page = k.calls.push.bind(k.calls);
  // the push for B arrives while A is fetched, before B's own page
  k.calls.push = (...c) => (c[0] === "page 100 5" && k.arrive("200", msg("7", 2, "live")), page(...c));
  await w.pass(MIN);
  expect(inbox(o).map((r) => `${r.room}${r.id}`)).toEqual(["A6", "B6", "B7"]);
  await w.quit();
});

test("a new room: named by KakaoTalk, its messages of the last 10 minutes taken in, older ones not; one only the sync state knows is named by its id", async () => {
  const o = setup({ rooms: { R: { id: "100" } }, cursors: { "100": "1" } });
  const long = (v: bigint) => ({ low: Number(BigInt.asIntN(32, v)), high: Number(BigInt.asIntN(32, v >> 32n)) });
  const big = (2n << 56n) + 3_000_000_000n;
  writeFileSync(join(o.syncDir, "kakaotalk-sync-state-abc.json"), JSON.stringify({ chatIds: [long(100n), long(big)] }));
  const k = fakeKakao({ "300": [msg("4", 2, "backlog"), msg("5", 2, "hello", START / 1000 - 60)] }, [], [{ chat_id: "300", display_name: "New room" }]);
  const w = watch(o, k);
  await w.pass(MIN);
  k.arrive("400", msg("8", 2, "first words", START / 1000));
  await w.pass(MIN);
  expect(addRoom(o, w.state, "500", "New room", () => {})).toBe("New room (500)");
  expect(json(o.rooms)).toEqual({ R: { id: "100" }, "New room": { id: "300" }, "New room (500)": { id: "500" }, [String(big)]: { id: String(big) }, "name of 400": { id: "400" } });
  expect(inbox(o).map((r) => [r.room, r.id])).toEqual([["New room", "5"], ["name of 400", "8"]]);
  await w.quit();
});

test("a broken sync state is said once a login and the missed messages still come in; an open chat author past 2^53 is written as its decimal id", async () => {
  const o = setup({ rooms: { OM: { id: "300" } }, cursors: { "300": "1" } }, { DORI_KAKAO_OWNER_ID: "1, 7185371331051498725" });
  writeFileSync(join(o.syncDir, "kakaotalk-sync-state-abc.json"), "{broken");
  const big = 7185371331051498725n;
  const author = { low: Number(BigInt.asIntN(32, big)), high: Number(BigInt.asIntN(32, big >> 32n)) };
  const k = fakeKakao({ "300": [msg("2", author, "hi"), msg("3", 5, "member")] });
  const w = watch(o, k);
  await w.pass(MIN);
  expect(inbox(o).map((r) => [r.author_id, r.author_kind])).toEqual([[String(big), "owner"], ["5", "member"]]);
  expect([w.kinds().filter((l) => l === "KAKAO_DISCOVER_FAIL").length, w.lines.find((l) => l.startsWith("KAKAO_MSG"))]).toEqual([1, `KAKAO_MSG OM 2 ${big}: hi`]);
  await w.quit();
});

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
