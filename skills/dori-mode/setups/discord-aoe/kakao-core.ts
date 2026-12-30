// What the KakaoTalk watcher (kakao-watch.ts) and the sign-in (kakao-login.ts) share: settings, saved state, taking messages
// in, read marks, the stop, kakao.lock and agent-messenger's SDK. Nothing here logs in to KakaoTalk.
import { chmodSync, closeSync, existsSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { flockFile, holdAdmission } from "../../scripts/src/checkpoint-lock.ts";
import { appendInboxRow } from "../../scripts/src/inbox-append.ts";
import { rememberKakaoProof, type KakaoProofRow } from "./kakao-proof.ts";

export type KakaoOptions = {
  readonly self: string;
  readonly owner: string;
  readonly mention: RegExp | null;
  readonly cli: string;
  readonly lock: string;
  readonly rooms: string;
  readonly cursors: string;
  readonly marked: string;
  readonly gaveUp: string;
  readonly expired: string;
  readonly logins: string;
  readonly files: string;
  // where the watcher answers its commands: a Unix socket, on native Windows a named pipe
  readonly socket: string;
  readonly syncDir: string;
  readonly inbox: string;
  readonly newRoomBacklogS: number;
  readonly loginsADay: number;
  readonly filesADay: number;
  readonly anyGapMs: number;
  readonly roomGapMs: number;
};
// cursors: newest log id taken into the inbox; marked: newest log id a read mark succeeded for. They differ while a mark is
// pending or failed (retried at retryAt, backing off). gaveUp: the log id whose mark failed MARKREAD_TRIES times; that room
// is not marked again until a newer message moves its cursor. expiredLogin: the login file stamp the watcher stopped itself
// at (null: not stopped), saved in kakao-auth-expired.json so a restart with the same login stays off.
export type KakaoState = {
  proofRecords: Map<string, KakaoProofRow>;
  awayFrom?: number | undefined; // while a login's missed messages are fetched: when the connection before it ended
  rooms: Record<string, { id: string; type?: string }>;
  cursors: Record<string, string>;
  marked: Record<string, string>;
  gaveUp: Record<string, string>;
  fails: Record<string, number>;
  retryAt: Record<string, number>;
  expiredLogin: string | null;
  waitNoted: boolean;
};
export type KMsg = { log_id: string; author_id: number | string | { low: number; high: number }; author_name?: string; message: string | null; sent_at: number };

// Room types whose read mark the server does not move. A PlusChat is a KakaoTalk channel (the "카카오계정" room the
// account's notices arrive in): synced and marked like any room, the account's read mark there stayed where it was, so
// such a room is never marked read. The type comes from chat list or CHATINFO, never from a room id.
export const NO_READ_MARK_TYPES: ReadonlySet<string> = new Set(["PlusChat"]);
// Open chat (오픈채팅) room types as CHATONROOM names them. The server rejects a NOTIREAD in such a room unless it carries
// the room's link id (li); in any other room the li key must be absent.
export const OPEN_CHAT_TYPES: ReadonlySet<string> = new Set(["OM", "OD"]);

// Failed marks of one log id before the watcher stops and waits for a newer message in that room, and the waits between.
export const MARKREAD_TRIES = 5;
const MARK_WAIT_MS = 8000;
const MARK_WAIT_MAX_MS = 600_000;

const whole = (env: Record<string, string | undefined>, name: string, fallback: number): number => {
  const n = Number(env[name] ?? fallback);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`${name} must be a whole number above 0`);
  return n;
};
export const kakaoOptions = (env: Record<string, string | undefined>, platform: string = process.platform): KakaoOptions => {
  const stateDir = env["DORI_STATE_DIR"] || join(homedir(), ".dori", "state");
  const dir = env["DORI_KAKAO_STATE_DIR"] || stateDir;
  // agent-messenger's own config directory (its AGENT_MESSENGER_CONFIG_DIR rule), where the login file lives
  const syncDir = env["AGENT_MESSENGER_CONFIG_DIR"] || join(homedir(), ".config", "agent-messenger");
  return {
    self: env["DORI_KAKAO_SELF_ID"] || "",
    owner: env["DORI_KAKAO_OWNER_ID"] || "",
    mention: env["DORI_KAKAO_MENTION"] ? new RegExp(env["DORI_KAKAO_MENTION"], "i") : null,
    cli: env["DORI_KAKAO_CLI"] || "agent-messenger",
    lock: join(syncDir, "kakao.lock"),
    rooms: join(dir, "kakao-rooms.json"),
    cursors: join(dir, "kakao-cursors.json"),
    marked: join(dir, "kakao-markread.json"),
    gaveUp: join(dir, "kakao-markread-giveup.json"),
    expired: join(dir, "kakao-auth-expired.json"),
    logins: join(dir, "kakao-logins.json"),
    files: join(dir, "kakao-files.json"),
    socket: platform === "win32" ? `\\\\.\\pipe\\dori-kakao-${Bun.hash(resolve(dir).toLowerCase()).toString(16)}` : join(dir, "kakao-watch.sock"),
    syncDir,
    inbox: env["DORI_KAKAO_INBOX"] || env["DORI_DISCORD_INBOX"] || join(stateDir, "discord", "inbox.jsonl"),
    newRoomBacklogS: whole(env, "DORI_KAKAO_NEW_ROOM_BACKLOG_S", 600),
    loginsADay: whole(env, "DORI_KAKAO_LOGINS_A_DAY", 20),
    filesADay: whole(env, "DORI_KAKAO_FILES_A_DAY", 60),
    anyGapMs: whole(env, "DORI_KAKAO_SEND_GAP_MS", 2000),
    roomGapMs: whole(env, "DORI_KAKAO_ROOM_GAP_MS", 5000),
  };
};

