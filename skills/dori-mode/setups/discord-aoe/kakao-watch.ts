#!/usr/bin/env bun
// KakaoTalk watcher for a Dori with its own Kakao account (agent-messenger kakaotalk). Off unless DORI_KAKAO_SELF_ID is set.
//   kakao-watch.ts                                  the watcher: one login, one held connection
//   kakao-watch.ts message send <chat> <text>, ...  one command (kakao-commands.ts), asked of the running watcher
// Messages arrive as the server pushes them: one inbox row and one KAKAO_MSG line each for the lead's monitor, and the room
// is marked read. Commands come over a local socket and run on the same connection; without a running watcher they are
// refused and never log in. Until 2026-12-29 every room and every call was a login of its own, 50,000 to 70,000 a day for
// 43 rooms, and KakaoTalk restricted the account. Now nothing polls: what was missed is fetched once after each login.
// When a login happens is decided here alone. agent-messenger logs in again by itself after a drop (any call) and when the
// server moves the client (CHANGESVR), so a client whose connection ended is closed at once and never used again.
import { chmodSync, mkdirSync, rmSync } from "node:fs";
import { connect, createServer, type Server } from "node:net";
import { dirname, join, resolve } from "node:path";
import { envFilePath, loadEnvFile, resolveInstance } from "../../scripts/src/config.ts";
import { appendInboxRow } from "../../scripts/src/inbox-append.ts";
import { type Answer, type CommandClient, delivered, no, OFF, Pace, parseCommand, runCommand, uploads, wordsOf } from "./kakao-commands.ts";
import {
  addRoom, holdKakaoLock, idString, type KakaoOptions, type KakaoSession, type KakaoState, kakaoOptions, type KMsg, loadKakaoState, loadSdk, type Long, type MarkBack, NO_READ_MARK_TYPES,
  noteMark, noteType, OPEN_CHAT_TYPES, openLinkId, readJson, refreshLogin, type RefreshBack, save, stopped, stopWatching, syncAndMark, syncedRoomIds, takeIn, takeKakaoLock, userId,
} from "./kakao-core.ts";
import { startKakaoProofSocket } from "./kakao-proof.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const STEADY_MS = 30 * MINUTE;
const LOGIN_LIMIT_MS = MINUTE;
const STOPPED_LOOK_MS = 10_000;
const MARK_DELAY_MS = 1000;
const PAGE = 100;
// 5 s, doubled: about 2.5 min in all
const FETCH_TRIES = 6;
const FETCH_WAIT_MS = 5000;
const FETCH_WAIT_MAX_MS = 5 * MINUTE;
const LINE_CHECK_MS = MINUTE;
const NO_SESSION_MS = 20 * MINUTE;

// One login that was tried: when, what for, when and how its connection ended (no end: still up, or the process died).
// lifted: from before a stop that someone lifted, so it no longer counts.
export type Login = { at: number; why: string; end?: number; how?: string; stopped?: boolean; lifted?: boolean }; // stopped: the watcher stopped itself after it
export const loginsInDay = (logins: readonly Login[], now: number): number => logins.filter((l) => !l.lifted && l.at > now - DAY).length;
// When the next login may be tried: 1 min after the last connection ended, doubled for every connection in a row that did
// not last 30 min, up to 1 h.
export const nextLogin = (logins: readonly Login[]): number => {
  const last = logins.at(-1);
  if (!last || last.lifted) return Number.NEGATIVE_INFINITY;
  let short = 0;
  for (let i = logins.length - 1; i >= 0; i--) {
    const l = logins[i] as Login;
    if (l.lifted || (l.end ?? logins[i + 1]?.at ?? l.at) - l.at >= STEADY_MS) break;
    short += 1;
  }
  return (last.end ?? last.at) + Math.min(MINUTE * 2 ** short, HOUR);
};

