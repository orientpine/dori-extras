import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { kakaoOptions, type KakaoOptions, type KakaoSession, loadKakaoState, type RefreshBack } from "../../../setups/discord-aoe/kakao-core.ts";
import { type SessionClient, startSession } from "../../../setups/discord-aoe/kakao-watch.ts";

export const MIN = 60_000;
export const START = 1_800_000_000_000;
const dirs: string[] = [];
export const cleanScratch = () => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
};
export type Msg = { log_id: string; author_id: number | { low: number; high: number }; message: string | null; sent_at: number };
export const msg = (log_id: string, author_id: Msg["author_id"], message: string | null, sent_at = START / 1000 - 86_400): Msg => ({ log_id, author_id, message, sent_at });

export const setup = (files: { rooms?: object; cursors?: object; marked?: object }, env: Record<string, string> = {}) => {
  const dir = mkdtempSync(join(tmpdir(), "kakao-watch-"));
  dirs.push(dir);
  const o = kakaoOptions({ DORI_KAKAO_STATE_DIR: dir, DORI_KAKAO_INBOX: join(dir, "inbox.jsonl"), DORI_KAKAO_SELF_ID: "9", DORI_KAKAO_OWNER_ID: "1", DORI_KAKAO_MENTION: "dori", AGENT_MESSENGER_CONFIG_DIR: join(dir, "am"), ...env });
  mkdirSync(o.syncDir, { recursive: true });
  writeFileSync(join(o.syncDir, "kakaotalk-credentials.json"), "{}");
  if (files.rooms) writeFileSync(o.rooms, JSON.stringify(files.rooms));
  if (files.cursors) writeFileSync(o.cursors, JSON.stringify(files.cursors));
  if (files.marked) writeFileSync(o.marked, JSON.stringify(files.marked));
  return o;
};
export const json = (path: string) => JSON.parse(readFileSync(path, "utf8"));
export const inbox = (o: KakaoOptions) => (existsSync(o.inbox) ? readFileSync(o.inbox, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);

// Time that moves only when a test moves it; everything between two timers runs to its end first.
const clock = () => {
  let t = START;
  const timers: { at: number; go: () => void }[] = [];
  const settle = () => new Promise((done) => setImmediate(done));
  const to = async (end: number) => {
    for (;;) {
      for (let i = 0; i < 5; i++) await settle();
      const next = timers.filter((x) => x.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      timers.splice(timers.indexOf(next), 1);
      t = Math.max(t, next.at);
      next.go();
    }
    t = end;
  };
  return { now: () => t, sleep: (ms: number) => new Promise<void>((go) => timers.push({ at: t + ms, go })), pass: (ms: number) => to(t + ms) };
};

export const refused = (status: number) => Object.assign(new Error(`KakaoTalk LOGINLIST rejected (status ${status})`), { code: status === -950 ? "invalid_access_token" : "login_rejected", serverStatus: status });
export const offline = Object.assign(new Error("getaddrinfo EAI_AGAIN booking-loco.kakao.com"), { code: "login_failed", cause: { code: "EAI_AGAIN" } });

// A fake KakaoTalk with agent-messenger's client in front of it. rooms: what each room holds; logins: how each login is
// answered in turn (an error, or taken once the list is empty). As the real client, one whose session ended logs in again
// by itself on any call unless it was closed: that shows here as one more login.
export const fakeKakao = (rooms: Record<string, Msg[]>, logins: (Error | "taken")[] = [], chats: { chat_id: string; display_name?: string; type?: string }[] = []) => {
  const calls: string[] = [];
  const read: Record<string, string> = {};
  const types: Record<string, string> = {};
  const links: Record<string, unknown> = {}; // an open chat's link id as CHATINFO gives it
  const dropMarks: Record<string, number> = {};
  const failPages: Record<string, number> = {}; // that many requests for a room's messages fail
  const failed = (id: string) => {
    if ((failPages[id] ?? 0) === 0) return;
    failPages[id] = (failPages[id] ?? 0) - 1;
    throw new Error("LOCO packet timeout: MCHATLOGS (15000ms)");
  };
  const shut = new Set<string>(); // rooms KakaoTalk refuses
  const next = { endsAtOnce: false }; // the next connection ends as its login is answered
  const at: number[] = [];
  let now = () => 0;
  let live: { event: (type: string) => void; push: (method: string, body?: object) => void } | undefined;
  // line.is: "ended": every packet fails at once; "silent": nothing is answered; "no pings": only PING goes unanswered. In all
  // of them the library believes it is connected.
  const line = { is: "up" as "up" | "ended" | "silent" | "no pings" };
  const wire = (method: string) => {
    if (line.is === "ended") throw new Error("This socket has been ended by the other party");
    if (line.is === "silent" || (line.is === "no pings" && method === "PING")) throw new Error(`LOCO packet timeout: ${method} (15000ms)`);
  };
  const last = (id: string) => rooms[id]?.at(-1)?.log_id ?? "0";
  const session: KakaoSession = {
    syncMessages: async (c, _n, cur, max) => (calls.push(`SYNCMSG ${c} ${cur} ${max}`), { statusCode: 0, body: { isOK: true } }),
    markRead: async (c, w, li) => {
      calls.push(`NOTIREAD ${c} ${w}${li === undefined ? "" : ` li ${li}`}`);
      if ((dropMarks[String(c)] ?? 0) > 0) dropMarks[String(c)] = (dropMarks[String(c)] ?? 0) - 1;
      else read[String(c)] = String(w);
      return { statusCode: 0, body: { status: 0 } };
    },
    getConnection: () => ({ sendPacket: async (method) => (wire(method), { statusCode: 0 }) }),
    getChannelInfo: async (c) => {
      wire("CHATINFO");
      if (shut.has(String(c))) return { statusCode: 0, body: { status: -401 } };
      const unread = (rooms[String(c)] ?? []).filter((m) => BigInt(m.log_id) > BigInt(read[String(c)] ?? "0")).length;
      return { statusCode: 0, body: { chatInfo: { type: types[String(c)] ?? "MultiChat", li: links[String(c)] ?? 77, newMessageCount: unread, lastLogId: Number(last(String(c))) } } };
    },
  };
  const client = (): SessionClient => {
    let closed = false;
    let up = false;
    let onPush: (p: { method: string; body: Record<string, unknown> }) => void = () => {};
    let onEvent: (e: { type: string }) => void = () => {};
    const connect = async () => {
      if (closed) throw new Error("Client is closed");
      if (up) return session;
      at.push(now());
      const answer = logins.shift() ?? "taken";
      if (answer !== "taken") throw answer;
      up = true;
      line.is = "up";
      live = {
        event: (type) => {
          up = false;
          onEvent({ type });
        },
        push: (method, body = {}) => onPush({ method, body: body as Record<string, unknown> }),
      };
      if (next.endsAtOnce) {
        next.endsAtOnce = false;
        live.event("disconnected");
      }
      return session;
    };
    const ask = async <T>(what: string, answer: () => T): Promise<T> => {
      await connect();
      wire(what);
      calls.push(what);
      return answer();
    };
    const sent = (what: string) => ask(what, () => ({ success: true, status_code: 0, log_id: "700" }));
    const file = (kind: string) => async (chat: string, data: Uint8Array, name: string) => sent(`${kind} ${chat} ${name} ${data.length}`);
    return {
      login: async () => {},
      acquireSession: connect,
      close: () => {
        closed = true;
        if (up) onEvent({ type: "disconnected" }); // its own socket closing is told like any other end
        up = false;
      },
      onPush: (h) => {
        onPush = h;
      },
      onSessionEvent: (h) => {
        onEvent = h;
      },
      executeWithReconnect: async (run) => (await connect(), run({ session, loginResult: {} })),
      lookupAuthorName: () => null,
      getChats: () => ask("chats", () => [...chats]),
      getChat: (id) => ask(`chat ${id}`, () => ({ chat_id: id, display_name: `name of ${id}` })),
      getMessages: (id, { count }) => ask(`messages ${id}`, () => (failed(id), rooms[id] ?? []).slice(-count).map((m) => ({ ...m, type: 1 }))),
      getMessagePage: (id, { from }) => ask(`page ${id} ${from}`, () => {
        failed(id);
        if (shut.has(id)) throw new Error("CHATINFO failed: body.status=-401");
        // as KakaoTalk: at most `count`, oldest first
        const after = (rooms[id] ?? []).filter((m) => BigInt(m.log_id) > BigInt(from));
        return { messages: after.slice(0, 100), complete: after.length <= 100 };
      }),
      getMembers: (id) => ask(`members ${id}`, () => []),
      getProfile: () => ask("profile", () => ({ user_id: "9" })),
      leaveChat: (id) => ask(`leave ${id}`, () => ({ success: true })),
      markRead: (id, log) => sent(`mark ${id} ${log}`),
      sendMessage: (id, text) => sent(`send ${id} ${text}`),
      sendMultiPhoto: (id, photos) => sent(`album ${id} ${photos.length}`),
      sendAttachment: file("file"),
      sendPhoto: file("photo"),
      sendVideo: file("video"),
      sendAudio: file("audio"),
      sendFile: file("plain"),
    };
  };
  return {
    client, calls, at, types, links, dropMarks, failPages, line, next, shut, rooms,
    marks: () => calls.filter((c) => c.startsWith("NOTIREAD")).map((c) => c.slice(9)),
    clock: (f: () => number) => {
      now = f;
    },
    event: (type: string) => live?.event(type),
    move: () => (live?.push("CHANGESVR"), live?.event("disconnected")),
    // a message arrives: the room holds it, and the server pushes it to a held connection
    arrive: (id: string, m: Msg, pushed = true) => {
      (rooms[id] ??= []).push(m);
      if (pushed) live?.push("MSG", { chatId: Number(id), chatLog: { logId: Number(m.log_id), authorId: m.author_id, message: m.message, sendAt: m.sent_at } });
    },
  };
};

export const watch = (o: KakaoOptions, k: ReturnType<typeof fakeKakao>, refresh: () => Promise<RefreshBack> = async () => ({ ok: false, why: "no_refresh_token" }), time = clock(), busy = false) => {
  const lines: string[] = [];
  const locks = { held: 0, busy };
  k.clock(time.now);
  const w = startSession(o, loadKakaoState(o), {
    client: k.client, long: (id) => id, refresh, now: time.now, sleep: time.sleep, log: (l) => lines.push(l),
    lock: async () => (locks.busy ? undefined : (locks.held++, () => void locks.held--)),
  });
  const done = w.run();
  const kinds = () => lines.map((l) => l.split(" ")[0]);
  const command = async (words: string[], budgetS = 100) => {
    let answer: Awaited<ReturnType<typeof w.command>> | undefined;
    void w.command(words, budgetS * 1000).then((a) => (answer = a));
    for (let i = 0; i < 1000 && !answer; i++) await time.pass(200);
    if (!answer) throw new Error("no answer");
    return answer;
  };
  return { ...w, lines, kinds, locks, time, ask: command, pass: time.pass, quit: async () => (w.stop(), await time.pass(0), await done) };
};