// kakao.lock beside the login is held by whoever may log in: the watcher for as long as it runs, or kakao-login.ts for its
// sign-in. Two logins on one device evict each other, so every Dori on the computer that uses this login takes the same
// lock, whatever its state directory (orientpine/cytoplasm#321). It is the fork's kernel lock on that file, which is never
// removed: flock(2) on Unix, on native Windows an open that shares nothing, inherited by the processes the holder starts
// (as the flock fd is). The kernel lets go when the last holder is gone. Waits until `until`, then undefined. fd (Unix):
// the flock's file descriptor, which a command started as stdio[3] inherits.
export const LOCK_WAIT_S = 120;
export const LOCK_BUSY = 200;
export type KakaoLock = { readonly release: () => void; readonly fd: number | undefined };
export const holdKakaoLock = (lock: string): KakaoLock | undefined => {
  if (process.platform === "win32") {
    const release = holdAdmission(lock, "exclusive", true);
    return release && { release, fd: undefined };
  }
  const fd = flockFile(lock, "exclusive");
  return fd === undefined ? undefined : { release: () => closeSync(fd), fd };
};
export const takeKakaoLock = async (lock: string, until: number = Infinity): Promise<KakaoLock | undefined> => {
  for (;;) {
    const held = holdKakaoLock(lock);
    if (held || Date.now() >= until) return held;
    await Bun.sleep(50);
  }
};

// Only Linux is sure to have flock(1): native Windows and macOS ship none, so there kakao-login.ts holds the lock itself.
export const ownsLock = (platform: string): boolean => platform === "win32" || platform === "darwin";

export const readJson = <T>(path: string, fallback: T): T => {
  if (!existsSync(path)) return fallback;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch (e) {
    throw new Error(`${path} cannot be read: ${e instanceof Error ? e.message : String(e)}`);
  }
};

// Every room the account's logins have seen, from agent-messenger's own sync state. Each login writes the rooms it was
// told about there, so a room that first showed up in a message list login is here even though chat list never shows it.
export const syncedRoomIds = (dir: string): string[] => {
  if (!existsSync(dir)) return [];
  const files = readdirSync(dir).filter((f) => /^kakaotalk-sync-state-.*\.json$/.test(f));
  const longs = files.flatMap((f) => readJson<{ chatIds?: { low: number; high: number }[] }>(join(dir, f), {}).chatIds ?? []);
  return [...new Set(longs.map((id) => ((BigInt(id.high >>> 0) << 32n) | BigInt(id.low >>> 0)).toString()))];
};