type Push = { method: string; body: Record<string, unknown> };
type PushedLog = { logId?: unknown; authorId?: KMsg["author_id"]; message?: unknown; sendAt?: number };
type LoginResult = { chatDatas?: Record<string, unknown>[] };
export type SessionClient = CommandClient & {
  login(): Promise<unknown>;
  acquireSession(): Promise<KakaoSession>;
  executeWithReconnect<T>(run: (state: { session: KakaoSession; loginResult: LoginResult }) => Promise<T>): Promise<T>;
  onPush(handler: (packet: Push) => void): unknown;
  onSessionEvent(handler: (event: { type: string }) => void): unknown;
  getMessagePage(chat: string, options: { count: number; from: string }): Promise<{ messages: KMsg[]; complete: boolean }>;
  lookupAuthorName(chat: string, author: unknown): string | null;
  close(): void;
};
export type SessionDeps = {
  readonly client: () => SessionClient;
  readonly long: (id: string) => Long;
  readonly refresh: () => Promise<RefreshBack>;
  // kakao.lock beside the login, held while this process may log in; undefined when another holder keeps it
  readonly lock: () => Promise<(() => void) | undefined>;
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<unknown>;
  readonly log: (line: string) => void;
};

type End = { how: "dropped" | "moved" | "kicked" | "refused" | "expired" | "unreached" | "failed" | "quit" | "no login"; text: string };
// The network never got as far as a login, so it is not counted as one.
const UNREACHED = /\b(?:ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH|ENETDOWN|ETIMEDOUT)\b/;
const loginEnd = (e: unknown): End => {
  const { code, serverStatus, cause } = e as { code?: string; serverStatus?: number; cause?: { code?: string } };
  const text = e instanceof Error ? e.message : String(e);
  if (code === "invalid_access_token") return { how: "expired", text };
  if (code === "login_rejected") return { how: "refused", text: `status ${serverStatus ?? "unknown"}` };
  return { how: UNREACHED.test(`${code ?? ""} ${cause?.code ?? ""} ${text}`) ? "unreached" : "failed", text };
};

// The messages are here but could not be written down (a full disk): no reason to doubt the connection, nor to give them up.
class NotWritten extends Error {}

// The library's word for a room without any message.
const isEmptyRoom = (why: string): boolean => why.includes("missing lastLogId");
// KakaoTalk refuses to tell about the room: most likely the account has left it.
const isShut = (why: string): boolean => why.includes("CHATINFO failed: body.status=-401");
const ifEmpty = (e: unknown): KMsg[] => {
  if (isEmptyRoom(e instanceof Error ? e.message : String(e))) return [];
  throw e;
};

