import { afterEach, expect, test } from "bun:test";
import { truncateSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { MAX_FILE_BYTES, parseCommand, wordsOf } from "../../setups/discord-aoe/kakao-commands.ts";
import { cleanScratch, fakeKakao, json, MIN, msg, setup, watch } from "./fixtures/kakao-watch.ts";

afterEach(cleanScratch);
const up = async (env: Record<string, string> = {}, rooms = {}) => {
  const o = setup({ rooms: { A: { id: "100" }, B: { id: "200" } } }, env);
  const k = fakeKakao(rooms);
  const w = watch(o, k);
  await w.pass(MIN);
  k.calls.length = 0;
  const file = (name: string, size = 3) => {
    const path = join(dirname(o.rooms), name);
    writeFileSync(path, "");
    truncateSync(path, size);
    return path;
  };
  return { o, k, w, file };
};

test("a command's words are read as agent-messenger reads them; --account, unknown words and a wrong count are refused", () => {
  expect(parseCommand(["message", "send", "--", "100", "-a b"])).toEqual({ name: "message send", operands: ["100", "-a b"], options: {} });
  expect(parseCommand(["message", "list", "100", "-n", "5", "--from=7", "--pretty"])).toEqual({ name: "message list", operands: ["100"], options: { count: "5", from: "7", pretty: "yes" } });
  expect(parseCommand(["chat", "list", "--all"])).toEqual({ name: "chat list", operands: [], options: { all: "yes" } });
  for (const words of [["auth", "login"], ["--once"], ["--mark-read", "1", "2"], ["--refresh"], [], ["message", "send", "100"], ["message", "send", "--account", "x", "100", "y"], ["message", "list", "100", "-n"], ["constructor"], ["message", "list", "100", "-n", "0"], ["message", "upload", "--as", "movie", "100", "a"], ["message", "upload", "--as=multi", "100", "a"]]) expect(typeof parseCommand(words)).toBe("string");
  for (const words of [["message", "upload", "--as", "photo", "100", "photo"], ["message", "upload", "--pretty", "100", "--", "--pretty", "message"], ["chat", "list", "--all", "--search=a=b"], ["whoami"]]) {
    const parsed = parseCommand(words);
    if (typeof parsed === "string") throw new Error(parsed);
    expect(parseCommand(wordsOf(parsed))).toEqual(parsed);
  }
});

test("the answers have agent-messenger's shape, and all come from the one login", async () => {
  const { o, k, w } = await up({}, { "100": [msg("5", 2, "hi")] });
  expect(JSON.parse((await w.ask(["message", "list", "100", "-n", "1"])).out)).toEqual([expect.objectContaining({ log_id: "5", message: "hi" })]);
  expect(await w.ask(["message", "send", "100", "yes"])).toEqual({ code: 0, out: '{"success":true,"status_code":0,"log_id":"700"}\n', err: "" });
  expect((await w.ask(["message", "send", "--reply-to", "9", "100", "yes"])).err).toContain("Reply target log-id 9 not found");
  // a room that woke up after the login is in the list too
  k.arrive("200", msg("6", 2, "new"));
  await w.pass(MIN);
  expect(JSON.parse((await w.ask(["chat", "list"])).out)).toEqual([{ chat_id: "200", display_name: "name of 200" }]);
  expect((await w.ask(["chat", "leave", "200"])).code).toBe(0);
  expect([(await w.ask(["chat", "list"])).out, json(o.rooms)]).toEqual(["[]\n", { A: { id: "100" } }]);
  expect(k.at.length).toBe(1);
  await w.quit();
});

test("sends go out one at a time, 5 s apart in one room and 2 s between rooms; one that cannot begin in time is refused and never goes out", async () => {
  const { k, w } = await up();
  const start = w.time.now();
  const sent: string[] = [];
  const push = k.calls.push.bind(k.calls);
  k.calls.push = (...c) => (sent.push(`${(w.time.now() - start) / 1000} ${c[0]}`), push(...c));
  const answers = Promise.all([["100", "a"], ["100", "b"], ["200", "c"], ["100", "d"], ["100", "e"]].map(([room = "", text = ""]) => w.command(["message", "send", room, text], 14_000)));
  await w.pass(5 * MIN);
  expect(sent).toEqual(["0 send 100 a", "5 send 100 b", "7 send 200 c", "10 send 100 d"]);
  expect((await answers).map((a) => a.code)).toEqual([0, 0, 0, 0, 4]);
  expect((await answers).at(-1)?.err).toContain("KAKAO_BUSY");
  await w.quit();
});

test("files go one message each, in order, at most the daily number and 60 MB each; --as multi is one album", async () => {
  const { k, w, file } = await up({ DORI_KAKAO_FILES_A_DAY: "5" });
  const paths = [file("1.png"), file("2.png")];
  expect((await w.ask(["message", "upload", "100", ...paths])).code).toBe(0);
  expect((await w.ask(["message", "upload", "--as", "multi", "100", ...paths])).code).toBe(0);
  expect(k.calls).toEqual(["file 100 1.png 3", "file 100 2.png 3", "album 100 2"]);
  const over = await w.ask(["message", "upload", "100", ...paths]);
  // once a file has gone out it is no "nothing was sent": a caller that asks again would send it twice
  expect([over.code, over.err]).toEqual([1, expect.stringMatching(/^KAKAO_UPLOAD_FAILED '2\.png': KAKAO_FILE_LIMIT 5 files [^;]*; 1 of 2 sent before it, 0 not tried; look in the room/)]);
  const none = await w.ask(["message", "upload", "100", ...paths]);
  expect([none.code, none.err]).toEqual([5, expect.stringContaining("nothing was sent")]);
  const big = await w.ask(["message", "upload", "100", paths[0] ?? "", file("big.zip", MAX_FILE_BYTES + 1)]);
  expect([big.code, big.err, (await w.ask(["message", "upload", "100", "/none.png"])).code]).toEqual([2, expect.stringContaining("'big.zip' is 60.0 MB"), 2]);
  expect(k.calls.length).toBe(4);
  await w.pass(24 * 60 * MIN);
  expect((await w.ask(["message", "upload", "100", ...paths])).code).toBe(0);
  await w.quit();
});

test("a send KakaoTalk refuses, or answers without a message number, is a failure that names what did arrive", async () => {
  const { k, w, file } = await up();
  const answers = [{ success: false, status_code: -203, log_id: "0" }, { success: true, status_code: 0, log_id: "0" }];
  const real = k.client;
  const w2 = watch(setup({ rooms: { A: { id: "100" } } }), Object.assign(k, { client: () => ({ ...real(), sendMessage: async () => answers.shift() ?? { success: true, log_id: "1" }, sendAttachment: async (_c: string, _d: Uint8Array, name: string) => ({ success: name !== "2.png", log_id: "1" }) }) }));
  await w2.pass(MIN);
  expect([await w2.ask(["message", "send", "100", "x"]), await w2.ask(["message", "send", "100", "x"])].map((a) => [a.code, a.err])).toEqual([
    [1, "KAKAO_SEND_FAILED KakaoTalk did not confirm it (status -203); look in the room before sending it again\n"],
    [1, "KAKAO_SEND_FAILED KakaoTalk answered success without a message (log_id 0); look in the room before sending it again\n"],
  ]);
  const part = await w2.ask(["message", "upload", "100", file("1.png"), file("2.png"), file("3.png")]);
  expect([part.code, part.out.trim().split("\n").length, part.err]).toEqual([1, 2, "KAKAO_UPLOAD_FAILED '2.png': KakaoTalk did not confirm it (status unknown); 1 of 3 sent before it, 1 not tried; look in the room before sending it again\n"]);
  await w2.quit();
  await w.quit();
});

test("a connection that ends in the middle of a send fails that send and logs in for nothing", async () => {
  const { k, w } = await up();
  const real = k.client;
  const broken = Object.assign(k, { client: () => {
    const c = real();
    return { ...c, sendMessage: async (chat: string, text: string) => (k.event("disconnected"), c.sendMessage(chat, text)) };
  } });
  const w2 = watch(setup({ rooms: { A: { id: "100" } } }), broken);
  await w2.pass(MIN);
  const logins = k.at.length;
  const a = await w2.ask(["message", "send", "100", "x"]);
  expect([a.code, k.at.length - logins, k.calls.filter((c) => c.startsWith("send"))]).toEqual([1, 0, []]);
  await w2.quit();
  await w.quit();
});

test("a send or upload whose caller has left before its turn does not go out, costs no file of the day, and holds up nobody", async () => {
  const { k, w, file } = await up({ DORI_KAKAO_FILES_A_DAY: "2" }, { "100": [msg("5", 2, "hi")] });
  const path = file("a.txt");
  let left = false;
  const answers: number[] = [];
  const ask = (words: string[], gone: () => boolean) => void w.command(words, 580_000, gone).then((a) => answers.push(a.code));
  ask(["message", "send", "100", "one"], () => false);
  ask(["message", "send", "100", "two"], () => left);
  ask(["message", "upload", "100", path, path], () => left);
  await w.pass(1000);
  left = true;
  await w.pass(MIN);
  expect(answers).toEqual([0, 4, 4]);
  expect(k.calls.filter((c) => /^(send|file|album)/.test(c)).length).toBe(1);
  expect((await w.ask(["message", "upload", "100", path, path], 580)).code).toBe(0);
  await w.quit();
});

test("a folder is no file: refused before anything goes out", async () => {
  const { o, k, w } = await up();
  const answer = await w.ask(["message", "upload", "100", dirname(o.rooms)]);
  expect([answer.code, answer.err.includes("is not a file"), k.calls]).toEqual([2, true, []]);
  await w.quit();
});

test("an upload cut short by its time or by the connection says what went out, and never that nothing did", async () => {
  const { k, w, file } = await up({ DORI_KAKAO_ROOM_GAP_MS: "40000" });
  const words = ["message", "upload", "100", file("1.png"), file("2.png")];
  const late = await w.ask(words, 90);
  expect([late.code, late.err]).toEqual([1, expect.stringMatching(/^KAKAO_UPLOAD_FAILED '2\.png': KAKAO_BUSY [^;]*; 1 of 2 sent before it/)]);
  await w.pass(10 * MIN);
  let gone: Awaited<ReturnType<typeof w.command>> | undefined;
  void w.command(words, 580_000).then((a) => (gone = a));
  await w.pass(1000);
  k.event("disconnected");
  await w.pass(MIN);
  expect([gone?.code, gone?.err]).toEqual([1, expect.stringMatching(/^KAKAO_UPLOAD_FAILED '2\.png': KAKAO_OFF [^;]*; 1 of 2 sent before it/)]);
  await w.quit();
});