// agent-messenger prints a user id past 2^53 (an open chat profile) as a BSON Long { low, high, unsigned }.
export const userId = (v: KMsg["author_id"]): string =>
  typeof v === "object" && v !== null ? ((BigInt(v.high >>> 0) << 32n) | BigInt(v.low >>> 0)).toString() : String(v);
// Whole or not at all: a crash or a full disk part way leaves the file as it was, or the watcher could not start again.
export const save = (path: string, value: unknown): void => {
  const tmp = `${path}.tmp`;
  rmSync(tmp, { force: true });
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  const mode = statSync(path, { throwIfNoEntry: false })?.mode;
  if (mode !== undefined) chmodSync(tmp, mode & 0o777);
  renameSync(tmp, path);
};

export const loadKakaoState = (o: KakaoOptions): KakaoState => ({
  proofRecords: new Map(),
  rooms: readJson(o.rooms, {}),
  cursors: readJson(o.cursors, {}),
  marked: readJson(o.marked, {}),
  gaveUp: readJson(o.gaveUp, {}),
  fails: {},
  retryAt: {},
  expiredLogin: readJson<{ login?: string } | null>(o.expired, null)?.login ?? null,
  waitNoted: false,
});

// The login file agent-messenger writes only when it signs in or refreshes; its mtime and size tell a new login.
const loginStamp = (o: KakaoOptions): string => {
  const file = join(o.syncDir, "kakaotalk-credentials.json");
  if (!existsSync(file)) return "none";
  const st = statSync(file);
  return `${st.mtimeMs}:${st.size}`;
};

export type Long = { toString(): string };
type LocoReply = { statusCode: number; body: Record<string, unknown> };
export type KakaoSession = {
  syncMessages(chatId: Long, count: number, cur: Long, max: Long): Promise<LocoReply>;
  markRead(chatId: Long, watermark: Long, linkId?: Long): Promise<LocoReply>;
  getChannelInfo(chatId: Long): Promise<LocoReply>;
  getConnection(): { sendPacket(method: string, body: object): Promise<{ statusCode: number }> } | null;
};

// status: NOTIREAD's own; watermark: how far the room is known to be read; type: set only for a room of a type in
// NO_READ_MARK_TYPES, where nothing was marked.
export type MarkBack = { status: number; watermark: string | null; type?: string; unsure?: string }; // unsure: sent and answered, but why it cannot be checked

// A 64-bit id as LOCO decodes it: a plain number when it fits, a BSON Long / { low, high } past 2^53. Zero means none.
export const idString = (v: unknown): string | null => {
  let id: bigint | null = null;
  if (typeof v === "number" && Number.isSafeInteger(v)) id = BigInt(v);
  else if (typeof v === "bigint") id = v;
  else if (typeof v === "string" && /^\d+$/.test(v)) id = BigInt(v);
  else if (v && typeof v === "object" && "low" in v && "high" in v) {
    const { low, high } = v as { low: number; high: number };
    id = (BigInt(high >>> 0) << 32n) | BigInt(low >>> 0);
  }
  return id !== null && id > 0n ? id.toString() : null;
};

// An open chat's link id from CHATINFO, which only reads the room and leaves its read state alone.
export async function openLinkId(session: KakaoSession, chatId: Long): Promise<string> {
  const info = await session.getChannelInfo(chatId);
  if (info.statusCode !== 0) throw new Error(`CHATINFO failed: statusCode=${info.statusCode}`);
  const chat = info.body["chatInfo"];
  const li = idString(chat && typeof chat === "object" ? (chat as Record<string, unknown>)["li"] : undefined);
  if (li === null) throw new Error(`CHATINFO gave no link id for open chat ${chatId}`);
  return li;
}