export const startSession = (o: KakaoOptions, s: KakaoState, deps: SessionDeps) => {
  const { now, log } = deps;
  const pace = new Pace(o, now, deps.sleep);
  const logins = readJson<Login[]>(o.logins, []).filter((l) => l.at > now() - 30 * DAY);
  let up: { client: SessionClient; session: KakaoSession; active: Set<string> } | undefined;
  let off = "it is starting";
  let release: (() => void) | undefined;
  let endNow: ((end: End) => void) | undefined;
  let quit = false;
  let wake: () => void = () => {};
  const quitting = new Promise<void>((done) => {
    wake = done;
  });
  const pause = (ms: number) => Promise.race([deps.sleep(ms), quitting]);

  // Without a connection no message comes in and no command runs: said once, after NO_SESSION_MS, whatever keeps it away. A
  // watcher that has stopped itself has said so already.
  let away: object | undefined;
  const nowAway = (): void => {
    if (away) return;
    const mine = (away = {});
    void deps.sleep(NO_SESSION_MS).then(() => {
      if (away !== mine || quit) return;
      const line = `KAKAO_SESSION_FAIL no connection to KakaoTalk for ${NO_SESSION_MS / MINUTE} min, no message comes in and no command runs: ${off}`;
      log(line);
      const ts = new Date(now()).toISOString();
      try {
        appendInboxRow(o.inbox, { ts, id: `kakao-no-session-${ts}`, kind: "kakao-no-session", content: `${line}. It goes on trying by itself and says KAKAO_SESSION_UP when it is back.` });
      } catch (e) {
        log(`KAKAO_WATCH_FAIL ${e instanceof Error ? e.message : String(e)}`);
      }
    });
  };

  // One thing at a time in the order it came, so rows and cursors keep that order.
  let queue: Promise<unknown> = Promise.resolve();
  const enqueue = (job: () => Promise<void> | void): void => {
    queue = queue.then(job).catch((e: unknown) => log(`KAKAO_WATCH_FAIL ${e instanceof Error ? e.message : String(e)}`));
  };
  // Rooms whose missed messages this connection has not fetched yet: a pushed message there would move the cursor past
  // them, and the fetch brings it anyway.
  const behind = new Set<string>();
  const held = new Map<string, KMsg[]>();
  let missed = 0;
  const nameOf = (id: string): string | undefined => Object.entries(s.rooms).find(([, r]) => String(r.id) === id)?.[0];
  const take = (name: string, id: string, msgs: readonly KMsg[]): void => {
    if (msgs.length === 0) return;
    try {
      takeIn(o, s, name, id, msgs, now, log);
    } catch (e) {
      throw new NotWritten(e instanceof Error ? e.message : String(e));
    }
  };

  const markTimers = new Map<string, number>(); // when each room is marked next: the earliest wish stands
  const markSoon = (id: string, ms: number): void => {
    const due = now() + ms;
    if ((markTimers.get(id) ?? Number.POSITIVE_INFINITY) <= due) return;
    markTimers.set(id, due);
    void deps.sleep(ms).then(() => {
      if (markTimers.get(id) !== due) return;
      markTimers.delete(id);
      enqueue(() => mark(id));
    });
  };
  // The server's own mark can be read only once in a session, so a mark is confirmed by the room's unread count.
  const markOnSession = async (session: KakaoSession, id: string, target: string, from: string): Promise<MarkBack> => {
    const info = async () => {
      const reply = await session.getChannelInfo(deps.long(id));
      if (reply.statusCode !== 0) throw new Error(`CHATINFO failed: statusCode=${reply.statusCode}`);
      const status = reply.body["status"];
      if (typeof status === "number" && status !== 0) throw new Error(`CHATINFO failed: body.status=${status}`);
      return (reply.body["chatInfo"] ?? {}) as Record<string, unknown>;
    };
    const { type } = await info();
    if (typeof type === "string" && NO_READ_MARK_TYPES.has(type)) return { status: 0, watermark: null, type };
    const link = typeof type === "string" && OPEN_CHAT_TYPES.has(type) ? await openLinkId(session, deps.long(id)) : null;
    const status = await syncAndMark(session, deps.long, id, target, from, link);
    const after = await info();
    // a newer message since then is unread by right; a count KakaoTalk itself calls invalid is no count, as the library reads it
    if (after["newMessageCount"] === 0) return { status, watermark: target };
    const unsure = after["invalidNewMessageCount"] === true ? "KakaoTalk has no valid unread count for the room" : BigInt(idString(after["lastLogId"]) ?? "0") > BigInt(target) ? "a newer message came in" : undefined;
    return unsure === undefined ? { status, watermark: null } : { status, watermark: target, unsure };
  };
  const mark = async (id: string): Promise<void> => {
    const name = nameOf(id);
    const target = s.cursors[id];
    if (!up || name === undefined || !target || NO_READ_MARK_TYPES.has(s.rooms[name]?.type ?? "")) return;
    if (s.marked[id] === target || s.gaveUp[id] === target) return;
    const { client, session } = up;
    let back: MarkBack | null = null;
    let why = "";
    try {
      back = await markOnSession(session, id, target, s.marked[id] ?? (BigInt(target) - 1n).toString());
    } catch (e) {
      if (up?.client !== client) return; // the connection ended: tried again after the next login
      why = e instanceof Error ? e.message : String(e);
      if (isShut(why)) {
        s.gaveUp[id] = target;
        save(o.gaveUp, s.gaveUp);
        log(`KAKAO_MARKREAD_GIVEUP ${name} ${target} KakaoTalk refuses the room (status -401), not marked again until a newer message`);
        return;
      }
      void checkLine(client);
    }
    noteMark(o, s, name, id, target, back, why, now, log);
    if (s.retryAt[id] !== undefined) markSoon(id, Math.max(s.retryAt[id] - now(), 0));
  };

  // Whether the held connection still works. The library learns of an ended one from its socket alone, and not always: one that
  // ended while a request was on its way stayed "connected" (Bun 1.4.2), and a line that dies silently stays so for about
  // 15 min. PING is what the library sends every 20 s without looking at the answer; whether KakaoTalk always answers it is not
  // known, so silence counts only when a room cannot be asked for either.
  const lineProblem = async (session: KakaoSession): Promise<string | undefined> => {
    const reply = async (ask: () => Promise<{ statusCode: number }> | undefined): Promise<string | undefined> => {
      try {
        const answer = await ask();
        return !answer || answer.statusCode === -1 ? "it is closed" : undefined;
      } catch (e) {
        return e instanceof Error ? e.message : String(e);
      }
    };
    const ping = await reply(() => session.getConnection()?.sendPacket("PING", {}));
    if (!ping?.includes("timeout")) return ping;
    const [room] = Object.values(s.rooms);
    return room && reply(() => session.getChannelInfo(deps.long(String(room.id))));
  };
  let checking = false;
  const checkLine = async (client: SessionClient): Promise<void> => {
    if (checking || up?.client !== client) return;
    checking = true;
    const problem = await lineProblem(up.session);
    checking = false;
    if (problem !== undefined && up?.client === client) endNow?.({ how: "dropped", text: `the connection is dead (${problem})` });
  };

  // Fetches what a room has after its cursor. While that fails its pushed messages wait in `held`: taking one in would move
  // the cursor past the missing ones. After FETCH_TRIES they are taken in without them, and the gap is said.
  const fetchRoom = async (client: SessionClient, id: string, tried = 0): Promise<void> => {
    const name = nameOf(id);
    if (up?.client !== client || name === undefined) return; // still behind: the next login fetches it
    const before = s.cursors[id];
    const later = (why: string): void => {
      behind.add(id); // a room this login brought new is behind from here on
      if (tried === 0) log(`KAKAO_POLL_FAIL ${id} ${why}: tried again`);
      void deps.sleep(Math.min(FETCH_WAIT_MS * 2 ** tried, FETCH_WAIT_MAX_MS)).then(() => enqueue(() => fetchRoom(client, id, tried + 1)));
    };
    let shut = false;
    try {
      if (!before) take(name, id, [...(await client.getMessages(id, { count: 15 })), ...(held.get(id) ?? [])]);
      else
        for (let complete = false; !complete; ) {
          const from = s.cursors[id] as string;
          const page = await client.getMessagePage(id, { count: PAGE, from });
          complete = page.complete;
          // what was pushed meanwhile goes in with the page it belongs to: the cursor only moves forward
          const last = page.messages.reduce((max, m) => (BigInt(m.log_id) > max ? BigInt(m.log_id) : max), 0n);
          take(name, id, [...page.messages, ...(held.get(id) ?? []).filter((m) => complete || BigInt(m.log_id) <= last)]);
          if (!complete && s.cursors[id] === from) throw new Error("an incomplete page without a new message");
        }
    } catch (e) {
      if (up?.client !== client) return;
      const why = (e instanceof Error ? e.message : String(e)).slice(0, 200);
      if (e instanceof NotWritten) return later(why);
      const empty = isEmptyRoom(why);
      shut = isShut(why); // after an answer with no message: the library asks this only then
      if (!empty && !shut) void checkLine(client);
      if (!empty && !shut && tried + 1 < FETCH_TRIES) return later(why);
      if (shut) log(`KAKAO_ROOM_REFUSED ${name} ${id} KakaoTalk gave no message and refuses the room (status -401), as one the account is no longer in; asked again at the next login`);
      else if (!empty) log(`KAKAO_MISSED_FAIL ${name} ${id} what came after ${before ?? "its start"} could not be fetched in ${FETCH_TRIES} tries, look in the room; new messages come in from here: ${why}`);
    }
    try {
      take(name, id, held.get(id) ?? []);
    } catch (e) {
      return later(e instanceof Error ? e.message : String(e));
    }
    behind.delete(id);
    held.delete(id);
    if (s.cursors[id] !== before) missed += 1;
    else if (shut) return; // nothing new to mark
    markSoon(id, MARK_DELAY_MS);
  };
  const catchUp = async (client: SessionClient): Promise<void> => {
    // new rooms: the ones this login brought, and every room an earlier login heard of
    try {
      for (const c of await client.getChats({})) {
        const name = nameOf(c.chat_id) ?? addRoom(o, s, c.chat_id, c.display_name, log);
        if (typeof c.type === "string") noteType(o, s, name, c.type, log);
      }
      for (const id of syncedRoomIds(o.syncDir)) if (nameOf(id) === undefined) addRoom(o, s, id, undefined, log);
    } catch (e) {
      log(`KAKAO_DISCOVER_FAIL ${(e instanceof Error ? e.message : String(e)).slice(0, 150)}`);
    }
    missed = 0;
    const ids = Object.values(s.rooms).map((r) => String(r.id));
    // a room made while there was no connection starts there, not at the usual backlog
    s.awayFrom = logins.at(-2)?.end;
    for (const id of ids) await fetchRoom(client, id);
    s.awayFrom = undefined;
    if (up?.client === client) log(`KAKAO_CAUGHT_UP ${ids.length} rooms looked at once, ${missed} had messages`);
  };

  // The client answers chat list and an empty message page from what the login brought: kept current with each push.
  const noteLast = (client: SessionClient, id: string, entry: PushedLog): Promise<void> =>
    client.executeWithReconnect(async ({ loginResult }) => {
      const chat = loginResult.chatDatas?.find((c) => idString(c["c"]) === id);
      if (chat) Object.assign(chat, { l: entry, ll: entry.logId, o: entry.sendAt, n: (typeof chat["n"] === "number" ? chat["n"] : 0) + 1 });
    });
  const onMessage = async (client: SessionClient, body: Record<string, unknown>): Promise<void> => {
    const entry = (body["chatLog"] ?? {}) as PushedLog;
    const id = idString(body["chatId"]);
    const logId = idString(entry.logId);
    if (id === null || logId === null || entry.authorId === undefined) {
      log("KAKAO_PARSE_FAIL a pushed message without its ids");
      return;
    }
    const alive = up?.client === client;
    if (alive) {
      up?.active.add(id);
      await noteLast(client, id, entry).catch(() => {}); // the connection has just ended: that list goes with it
    }
    const known = client.lookupAuthorName(id, entry.authorId);
    const msg: KMsg = { log_id: logId, author_id: entry.authorId, message: typeof entry.message === "string" ? entry.message : null, sent_at: entry.sendAt ?? Math.floor(now() / 1000), ...(known ? { author_name: known } : {}) };
    if (behind.has(id)) {
      held.set(id, [...(held.get(id) ?? []), msg]);
      return;
    }
    try {
      let name = nameOf(id);
      let earlier: KMsg[] = [];
      if (name === undefined) {
        const chat = await client.getChat(id).catch(() => undefined);
        name = addRoom(o, s, id, chat?.display_name, log);
        if (typeof chat?.type === "string") noteType(o, s, name, chat.type, log);
      }
      if (!s.cursors[id]) earlier = await client.getMessages(id, { count: 15 }).catch(ifEmpty);
      // only what came before this one: anything newer is pushed by itself, and taking it now would move the cursor past it
      take(name, id, [...earlier.filter((m) => BigInt(m.log_id) < BigInt(logId)), msg]);
    } catch (e) {
      log(`KAKAO_WATCH_FAIL ${id} ${logId}: ${e instanceof Error ? e.message : String(e)}`);
      // this message waits with whatever comes after it, so the cursor does not move past it
      behind.add(id);
      held.set(id, [msg]);
      if (up?.client !== client) return; // the next login fetches it
      void deps.sleep(FETCH_WAIT_MS).then(() => enqueue(() => fetchRoom(client, id, 1)));
      return;
    }
    if (userId(entry.authorId) === o.self) return;
    delete s.fails[id]; // a newer message has its own tries, now
    delete s.retryAt[id];
    markSoon(id, MARK_DELAY_MS);
  };

  // One login and the connection it brings, until that ends.
  const hold = async (why: string): Promise<End> => {
    const login: Login = { at: now(), why };
    logins.push(login);
    save(o.logins, logins);
    log(`KAKAO_LOGIN ${loginsInDay(logins, now())} of at most ${o.loginsADay} in 24 h: ${why}`);
    const finish = (end: End): End => {
      login.end = now();
      login.how = end.how;
      if (end.how === "unreached") logins.splice(logins.indexOf(login), 1);
      save(o.logins, logins);
      return end;
    };
    const client = deps.client();
    let moved = false;
    let gone = false;
    const ended = new Promise<End>((done) => {
      const end = (e: End) => {
        if (gone) return; // the first reason stands: closing the client can say "disconnected" once more, after a KICKOUT too
        gone = true;
        if (up?.client === client) up = undefined;
        off = `its connection ended (${e.text})`;
        done(e);
        client.close(); // for good: every later or repeated call on it fails before it could log in again
      };
      endNow = end;
      client.onSessionEvent((e) => {
        if (e.type === "kicked") end({ how: "kicked", text: "another device took the session over (KICKOUT)" });
        else if (e.type === "disconnected") end(moved ? { how: "moved", text: "the server moved the connection" } : { how: "dropped", text: "the connection ended" });
      });
    });
    client.onPush((packet) => {
      if (packet.method === "CHANGESVR") moved = true;
      else if (packet.method === "MSG") enqueue(() => onMessage(client, packet.body));
    });
    try {
      await client.login();
    } catch (e) {
      if (gone) return finish(await ended); // stopped meanwhile, not a missing sign-in
      client.close();
      return finish({ how: "no login", text: e instanceof Error ? (e.message.split("\n")[0] ?? "") : String(e) });
    }
    behind.clear();
    held.clear();
    for (const { id } of Object.values(s.rooms)) behind.add(String(id));
    if (gone) return finish(await ended); // stopped meanwhile: no login for nothing
    let session: KakaoSession;
    try {
      const first = await Promise.race([
        client.acquireSession(),
        ended,
        deps.sleep(LOGIN_LIMIT_MS).then(() => {
          throw new Error(`no answer to the login within ${LOGIN_LIMIT_MS / 1000} s`);
        }),
      ]);
      if ("how" in first) return finish(first);
      session = first;
      if (gone) return finish(await ended); // it ended in the same moment
    } catch (e) {
      client.close();
      return finish(loginEnd(e));
    }
    up = { client, session, active: new Set() };
    away = undefined;
    log("KAKAO_SESSION_UP the login was taken and the connection is held");
    enqueue(() => catchUp(client));
    void (async () => {
      while (up?.client === client) {
        await deps.sleep(LINE_CHECK_MS);
        await checkLine(client);
      }
    })();
    return finish(await ended);
  };

  const run = async (): Promise<void> => {
    let why = logins.length === 0 ? "first start" : "the process started";
    let misses = 0;
    let missedAt = 0;
    let lockBusy = false;
    const latest = logins.at(-1);
    let halted = s.expiredLogin !== null || (latest?.stopped === true && !latest.lifted); // the stop may be lifted while no watcher runs
    const halt = (text: string) => {
      off = `it stopped itself: ${text}`;
      stopWatching(o, s, now, log, text);
      halted = true;
      away = undefined;
      const login = logins.at(-1);
      if (login) login.stopped = true;
      save(o.logins, logins);
    };
    while (!quit) {
      if (stopped(o, s, log)) {
        if (off === "it is starting") off = "it stopped itself before this start";
        release?.(); // a new sign-in (kakao-login.ts) takes this lock
        release = undefined;
        await pause(STOPPED_LOOK_MS);
        continue;
      }
      if (halted) {
        halted = false;
        why = "the stop was lifted";
        for (const l of logins) l.lifted = true;
        save(o.logins, logins);
      }
      nowAway();
      if (loginsInDay(logins, now()) >= o.loginsADay) {
        halt(`after ${o.loginsADay} logins in 24 h, the most allowed`);
        continue;
      }
      const wait = Math.max(nextLogin(logins), misses > 0 ? missedAt + Math.min(MINUTE * 2 ** (misses - 1), HOUR) : Number.NEGATIVE_INFINITY) - now();
      if (wait > 0) {
        off = `it is not connected and tries again in ${Math.ceil(wait / MINUTE)} min (${why})`;
        log(`KAKAO_SESSION_WAIT next login in ${Math.ceil(wait / MINUTE)} min: ${why}`);
        await pause(wait);
        if (quit) break;
      }
      release ??= await deps.lock();
      if (!release) {
        off = `another KakaoTalk process (a watcher or a sign-in) holds the login's lock ${o.lock}`;
        if (!lockBusy) log(`KAKAO_LOCK_BUSY ${o.lock} is held by another KakaoTalk process: no login beside it`);
        lockBusy = true;
        await pause(MINUTE);
        continue;
      }
      lockBusy = false;
      if (quit) break;
      const end = await hold(why);
      if (end.how === "quit") break;
      why = end.text;
      log(`KAKAO_SESSION_DOWN ${end.how}: ${end.text}`);
      misses = end.how === "unreached" ? misses + 1 : 0;
      missedAt = now();
      if (end.how === "refused") halt(`after a refused login (${end.text}), no refresh or new sign-in tried for it`);
      else if (end.how === "kicked" || end.how === "no login") halt(`because ${end.text}`);
      else if (end.how === "expired") {
        // -950 is the one refusal whose meaning is known: the access token ran out and the refresh token renews it, once
        const before = logins.at(-2);
        const back: RefreshBack = before?.how === "expired" && !before.lifted ? { ok: false, why: "the refreshed login got -950 again" } : await deps.refresh();
        if (back.ok) log("KAKAO_AUTH_REFRESHED after an invalid access token reply: the next login uses the new token");
        else halt(`after an invalid access token reply, refresh failed (${back.why})`);
      }
    }
    release?.();
  };

  // gone: whether the caller has left; what has not begun by then does not go out.
  const command = async (words: readonly string[], budgetMs: number, gone: () => boolean = () => false): Promise<Answer> => {
    const deadline = now() + budgetMs;
    const parsed = parseCommand(words);
    if (typeof parsed === "string") return no(1, `error: ${parsed}`);
    const { name, operands } = parsed;
    const [room = ""] = operands;
    const run = async (one = parsed): Promise<Answer> => {
      if (!up) return no(OFF, `KAKAO_OFF the KakaoTalk watcher is not connected: ${off}; nothing was done`);
      const { client, active } = up;
      const answer = await runCommand(client, one, active);
      if (answer.code !== 0) void checkLine(client);
      return answer;
    };
    if (!up) return run();
    if (name === "message send") return delivered("KAKAO_SEND_FAILED ", "; look in the room before sending it again", await pace.turn(room, 0, deadline, gone, run));
    if (name === "message upload") return uploads(parsed, (one, files) => pace.turn(room, files, deadline, gone, () => run(one)));
    const answer = await run();
    if (name === "chat leave" && answer.code === 0) {
      const left = nameOf(room);
      if (left !== undefined) delete s.rooms[left];
      up?.active.delete(room);
      save(o.rooms, s.rooms);
    }
    return answer;
  };

  const stop = (): void => {
    quit = true;
    wake();
    endNow?.({ how: "quit", text: "the process was stopped" });
  };
  return { run, command, stop, idle: () => queue, state: s };
};

