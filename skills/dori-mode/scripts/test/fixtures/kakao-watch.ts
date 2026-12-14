import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";

import { join } from "node:path";
import { kakaoOptions, kakaoTick, loadKakaoState, type KakaoOptions } from "../../../setups/discord-aoe/kakao-watch.ts";
import type { Runner } from "../../src/run.ts";

const dirs: string[] = [];
export const cleanScratch = () => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
};
const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), "kakao-watch-"));
  dirs.push(dir);
  return dir;
};
export const msg = (log_id: string, author_id: number, message: string) => ({ log_id, author_id, author_name: `u${author_id}`, message, sent_at: -86_400 });
export type Msg = ReturnType<typeof msg>;

// The Unix path (underLock) whatever the host: tests of the native Windows path set platform themselves.
export const setup = (files: { rooms?: object; cursors?: object; marked?: object }, env: Record<string, string> = {}) => {
  const dir = scratch();
  const o = kakaoOptions({ DORI_KAKAO_STATE_DIR: dir, DORI_KAKAO_INBOX: join(dir, "inbox.jsonl"), DORI_KAKAO_SELF_ID: "9", DORI_KAKAO_OWNER_ID: "1", DORI_KAKAO_MENTION: "dori", DORI_KAKAO_POLL_MS: "1000", DORI_KAKAO_SWEEP_MS: "60000", AGENT_MESSENGER_CONFIG_DIR: join(dir, "am"), ...env }, "linux");
  mkdirSync(o.syncDir, { recursive: true }); // where kakao.lock lives, as the watcher makes it at start
  if (files.rooms) writeFileSync(o.rooms, JSON.stringify(files.rooms));
  if (files.cursors) writeFileSync(o.cursors, JSON.stringify(files.cursors));
  if (files.marked) writeFileSync(o.marked, JSON.stringify(files.marked));
  return o;
};

// The watcher's argv with its lock prefix (underLock: flock -w -E <lock> sh -c BOUNDED <limit>) folded back to
// ["flock", lock, ...command], the shape the fakes read; kakao-lock.test.ts checks the real prefix.
export const plain = (argv: readonly string[]): string[] =>
  argv[0] === "flock" && argv[6] === "sh" ? ["flock", argv[5] ?? "", ...argv.slice(10)] : [...argv];

// A fake agent-messenger behind flock: message list serves msgs[room], chat list serves chats. The one-session mark
// (--mark-read) fails while failMarks[room] is above 0; while ignored[room] is above 0 the server acks it and keeps its
// read mark where it was ("0" before any applied mark). A room in types answers as that room type and marks nothing.
export const fakeKakao = (msgs: Record<string, Msg[]>, chats: object[] = [], failMarks: Record<string, number> = {}, ignored: Record<string, number> = {}, types: Record<string, string> = {}) => {
  const calls: string[][] = [];
  const server: Record<string, string> = {};
  const runner: Runner = async (raw) => {
    const argv = plain(raw);
    calls.push(argv);
    if (argv[4] === "--mark-read") {
      const room = argv[5] ?? "";
      if ((failMarks[room] ?? 0) > 0) {
        failMarks[room] = (failMarks[room] ?? 0) - 1;
        return { code: 1, out: "", err: "NOTIREAD failed" };
      }
      if (types[room]) return { code: 0, out: JSON.stringify({ status: 0, watermark: server[room] ?? "0", type: types[room] }), err: "" };
      if ((ignored[room] ?? 0) > 0) ignored[room] = (ignored[room] ?? 0) - 1;
      else server[room] = argv[6] ?? "";
      return { code: 0, out: JSON.stringify({ status: 0, watermark: server[room] ?? "0" }), err: "" };
    }
    const [, , , , cmd, sub, room] = argv;
    if (cmd === "chat") return { code: 0, out: JSON.stringify(chats), err: "" };
    if (sub === "list") return { code: 0, out: JSON.stringify(msgs[room ?? ""] ?? []), err: "" };
    return { code: 0, out: '{"success":true}', err: "" };
  };
  const marks = () => calls.filter((c) => c[4] === "--mark-read").map((c) => `${c[5]} ${c[6]}`);
  return { calls, runner, marks };
};

export const ticker = (o: KakaoOptions, runner: Runner) => {
  let t = 0;
  const lines: string[] = [];
  const state = loadKakaoState(o);
  return {
    state,
    lines,
    at: async (ms: number) => {
      t = ms;
      await kakaoTick(o, state, runner, () => t, (l) => lines.push(l));
    },
  };
};
export const json = (path: string) => JSON.parse(readFileSync(path, "utf8"));
export const inbox = (o: KakaoOptions) => (existsSync(o.inbox) ? readFileSync(o.inbox, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