// SYNCMSG from cur, then NOTIREAD at logId, in one session (li: an open chat's link id); returns NOTIREAD's own
// status. The server acks NOTIREAD with status 0 and still drops it unless the same session first synced the room up to it.
export async function syncAndMark(session: KakaoSession, long: (id: string) => Long, chatId: string, logId: string, cur: string, li: string | null): Promise<number> {
  const sync = await session.syncMessages(long(chatId), 80, long(cur), long(logId));
  if (sync.statusCode !== 0) throw new Error(`SYNCMSG failed: statusCode=${sync.statusCode}`);
  // The server syncs nothing older than its floor: from a read mark below it SYNCMSG answers isOK false with the floor
  // as minLogId, and a NOTIREAD after that is acked and dropped. So such a sync is sent once more from the floor.
  const floor = idString(sync.body["minLogId"]);
  if (sync.body["isOK"] === false && floor !== null && BigInt(floor) > BigInt(cur)) {
    const again = await session.syncMessages(long(chatId), 80, long(floor), long(logId));
    if (again.statusCode !== 0) throw new Error(`SYNCMSG failed: statusCode=${again.statusCode}`);
  }
  const mark = li === null ? await session.markRead(long(chatId), long(logId)) : await session.markRead(long(chatId), long(logId), long(li));
  if (mark.statusCode !== 0) throw new Error(`NOTIREAD failed: statusCode=${mark.statusCode}`);
  return typeof mark.body["status"] === "number" ? mark.body["status"] : 0;
}

// The script a CLI on PATH runs. npm installs a CLI on native Windows as a .cmd shim that starts
// "%dp0%\node_modules\<package>\...\cli.js" (no symlink to resolve), so the script is read from the shim.
// The shim's target is split on both separators: its backslashes are not separators off Windows, where this
// branch is still reachable from the tests.
export const cliScript = (path: string): string => {
  if (!/\.cmd$/i.test(path)) return path;
  const target = /"%dp0%\\([^"]+\.js)"/.exec(readFileSync(path, "utf8"))?.[1];
  return target ? join(dirname(path), ...target.split(/[\\/]/)) : path;
};

// The agent-messenger SDK the CLI ships with (its CLI logs in for every call), found next to the resolved CLI
// script.
const kakaoSdk = (o: KakaoOptions): string => join(dirname(cliScript(realpathSync(Bun.which(o.cli) ?? o.cli))), "platforms", "kakaotalk", "index.js");

export type RefreshBack = { ok: true } | { ok: false; why: string };
type StoredAccount = { account_id?: unknown; oauth_token?: string; refresh_token?: string; device_uuid?: string };
export type KakaoAuthSdk = {
  CredentialManager: new () => {
    getAccount(): Promise<StoredAccount | null>;
    setAccount(account: StoredAccount & { updated_at: string }): Promise<void>;
    setCurrentAccount(id: unknown): Promise<void>;
    clearPendingLogin(): Promise<void>;
  };
  refreshKakaoOAuthToken(input: { accessToken: string | undefined; refreshToken: string; deviceUuid: string }): Promise<{ accessToken: string; refreshToken: string }>;
};
// The refresh that brought the login back on 2026-11-17 (the relogin lane's kakao-relogin.ts refresh): agent-messenger
// exports refreshKakaoOAuthToken but never calls it, so an expired access token stays expired. Says why, never a token.
export async function refreshLogin(mod: KakaoAuthSdk): Promise<RefreshBack> {
  const manager = new mod.CredentialManager();
  const account = await manager.getAccount();
  if (!account?.refresh_token || !account.device_uuid) return { ok: false, why: "no_refresh_token" };
  try {
    const renewed = await mod.refreshKakaoOAuthToken({ accessToken: account.oauth_token, refreshToken: account.refresh_token, deviceUuid: account.device_uuid });
    await manager.setAccount({ ...account, oauth_token: renewed.accessToken, refresh_token: renewed.refreshToken, updated_at: new Date().toISOString() });
    await manager.setCurrentAccount(account.account_id);
    await manager.clearPendingLogin();
    return { ok: true };
  } catch (error) {
    const e = error as { code?: string; serverStatus?: number; httpStatus?: number };
    return { ok: false, why: `${e.code ?? "error"} server=${e.serverStatus ?? "-"} http=${e.httpStatus ?? "-"}` };
  }
}

// What the watcher needs of agent-messenger's client; 2.40.0, the version it was tested with, has them.
const NEEDS = ["login", "acquireSession", "executeWithReconnect", "onPush", "onSessionEvent", "close", "lookupAuthorName", "getChats", "getChat", "getMessages", "getMessagePage"];