// One request a connection: a JSON line {"args": [...], "budget": <seconds>}, answered with one JSON line {code, out, err}.
// A Unix socket only this account can open; on native Windows a named pipe, which only this account may write to.
export const listen = async (path: string, command: (words: readonly string[], budgetMs: number, gone: () => boolean) => Promise<Answer>, platform: string = process.platform): Promise<Server> => {
  if (platform !== "win32") rmSync(path, { force: true });
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    let text = "";
    let asked = false;
    let gone = false; // no caller closes its side before the answer: one that does has ended or stopped waiting
    socket.setEncoding("utf8");
    for (const event of ["end", "close"] as const)
      socket.on(event, () => {
        gone = true;
        if (!asked) socket.end();
      });
    socket.on("error", () => socket.destroy());
    socket.on("data", (part: string) => {
      text += part;
      if (asked || !text.includes("\n")) return;
      asked = true;
      const answer = async (): Promise<Answer> => {
        const { args, budget } = JSON.parse(text.slice(0, text.indexOf("\n"))) as { args?: unknown; budget?: unknown };
        if (!Array.isArray(args) || !args.every((a) => typeof a === "string") || typeof budget !== "number") return no(2, "KAKAO_REFUSED a request the watcher does not read");
        return command(args, budget * 1000, () => gone);
      };
      void answer().catch((e: unknown) => no(1, `KAKAO_REFUSED ${e instanceof Error ? e.message : String(e)}`)).then((a) => socket.end(`${JSON.stringify(a)}\n`));
    });
  });
  const mask = process.umask(0o177);
  try {
    await new Promise<void>((done, fail) => {
      server.once("error", fail);
      server.listen(path, done);
    });
  } finally {
    process.umask(mask);
  }
  if (platform !== "win32") chmodSync(path, 0o600);
  return server;
};