// The SDK and the Long its packets carry.
export const loadSdk = async (o: KakaoOptions) => {
  const sdk = kakaoSdk(o);
  const mod = await import(sdk);
  const lacks = NEEDS.filter((name) => typeof mod.KakaoTalkClient?.prototype?.[name] !== "function");
  if (lacks.length > 0) throw new Error(`agent-messenger beside ${o.cli} is too old for one held connection (no ${lacks.join(", ")}): install 2.40.0 or newer`);
  const { Long } = mod.Long ? mod : await import(Bun.resolveSync("bson", dirname(sdk)));
  return { mod, long: (id: string): Long => Long.fromString(id) };
};

export const addRoom = (o: KakaoOptions, s: KakaoState, id: string, title: string | null | undefined, log: (line: string) => void): string => {
  // anyone in a room may name it: on one line, or the name could put a line of its own into the log an alert filter reads.
  // A title another room has already is told apart by the id.
  const line = title?.replace(/\s+/g, " ").trim();
  const name = !line ? id : line in s.rooms ? `${line} (${id})` : line;
  s.rooms[name] = { id };
  save(o.rooms, s.rooms);
  log(`KAKAO_NEW_ROOM ${name} ${id}`);
  return name;
};

// Records a room's type; a room of a type the server keeps no read mark in gets one KAKAO_MARKREAD_SKIP line.
export const noteType = (o: KakaoOptions, s: KakaoState, name: string, type: string, log: (line: string) => void) => {
  const room = s.rooms[name];
  if (!room || room.type === type) return;
  s.rooms[name] = { ...room, type };
  save(o.rooms, s.rooms);
  if (NO_READ_MARK_TYPES.has(type)) log(`KAKAO_MARKREAD_SKIP ${name} ${room.id} ${type}: the server keeps no read mark in this room type, it is not marked read`);
};

// Takes a room's messages past its cursor into the inbox, one row and one KAKAO_MSG line each, and moves the cursor.
// The line shows the author's id, by which an alert filter knows the owner; the row has the name when it is known.
export const takeIn = (o: KakaoOptions, s: KakaoState, name: string, id: string, msgs: readonly KMsg[], now: () => number, log: (line: string) => void): void => {
  const sorted = [...msgs].sort((a, b) => (BigInt(a.log_id) < BigInt(b.log_id) ? -1 : 1));
  if (!s.cursors[id]) {
    // A room seen for the first time starts just before its messages of the last newRoomBacklogS seconds, so the message
    // that opened the room is taken in (owner 1580234667683094592, 2026-12-09); older backlog is neither taken in nor marked read.
    const cut = Math.min(now() / 1000 - o.newRoomBacklogS, (s.awayFrom ?? Number.POSITIVE_INFINITY) / 1000);
    const start = sorted.filter((m) => m.sent_at < cut).at(-1)?.log_id ?? (BigInt(sorted[0]!.log_id) - 1n).toString();
    s.cursors[id] = start;
    s.marked[id] = start;
    save(o.cursors, s.cursors);
    save(o.marked, s.marked);
    log(`KAKAO_CURSOR_INIT ${name} ${start} recent ${sorted.filter((m) => m.sent_at >= cut).length}`);
  }
  for (const m of sorted) {
    if (BigInt(m.log_id) <= BigInt(s.cursors[id] ?? "0")) continue;
    const author = userId(m.author_id);
    if (author === o.self) {
      s.cursors[id] = m.log_id;
      continue;
    }
    // A photo or feed post has no text (message null): it is still one row, with empty content.
    const text = m.message ?? "";
    const row = {
      ts: new Date(now()).toISOString(),
      id: m.log_id,
      channel_id: id,
      scope: "kakao",
      room: name,
      author_id: author,
      author_name: m.author_name ?? null,
      author_kind: o.owner.split(",").map((x) => x.trim()).includes(author) ? "owner" as const : "member" as const,
      content: text,
      sent_at: m.sent_at,
      mentions_self: o.mention ? o.mention.test(text) : false,
    };
    appendInboxRow(o.inbox, row);
    s.cursors[id] = m.log_id; // only now: a row that could not be written is still to come
    // A post without text cannot be the owner's instruction, so it never becomes a proof.
    if (text.trim()) rememberKakaoProof(s.proofRecords, row, now() / 1000);
    log(`KAKAO_MSG ${name} ${m.log_id} ${author}: ${text.trim() ? text.slice(0, 120).replace(/[\r\n]/g, " ") : "[no text]"}`);
  }
  save(o.cursors, s.cursors);
};