// One command asked of the running watcher.
export const ask = (path: string, args: readonly string[], budgetS: number): Promise<Answer> =>
  new Promise((done) => {
    let text = "";
    const socket = connect(path, () => socket.write(`${JSON.stringify({ args, budget: budgetS })}\n`));
    const timer = setTimeout(() => {
      done(no(124, `KAKAO_TIMEOUT the watcher did not answer within ${budgetS} s: it may still have been done, look in the room before asking again`));
      socket.destroy();
    }, budgetS * 1000);
    const over = (answer: Answer) => {
      clearTimeout(timer);
      done(answer);
    };
    socket.setEncoding("utf8");
    socket.on("data", (part: string) => {
      text += part;
    });
    socket.on("end", () => {
      try {
        over(JSON.parse(text) as Answer);
      } catch {
        over(no(1, "KAKAO_FAIL the watcher ended before it answered: look in the room before asking again")); // nothing, or half an answer
      }
    });
    socket.on("error", (e: NodeJS.ErrnoException) =>
      over(e.code === "ENOENT" || e.code === "ECONNREFUSED" ? no(OFF, "KAKAO_OFF the KakaoTalk watcher is not running; nothing was done, and no command logs in by itself") : no(1, `KAKAO_FAIL ${e.message}`)));
  });

const BUDGETS_S: Readonly<Record<string, number>> = { "message send": 60, "message upload": 580 };

if (import.meta.main) {
  await resolveInstance(process.cwd());
  await loadEnvFile(envFilePath());
  const o = kakaoOptions(process.env);
  const words = process.argv.slice(2);
  if (words.length > 0) {
    const parsed = parseCommand(words);
    if (typeof parsed === "string") {
      console.error(`KAKAO_REFUSED ${parsed}. kakao-watch.ts alone is the watcher; its commands: chat list|leave, message list|send|upload|mark-read, member list, whoami`);
      process.exit(2);
    }
    // the watcher runs in another folder
    const asked = parsed.name === "message upload" ? { ...parsed, operands: parsed.operands.map((word, i) => (i === 0 ? word : resolve(word))) } : parsed;
    const answer = await ask(o.socket, wordsOf(asked), BUDGETS_S[parsed.name] ?? 100);
    // written out before the exit: a long answer to a pipe would be cut off
    await Bun.write(Bun.stdout, answer.out);
    await Bun.write(Bun.stderr, answer.err);
    process.exit(answer.code);
  }
  if (!o.self) {
    console.log("KAKAO_WATCH_OFF DORI_KAKAO_SELF_ID is not set");
    process.exit(0);
  }
  for (const file of [o.rooms, o.inbox, o.lock]) mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  // held until this process is gone: a second watcher would take the socket over
  if (!holdKakaoLock(join(dirname(o.rooms), "kakao-watch.lock"))) {
    console.error("KAKAO_WATCH_OFF another watcher already runs with this state directory");
    process.exit(1);
  }
  const log = (line: string) => console.log(`${new Date().toISOString()} ${line}`);
  const sdk = await loadSdk(o).catch((e: unknown) => {
    console.error(`KAKAO_WATCH_OFF ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  });
  const { mod, long } = sdk;
  const state = loadKakaoState(o);
  const watch = startSession(o, state, {
    client: () => new mod.KakaoTalkClient(),
    long,
    refresh: () => refreshLogin(mod),
    lock: async () => (await takeKakaoLock(o.lock, Date.now() + MINUTE))?.release,
    now: Date.now,
    sleep: Bun.sleep,
    log,
  });
  try {
    await listen(o.socket, watch.command);
  } catch (e) {
    console.error(`KAKAO_WATCH_OFF its local socket ${o.socket} cannot be opened (${e instanceof Error ? e.message : String(e)}): without it no command could use the one login, so the watcher does not start`);
    process.exit(1);
  }
  startKakaoProofSocket(process.env["DORI_KAKAO_PROOF_SOCKET"] || "dori-kakao-proof", state.proofRecords, console.log);
  console.log("KAKAO_WATCH_READY");
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, watch.stop);
  await watch.run();
  await watch.idle();
  if (process.platform !== "win32") rmSync(o.socket, { force: true });
  process.exit(0);
}