// What came of marking a room read at target: confirmed, a room type that keeps no mark, or a failure that is tried again
// (retryAt) until MARKREAD_TRIES. noAnswer says why back is null.
export const noteMark = (o: KakaoOptions, s: KakaoState, name: string, id: string, target: string, back: MarkBack | null, noAnswer: string, now: () => number, log: (line: string) => void): void => {
  if (back?.type && NO_READ_MARK_TYPES.has(back.type)) {
    delete s.fails[id];
    delete s.retryAt[id];
    noteType(o, s, name, back.type, log);
    return;
  }
  if (back && back.status === 0 && back.watermark !== null && BigInt(back.watermark) >= BigInt(target)) {
    const after = s.fails[id] ? ` after ${s.fails[id]} failed` : "";
    s.marked[id] = target;
    delete s.fails[id];
    delete s.retryAt[id];
    save(o.marked, s.marked);
    if (s.gaveUp[id] !== undefined) {
      delete s.gaveUp[id];
      save(o.gaveUp, s.gaveUp);
    }
    log(back.unsure === undefined ? `KAKAO_MARKREAD_OK ${name} ${target} server ${back.watermark}${after}` : `KAKAO_MARKREAD_SENT ${name} ${target} not confirmed: ${back.unsure}${after}`);
    return;
  }
  const why = !back ? noAnswer : back.status !== 0 ? `NOTIREAD status ${back.status}` : `server read mark ${back.watermark ?? "missing"} is behind ${target}`;
  const n = (s.fails[id] ?? 0) + 1;
  if (n >= MARKREAD_TRIES) {
    // Retrying a mark the server keeps refusing only repeats the alarm; a newer message (another target) starts over.
    delete s.fails[id];
    delete s.retryAt[id];
    s.gaveUp[id] = target;
    save(o.gaveUp, s.gaveUp);
    log(`KAKAO_MARKREAD_GIVEUP ${name} ${target} after ${n} failed, not marked again until a newer message: ${why}`);
    return;
  }
  const wait = Math.min(MARK_WAIT_MS * 2 ** (n - 1), MARK_WAIT_MAX_MS);
  s.fails[id] = n;
  s.retryAt[id] = now() + wait;
  log(`KAKAO_MARKREAD_FAIL ${name} ${target} attempt ${n}, retry in ${Math.round(wait / 1000)}s: ${why}`);
};

// Whether the watcher has stopped itself for this login (stopWatching); lifted by a new login file or by removing o.expired.
export const stopped = (o: KakaoOptions, s: KakaoState, log: (line: string) => void): boolean => {
  if (s.expiredLogin === null) return false;
  if (loginStamp(o) === s.expiredLogin && existsSync(o.expired)) {
    if (!s.waitNoted) log("KAKAO_AUTH_WAIT the login expired or was refused and its file has not changed since: the watcher stays off");
    s.waitNoted = true;
    return true;
  }
  s.expiredLogin = null;
  rmSync(o.expired, { force: true });
  log("KAKAO_AUTH_RESUMED the login file changed or the stop was lifted: connecting again");
  return false;
};

export const stopWatching = (o: KakaoOptions, s: KakaoState, now: () => number, log: (line: string) => void, why: string): void => {
  s.expiredLogin = loginStamp(o);
  s.waitNoted = true;
  const ts = new Date(now()).toISOString();
  save(o.expired, { login: s.expiredLogin, at: ts });
  const line = `KAKAO_AUTH_EXPIRED ${why}: the watcher is off until the login file changes`;
  log(line);
  const content = `${line}. The watcher makes no KakaoTalk call until someone signs the account in again as root, or removes ${o.expired} to try the same login once more; it then connects again by itself. Pass this on in the pair channel to the Dori that handles the KakaoTalk login.`;
  appendInboxRow(o.inbox, { ts, id: `kakao-auth-expired-${ts}`, kind: "kakao-auth-expired", content });
};
