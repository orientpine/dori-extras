#!/usr/bin/env bun
// KakaoTalk watcher for a Dori with its own Kakao account (agent-messenger kakaotalk). Off unless DORI_KAKAO_SELF_ID is set.
// Polls every known room, appends new messages to the inbox, prints one KAKAO_MSG line each for the lead's monitor and
// marks them read. --once performs one tick and exits; --mark-read <chat> <log id> is the one-session mark a tick runs;
// --refresh renews the stored login with its refresh token, as a tick runs it once the login has expired.
import { closeSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { flockFile, holdAdmission } from "../../scripts/src/checkpoint-lock.ts";
import { envFilePath, loadEnvFile, resolveInstance } from "../../scripts/src/config.ts";
import { appendInboxRow } from "../../scripts/src/inbox-append.ts";
import { run, type Ran, type Runner } from "../../scripts/src/run.ts";
import { pruneKakaoProof, rememberKakaoProof, startKakaoProofSocket, type KakaoProofRow } from "./kakao-proof.ts";
export { handleKakaoProofRequest, lookupKakaoProof, normalizeKakaoQuote, startKakaoProofSocket } from "./kakao-proof.ts";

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
  readonly refused: string;
  readonly syncDir: string;
  readonly inbox: string;
  readonly pollMs: number;
  readonly sweepMs: number;
  readonly discoverMs: number;
  readonly newRoomBacklogS: number;
  readonly authFails: number;
  readonly loginRefusals: number;
  // process.platform, or the platform a test runs the watcher as: on native Windows and macOS kakao.lock is taken in this runtime (ownsLock)
  readonly platform: string;
};
// cursors: newest log id taken into the inbox; marked: newest log id a mark-read succeeded for. They differ while a
// mark-read is pending, failed (retried at retryAt, backing off) or re-armed by a sweep. gaveUp: the log id whose mark
// failed MARKREAD_TRIES times; that room is not marked again until a newer message moves its cursor. confirmed: the
// log id this run saw the server's read mark reach; a sweep leaves that room alone until a newer message.
export type KakaoState = {
  proofRecords: Map<string, KakaoProofRow>;
  rooms: Record<string, { id: string; type?: string }>;
  cursors: Record<string, string>;
  marked: Record<string, string>;
  confirmed: Record<string, string>;
  gaveUp: Record<string, string>;
  fails: Record<string, number>;
  retryAt: Record<string, number>;
  unread: Set<string>;
  lastSweep: number;
  lastDiscover: number;
  // The current run of refused logins (null: the last login was taken), saved in kakao-login-refused.json so a restart
  // does not start the waits over; the login file stamp polling stopped at (null: not stopped), saved in
  // kakao-auth-expired.json so a restart with the same login stays idle.
  refused: Refused | null;
  expiredLogin: string | null;
  waitNoted: boolean;
  // When flock first gave up waiting in the current run of busy replies (null: the lock was free at the last call), and
  // whether that run already raised its KAKAO_LOCK_STUCK alert.
  lockBusySince: number | null;
  lockNoted: boolean;
};
// n: refusals in a row; invalid: how many of the last ones in a row were -950; refreshed: whether this run had its one
// refresh; until: no login before this time; login: the login file stamp that was refused.
type Refused = { n: number; invalid: number; refreshed: boolean; until: number; login: string };
type KMsg = { log_id: string; author_id: number | string | { low: number; high: number }; author_name?: string; message: string | null; sent_at: number };
type KChat = { chat_id: string; type?: string | number; display_name?: string; unread_count?: number };

// Room types whose read mark the server does not move. A PlusChat is a KakaoTalk channel (the "카카오계정" room the
// account's notices arrive in): synced and marked like any room, the account's read mark there stayed where it was, so
// such a room is never marked read. The type comes from chat list or from CHATONROOM, never from a room id.
export const NO_READ_MARK_TYPES: ReadonlySet<string> = new Set(["PlusChat"]);
// Open chat (오픈채팅) room types as CHATONROOM names them. The server rejects a NOTIREAD in such a room unless it carries
// the room's link id (li); in any other room the li key must be absent.
export const OPEN_CHAT_TYPES: ReadonlySet<string> = new Set(["OM", "OD"]);
// Failed marks of one log id before the watcher stops and waits for a newer message in that room.
export const MARKREAD_TRIES = 5;
// Every call holds the account's lock: two agent-messenger logins on one device evict each other. The lock is
// kakao.lock beside the login (kakaoOptions), so every Dori on the computer that uses this login takes the same one,
// whatever its state directory (orientpine/cytoplasm#321: several Dori of one node each held their own). A message list whose
// flock the run timeout killed left its agent-messenger children holding the inherited lock for 4.5 hours (2026-12-11
// 18:59Z, every send waited behind it), so timeout(1) runs inside the lock: it signals its whole process group, and the
// command holding the lock ends at its limit even when the caller's kill reaches only flock. timeout(1) waits only for
// its own child, so a grandchild that ignores SIGTERM would outlive it: BOUNDED starts timeout in the background to learn
// its pid (its process group id) and SIGKILLs whatever is left of that group before the lock is let go. A descendant
// that leaves the group (setsid) is out of reach; agent-messenger does not. flock waits LOCK_WAIT_S at most and then
// answers LOCK_BUSY, a code none of the wrapped commands exits with (75 would be EX_TEMPFAIL); a lock busy for
// LOCK_STUCK_MS, longer than kakao.py's longest limit (an upload, 580 s), raises one alert for the lead.
export const LOCK_WAIT_S = 120;
export const LOCK_BUSY = 200;
export const LOCK_STUCK_MS = 20 * 60_000;
export const BOUNDED = 'timeout -k 5 "$0" "$@" & t=$!; wait "$t"; rc=$?; env kill -s KILL -- "-$t" 2>/dev/null; exit "$rc"';
export const underLock = (lock: string, limitS: number, argv: readonly string[]): string[] =>
  ["flock", "-w", String(LOCK_WAIT_S), "-E", String(LOCK_BUSY), lock, "sh", "-c", BOUNDED, String(limitS), ...argv];
const locked = (runner: Runner, o: KakaoOptions, limitS: number, argv: readonly string[]) =>
  runner(ownsLock(o.platform) ? boundedArgv(o.lock, limitS, argv) : underLock(o.lock, limitS, argv), { timeoutMs: (LOCK_WAIT_S + limitS + 30) * 1000 });

const positive = (value: string | undefined, fallback: number): number => {
  const n = Number(value ?? fallback);
  if (!Number.isFinite(n) || n <= 0) throw new Error("Kakao intervals must be positive");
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
    refused: join(dir, "kakao-login-refused.json"),
    syncDir,
    inbox: env["DORI_KAKAO_INBOX"] || env["DORI_DISCORD_INBOX"] || join(stateDir, "discord", "inbox.jsonl"),
    pollMs: positive(env["DORI_KAKAO_POLL_MS"], 8000),
    sweepMs: positive(env["DORI_KAKAO_SWEEP_MS"], 300_000),
    discoverMs: positive(env["DORI_KAKAO_DISCOVER_MS"], 20_000),
    newRoomBacklogS: positive(env["DORI_KAKAO_NEW_ROOM_BACKLOG_S"], 600),
    authFails: positive(env["DORI_KAKAO_AUTH_FAILS"], 3),
    loginRefusals: positive(env["DORI_KAKAO_LOGIN_REFUSALS"], 8),
    platform,
  };
};

// Every agent-messenger call on the account holds kakao.lock beside its login: two logins on one device evict each other. It is
// the fork's kernel lock on that file, which is never removed (holdAdmission): flock(2) on Unix, the very lock that
// `flock <lock> agent-messenger ...` and kakao-system/kakao.py take, and on native Windows, which has no flock, an open
// that shares nothing, inherited by the processes the holder starts (as the flock fd is). The kernel lets go when the
// last holder is gone. Waits while another holder has it, until `until`; then undefined. fd (Unix): the flock's file
// descriptor, which a command started as stdio[3] inherits; on Windows every handle the holder opens is inherited.
export type KakaoLock = { readonly release: () => void; readonly fd: number | undefined };
const holdKakaoLock = (lock: string): KakaoLock | undefined => {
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

// Only Linux is sure to have flock(1) and GNU timeout(1). Native Windows has none of flock(1), sh and timeout(1), and
// macOS ships neither flock(1) nor timeout(1) (orientpine/cytoplasm#321: an okdori on macOS): there underLock could only
// fail every call with 127. So on both every call runs as `kakao-watch.ts --bounded <lock> <limit> <command...>`
// (runBounded), the counterpart of underLock's `flock -w -E <lock> sh -c BOUNDED`, in this runtime: the same kernel
// lock (flock(2) through libc on macOS, so it excludes a flock(1) or kakao.py on the same file), the same wait and the
// same limit. Linux keeps underLock: kakao-system/kakao.py and every send take the same flock with the same bounds.
// Other Unixes keep it as well: checkpoint-lock.ts opens libc only by its Linux and macOS names.
export const ownsLock = (platform: string): boolean => platform === "win32" || platform === "darwin";
export const boundedArgv = (lock: string, limitS: number, argv: readonly string[]): string[] => [process.execPath, import.meta.path, "--bounded", lock, String(limitS), ...argv];

// taskkill /T ends a process with every process it started: agent-messenger's .cmd shim starts cmd.exe, which starts node.
const taskkillTree = async (pid: number): Promise<void> => {
  await Bun.spawn(["taskkill", "/T", "/F", "/PID", String(pid)], { stdout: "ignore", stderr: "ignore" }).exited;
};
// On Unix the command leads its own session and process group (detached: setsid, so it has no controlling terminal,
// which agent-messenger's calls never read), as timeout(1)'s child leads its own group in BOUNDED: a signal to the
// group reaches every process it started that did not leave the group. Gone already (ESRCH) is fine; any other failure
// is said, since the lock may then be let go while part of the group still runs.
const signalGroup = (pid: number, signal: NodeJS.Signals): void => {
  try {
    process.kill(-pid, signal);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ESRCH") console.error(`KAKAO_BOUNDED_KILL_FAIL ${signal} to group ${pid}: ${e instanceof Error ? e.message : String(e)}`);
  }
};
const termGroup = async (pid: number): Promise<void> => signalGroup(pid, "SIGTERM");

// --bounded: takes kakao.lock as flock -w -E does - waitMs (LOCK_WAIT_S) at most, apart from the command's limit, then
// LOCK_BUSY having run nothing, so the watcher's lockBusy alerts as on Linux - and hands it to the command (an
// inheritable handle on Windows, the flock fd as stdio[3] on Unix), so the command's whole tree holds it too and a
// watcher that dies (a restart of dori serve) does not free it under a running call. Then the command with this
// process's output: its exit code, or 124 once it ran past the limit, after its process tree was ended (killTree:
// taskkill /T on Windows, SIGTERM to its process group on Unix) while the command was still there to find its children
// by; a tree killer that fails, hangs or leaves the command running past graceMs is followed by a kill of the command
// itself (best effort: a grandchild it leaves keeps the inherited lock, and the watcher's KAKAO_LOCK_STUCK names it). On
// Unix whatever is left of the group is then SIGKILLed before the lock is let go, as BOUNDED does, at the limit or not.
// On Unix the command is outside this process's group, so a stop of the wrapper (SIGTERM, SIGINT, SIGHUP: a service
// stop or restart, Ctrl-C on --once) ends the command the same way and answers 128 + the signal number (STOP_SIGNALS),
// rather than leaving it holding the lock with no limit, the 2026-12-11 failure. A command that cannot start is 127, as
// sh answers. Only a wrapper SIGKILLed alone leaves its tree unbounded.
const STOP_SIGNALS = { SIGHUP: 1, SIGINT: 2, SIGTERM: 15 } as const;
type StopSignal = keyof typeof STOP_SIGNALS;
export const runBounded = async (lock: string, limitS: number, argv: readonly string[], killTree: (pid: number) => Promise<void> = process.platform === "win32" ? taskkillTree : termGroup, waitMs = LOCK_WAIT_S * 1000, graceMs = 5000): Promise<number> => {
  if (!lock || !Number.isFinite(limitS) || limitS <= 0 || limitS > 86_400 || argv.length === 0) {
    console.error("KAKAO_BOUNDED_USAGE kakao-watch.ts --bounded <lock> <limit s> <command...>");
    return 2;
  }
  const held = await takeKakaoLock(lock, Date.now() + waitMs);
  if (!held) {
    console.error(`KAKAO_LOCK_BUSY ${lock} still held by another KakaoTalk call after ${waitMs / 1000} s`);
    return LOCK_BUSY;
  }
  // the command's process group, SIGKILLed before the lock is let go (Unix)
  let group: number | undefined;
  // stop signals are taken from before the command exists, so none can end this wrapper alone once it has started
  let onStop: ((signal: StopSignal) => void) | undefined;
  const stopped = new Promise<StopSignal>((done) => {
    onStop = done;
  });
  const stops = held.fd === undefined ? [] : (Object.keys(STOP_SIGNALS) as StopSignal[]);
  for (const signal of stops) process.on(signal, onStop as (signal: StopSignal) => void);
  try {
    let p: Bun.Subprocess;
    try {
      p = held.fd === undefined ? Bun.spawn([...argv], { stdio: ["inherit", "inherit", "inherit"] }) : Bun.spawn([...argv], { stdio: ["inherit", "inherit", "inherit", held.fd], detached: true });
    } catch (e) {
      console.error(`KAKAO_BOUNDED_START_FAIL ${e instanceof Error ? e.message : String(e)}`);
      return 127;
    }
    if (held.fd !== undefined) group = p.pid;
    let timer: Timer | undefined;
    const pastLimit = new Promise<"past">((done) => {
      timer = setTimeout(() => done("past"), limitS * 1000);
    });
    try {
      const first = await Promise.race([p.exited, pastLimit, stopped]);
      if (typeof first === "number") return first;
      const ended = killTree(p.pid).catch((e: unknown) => console.error(`KAKAO_BOUNDED_KILL_FAIL ${e instanceof Error ? e.message : String(e)}`));
      const gone = await Promise.race([ended.then(() => p.exited).then(() => true), Bun.sleep(graceMs).then(() => false)]);
      if (!gone) p.kill("SIGKILL");
      return first === "past" ? 124 : 128 + STOP_SIGNALS[first];
    } finally {
      clearTimeout(timer);
    }
  } finally {
    // After a command that ended by itself its pid is already reaped, so an empty group's id could in principle be a new
    // group's by now and get this SIGKILL; BOUNDED's `kill -- -$t` has the same window, which needs the pid to wrap
    // around between the exit and this line.
    if (group !== undefined) signalGroup(group, "SIGKILL");
    // stop signals are let go only after the group is gone, so none can end the wrapper with it still running
    for (const signal of stops) process.off(signal, onStop as (signal: StopSignal) => void);
    held.release();
  }
};

const readJson = <T>(path: string, fallback: T): T => (existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as T) : fallback);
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
const save = (path: string, value: unknown) => writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
// The first tick sweeps with every known room counted as unread: a mark-read that returned success before a restart
// but left the badge is not remembered anywhere else, so each room is marked once more at start.
export const loadKakaoState = (o: KakaoOptions): KakaoState => {
  const rooms = readJson<Record<string, { id: string; type?: string }>>(o.rooms, {});
  return {
    proofRecords: new Map(),
    rooms,
    cursors: readJson(o.cursors, {}),
    marked: readJson(o.marked, {}),
    confirmed: {},
    gaveUp: readJson(o.gaveUp, {}),
    fails: {},
    retryAt: {},
    unread: new Set(Object.values(rooms).map((r) => String(r.id))),
    lastSweep: -Infinity,
    lastDiscover: -Infinity,
    refused: readJson<Refused | null>(o.refused, null),
    expiredLogin: readJson<{ login?: string } | null>(o.expired, null)?.login ?? null,
    waitNoted: false,
    lockBusySince: null,
    lockNoted: false,
  };
};

// The server's refusal of a login (agent-messenger protocol/login-response.js): -950 is an access token that is no longer
// valid, which a refresh can renew; what any other status means is not known.
const LOGIN_REFUSED = /LOGINLIST (?:invalid access token|rejected) \(status (-?\d+)\)/;
const INVALID_TOKEN = -950;
const REFUSED_WAIT_MS = 60_000;
const REFUSED_WAIT_MAX_MS = 60 * 60_000;
// The login file agent-messenger writes only when it signs in or refreshes; its mtime and size tell a new login.
const loginStamp = (o: KakaoOptions): string => {
  const file = join(o.syncDir, "kakaotalk-credentials.json");
  if (!existsSync(file)) return "none";
  const st = statSync(file);
  return `${st.mtimeMs}:${st.size}`;
};

const oneLine = (r: Ran, max: number) => (r.err || r.out).slice(0, max).replace(/\n/g, " ");
const parseList = <T>(out: string, key: string): T[] | null => {
  try {
    const j: unknown = JSON.parse(out);
    if (Array.isArray(j)) return j as T[];
    const inner = j && typeof j === "object" ? (j as Record<string, unknown>)[key] : undefined;
    return Array.isArray(inner) ? (inner as T[]) : [];
  } catch {
    return null;
  }
};

type Long = { toString(): string };
type LocoReply = { statusCode: number; body: Record<string, unknown> };
export type KakaoSession = {
  syncMessages(chatId: Long, count: number, cur: Long, max: Long): Promise<LocoReply>;
  markRead(chatId: Long, watermark: Long, linkId?: Long): Promise<LocoReply>;
  getChatInfo(chatId: Long): Promise<LocoReply>;
  getChannelInfo(chatId: Long): Promise<LocoReply>;
};
// type is set only when the room is of a type in NO_READ_MARK_TYPES; then nothing was marked.
export type MarkBack = { status: number; watermark: string | null; type?: string };
// Runs fn on a freshly logged-in session and closes it.
export type OpenSession = <T>(fn: (session: KakaoSession) => Promise<T>) => Promise<T>;

// The account's own read mark as the server holds it: CHATONROOM answers with members and their watermarks on its first
// call per session. Sent alone in a fresh session it left the unread count unchanged, so it reads without marking.
// Its "t" is the room type ("MultiChat", "DirectChat", "PlusChat"...).
async function serverReadMark(session: KakaoSession, chatId: Long, self: string): Promise<{ mark: string | null; type: string | null }> {
  const room = await session.getChatInfo(chatId);
  if (room.statusCode !== 0) throw new Error(`CHATONROOM failed: statusCode=${room.statusCode}`);
  const members = Array.isArray(room.body["a"]) ? room.body["a"].map(String) : [];
  const marks = Array.isArray(room.body["w"]) ? room.body["w"].map(String) : [];
  const at = members.indexOf(self);
  return { mark: at >= 0 ? (marks[at] ?? null) : null, type: typeof room.body["t"] === "string" ? room.body["t"] : null };
}

// A 64-bit id as LOCO decodes it: a plain number when it fits, a BSON Long / { low, high } past 2^53. Zero means none.
const idString = (v: unknown): string | null => {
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
async function openLinkId(session: KakaoSession, chatId: Long): Promise<string> {
  const info = await session.getChannelInfo(chatId);
  if (info.statusCode !== 0) throw new Error(`CHATINFO failed: statusCode=${info.statusCode}`);
  const chat = info.body["chatInfo"];
  const li = idString(chat && typeof chat === "object" ? (chat as Record<string, unknown>)["li"] : undefined);
  if (li === null) throw new Error(`CHATINFO gave no link id for open chat ${chatId}`);
  return li;
}

// The server acks NOTIREAD with status 0 and still drops it unless the same session first synced the chat from the
// account's read mark up to the target (SYNCMSG), which left the sender's "1" while the CLI said success. So: read the
// server's mark, sync from it and mark in a fresh session, then read the mark back in another fresh session.
export async function markReadConfirmed(open: OpenSession, long: (id: string) => Long, chatId: string, logId: string, from: string, self: string): Promise<MarkBack> {
  const readMark = (session: KakaoSession) => serverReadMark(session, long(chatId), self);
  const { mark: before, type } = await open(readMark);
  if (type !== null && NO_READ_MARK_TYPES.has(type)) return { status: 0, watermark: before, type };
  if (before !== null && BigInt(before) >= BigInt(logId)) return { status: 0, watermark: before };
  const status = await open(async (session) => {
    const li = type !== null && OPEN_CHAT_TYPES.has(type) ? await openLinkId(session, long(chatId)) : null;
    const cur = before ?? from;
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
  });
  return { status, watermark: (await open(readMark)).mark };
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

// The agent-messenger SDK the CLI ships with (its CLI has no sync, read-back or refresh), found next to the resolved CLI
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

async function markReadOnce(o: KakaoOptions, chatId: string, logId: string, from: string): Promise<MarkBack> {
  const sdk = kakaoSdk(o);
  const mod = await import(sdk);
  const { Long } = mod.Long ? mod : await import(Bun.resolveSync("bson", dirname(sdk)));
  const open: OpenSession = async (fn) => {
    const client = new mod.KakaoTalkClient();
    await client.login(undefined, undefined);
    try {
      return await client.executeWithReconnect(({ session }: { session: KakaoSession }) => fn(session));
    } finally {
      client.close();
    }
  };
  return markReadConfirmed(open, (id) => Long.fromString(id), chatId, logId, from, o.self);
}

const parseMarkBack = (out: string): MarkBack | null => {
  try {
    const j = JSON.parse(out) as MarkBack;
    return typeof j.status === "number" ? j : null;
  } catch {
    return null;
  }
};

// Records a room's type; a room of a type the server keeps no read mark in gets one KAKAO_MARKREAD_SKIP line.
const noteType = (o: KakaoOptions, s: KakaoState, name: string, type: string, log: (line: string) => void) => {
  const room = s.rooms[name];
  if (!room || room.type === type) return;
  s.rooms[name] = { ...room, type };
  save(o.rooms, s.rooms);
  if (NO_READ_MARK_TYPES.has(type)) log(`KAKAO_MARKREAD_SKIP ${name} ${room.id} ${type}: the server keeps no read mark in this room type, it is not marked read`);
};

// Every call is a login of its own, so a refused one ends the tick (true) instead of asking again for the next room, and
// the next login waits: 1 min, doubled with every refusal in a row up to 1 h. On 2026-12-29 status -329 was read as one
// room's failure and the watcher logged in about 40 times a minute for 31 minutes.
// After authFails -950 in a row --refresh runs once, and polling goes on when it works. Any other status never leads to a
// refresh or a new sign-in. When the refresh fails, the refreshed login gets authFails -950 more, or loginRefusals
// refusals of any kind came in a row, the watcher stops calling KakaoTalk (more logins risk the account being restricted)
// and stays up without polling until the login file changes or kakao-auth-expired.json is removed: exiting would only
// make systemd (Restart=always) start it again. One KAKAO_AUTH_EXPIRED line and one inbox row per stop; a restart with
// that login prints KAKAO_AUTH_WAIT.
async function loginRefused(o: KakaoOptions, s: KakaoState, r: Ran, runner: Runner, now: () => number, log: (line: string) => void): Promise<boolean> {
  if (r.code === 0) {
    if (s.refused) rmSync(o.refused, { force: true });
    s.refused = null;
    return false;
  }
  const found = LOGIN_REFUSED.exec(`${r.err}\n${r.out}`);
  if (!found) return false;
  const status = Number(found[1]);
  const run = s.refused ?? { n: 0, invalid: 0, refreshed: false, until: 0, login: "" };
  run.n += 1;
  run.invalid = status === INVALID_TOKEN ? run.invalid + 1 : 0;
  run.login = loginStamp(o);
  s.refused = run;
  const wait = Math.min(REFUSED_WAIT_MS * 2 ** (run.n - 1), REFUSED_WAIT_MAX_MS);
  run.until = now() + wait;
  save(o.refused, run);
  if (run.invalid >= o.authFails) {
    let why = "the refreshed login got -950 again";
    if (!run.refreshed) {
      const rr = await locked(runner, o, 60, [process.execPath, import.meta.path, "--refresh"]);
      if (lockBusy(o, s, rr, now, log)) return true;
      const back = rr.code === 0 ? parseRefreshBack(rr.out) : null;
      if (back?.ok) {
        log(`KAKAO_AUTH_REFRESHED after ${run.invalid} invalid access token replies in a row: polling goes on`);
        s.refused = { n: 0, invalid: 0, refreshed: true, until: 0, login: loginStamp(o) };
        save(o.refused, s.refused);
        return false;
      }
      why = back ? back.why : `refresh did not run: ${oneLine(rr, 150)}`;
    }
    stopPolling(o, s, now, log, `after ${run.invalid} invalid access token replies in a row, refresh failed (${why})`);
  } else if (run.n >= o.loginRefusals) {
    stopPolling(o, s, now, log, `after ${run.n} refused logins in a row, the last with status ${status}, no refresh or new sign-in tried for it`);
  } else {
    log(`KAKAO_LOGIN_REFUSED status ${status}, ${run.n} in a row: this tick stops, next login in ${wait / 60_000} min`);
  }
  return true;
}

const stopPolling = (o: KakaoOptions, s: KakaoState, now: () => number, log: (line: string) => void, why: string): void => {
  s.expiredLogin = loginStamp(o);
  s.waitNoted = true;
  const ts = new Date(now()).toISOString();
  save(o.expired, { login: s.expiredLogin, at: ts });
  s.refused = null;
  rmSync(o.refused, { force: true });
  const line = `KAKAO_AUTH_EXPIRED ${why}: polling stopped until the login file changes`;
  log(line);
  const content = `${line}. The watcher makes no KakaoTalk call until someone signs the account in again as root, or removes ${o.expired} to try the same login once more; it then polls again by itself. Pass this on in the pair channel to the Dori that handles the KakaoTalk login.`;
  appendInboxRow(o.inbox, { ts, id: `kakao-auth-expired-${ts}`, kind: "kakao-auth-expired", content });
};

// True when flock gave up waiting for the lock; the tick then stops, as every further call would wait as long. The
// first busy reply of a run prints KAKAO_LOCK_BUSY; once the lock has been busy LOCK_STUCK_MS, one KAKAO_LOCK_STUCK
// line and one inbox row; the next call that gets the lock prints KAKAO_LOCK_FREE after an alert.
const lockBusy = (o: KakaoOptions, s: KakaoState, r: Ran, now: () => number, log: (line: string) => void): boolean => {
  if (r.code !== LOCK_BUSY) {
    if (s.lockNoted) log("KAKAO_LOCK_FREE the KakaoTalk lock is free again: polling goes on");
    s.lockBusySince = null;
    s.lockNoted = false;
    return false;
  }
  if (s.lockBusySince === null) {
    s.lockBusySince = now() - LOCK_WAIT_S * 1000;
    log(`KAKAO_LOCK_BUSY waited ${LOCK_WAIT_S}s for ${o.lock}: this tick stops`);
  }
  const busy = now() - s.lockBusySince;
  if (!s.lockNoted && busy >= LOCK_STUCK_MS) {
    s.lockNoted = true;
    const ts = new Date(now()).toISOString();
    const line = `KAKAO_LOCK_STUCK ${o.lock} has been busy for ${Math.round(busy / 60_000)} min: no KakaoTalk call (poll, send, upload) can run`;
    log(line);
    const content = `${line}. Every call is bounded by timeout(1), so the holder is something that bypassed it. Find it with the lock file's inode in /proc/locks and end it as root.`;
    appendInboxRow(o.inbox, { ts, id: `kakao-lock-stuck-${ts}`, kind: "kakao-lock-stuck", content });
  }
  return true;
};

const parseRefreshBack = (out: string): RefreshBack | null => {
  try {
    const j = JSON.parse(out) as RefreshBack;
    return j.ok === true ? { ok: true } : j.ok === false && typeof j.why === "string" ? j : null;
  } catch {
    return null;
  }
};

export async function kakaoTick(o: KakaoOptions, s: KakaoState, runner: Runner, now: () => number, log: (line: string) => void): Promise<void> {
  pruneKakaoProof(s.proofRecords, now() / 1000);
  if (s.expiredLogin !== null) {
    if (loginStamp(o) === s.expiredLogin && existsSync(o.expired)) {
      if (!s.waitNoted) log("KAKAO_AUTH_WAIT the login expired or was refused and its file has not changed since: not polling");
      s.waitNoted = true;
      return;
    }
    s.expiredLogin = null;
    rmSync(o.expired, { force: true });
    log("KAKAO_AUTH_RESUMED the login file changed or the stop was lifted: polling again");
  }
  if (s.refused && s.refused.login !== loginStamp(o)) {
    s.refused = null; // a new sign-in is tried at once
    rmSync(o.refused, { force: true });
  }
  if (s.refused && now() < s.refused.until) return;
  const kakao = (args: string[], limitS: number) => locked(runner, o, limitS, [o.cli, "kakaotalk", ...args]);

  if (now() - s.lastDiscover >= o.discoverMs) {
    const r = await kakao(["chat", "list", "--all"], 90);
    if (lockBusy(o, s, r, now, log)) return;
    s.lastDiscover = now();
    const chats = r.code === 0 ? parseList<KChat>(r.out, "chats") : null;
    if (await loginRefused(o, s, r, runner, now, log)) return;
    if (r.code !== 0) log(`KAKAO_DISCOVER_FAIL ${oneLine(r, 150)}`);
    const known = new Map(Object.entries(s.rooms).map(([name, v]) => [String(v.id), name]));
    for (const c of chats ?? []) {
      // chat list returns only chats changed since the account's last sync, so an unread count here is a hint, not a census.
      if ((c.unread_count ?? 0) > 0) s.unread.add(String(c.chat_id));
      let name = known.get(String(c.chat_id));
      if (name === undefined) {
        name = c.display_name || String(c.chat_id);
        s.rooms[name] = { id: String(c.chat_id) };
        save(o.rooms, s.rooms);
        log(`KAKAO_NEW_ROOM ${name} ${c.chat_id}`);
      }
      if (typeof c.type === "string") noteType(o, s, name, c.type, log);
    }
    // With a sync state chat list can come back empty, so it finds a new room only if its own login is the first to hear
    // of it. The sync state keeps what every login heard. Such a room has no display name yet, so its id names it.
    try {
      for (const id of syncedRoomIds(o.syncDir)) {
        if (known.has(id) || Object.values(s.rooms).some((v) => String(v.id) === id)) continue;
        s.rooms[id] = { id };
        save(o.rooms, s.rooms);
        log(`KAKAO_NEW_ROOM ${id} ${id}`);
      }
    } catch (e) {
      log(`KAKAO_DISCOVER_FAIL sync state: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // A room with an unread hint is marked again, unless the server's read mark was already seen at its marked log id:
  // that mark does not move back, and re-arming it only repeats KAKAO_MARKREAD_OK on the same id every sweep.
  if (now() - s.lastSweep >= o.sweepMs) {
    s.lastSweep = now();
    for (const { id } of Object.values(s.rooms)) {
      if (s.unread.has(id) && s.confirmed[id] !== s.marked[id]) delete s.marked[id];
    }
    s.unread.clear();
  }

  for (const [name, { id }] of Object.entries(s.rooms)) {
    const r = await kakao(["message", "list", id, "-n", "15"], 60);
    if (lockBusy(o, s, r, now, log)) return;
    if (await loginRefused(o, s, r, runner, now, log)) return;
    if (r.code !== 0) {
      log(`KAKAO_POLL_FAIL ${id} ${oneLine(r, 200)}`);
      continue;
    }
    const msgs = parseList<KMsg>(r.out, "messages");
    if (!msgs) {
      log(`KAKAO_PARSE_FAIL ${id}`);
      continue;
    }
    if (msgs.length === 0) continue;
    const sorted = [...msgs].sort((a, b) => (BigInt(a.log_id) < BigInt(b.log_id) ? -1 : 1));
    if (!s.cursors[id]) {
      // A room seen for the first time starts just before its messages of the last newRoomBacklogS seconds, so the message
      // that opened the room is taken in (owner 1580234667683094592, 2026-12-09); older backlog is neither taken in nor marked read.
      const cut = now() / 1000 - o.newRoomBacklogS;
      const start = sorted.filter((m) => m.sent_at < cut).at(-1)?.log_id ?? (BigInt(sorted[0]!.log_id) - 1n).toString();
      s.cursors[id] = start;
      s.marked[id] = start;
      save(o.cursors, s.cursors);
      save(o.marked, s.marked);
      log(`KAKAO_CURSOR_INIT ${name} ${start} recent ${sorted.filter((m) => m.sent_at >= cut).length}`);
    }
    for (const m of sorted) {
      if (BigInt(m.log_id) <= BigInt(s.cursors[id] ?? "0")) continue;
      s.cursors[id] = m.log_id;
      const author = userId(m.author_id);
      if (author === o.self) continue;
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
      // A post without text cannot be the owner's instruction, so it never becomes a proof.
      if (text.trim()) rememberKakaoProof(s.proofRecords, row, now() / 1000);
      log(`KAKAO_MSG ${name} ${m.log_id} ${m.author_name ?? author}: ${text.trim() ? text.slice(0, 120).replace(/\n/g, " ") : "[no text]"}`);
    }
    save(o.cursors, s.cursors);
    const target = s.cursors[id] ?? "";
    if (NO_READ_MARK_TYPES.has(s.rooms[name]?.type ?? "")) continue;
    if (s.marked[id] === target || s.gaveUp[id] === target || now() < (s.retryAt[id] ?? 0)) continue;
    // Marked only when the server's own read mark for this account reached the target; anything else is retried.
    const from = sorted.find((m) => BigInt(m.log_id) < BigInt(target))?.log_id ?? "0";
    const mr = await locked(runner, o, 60, [process.execPath, import.meta.path, "--mark-read", id, target, from]);
    if (lockBusy(o, s, mr, now, log)) return;
    const refused = await loginRefused(o, s, mr, runner, now, log);
    const back = mr.code === 0 ? parseMarkBack(mr.out) : null;
    if (back?.type && NO_READ_MARK_TYPES.has(back.type)) {
      delete s.fails[id];
      delete s.retryAt[id];
      noteType(o, s, name, back.type, log);
      continue;
    }
    if (back && back.status === 0 && back.watermark !== null && BigInt(back.watermark) >= BigInt(target)) {
      const after = s.fails[id] ? ` after ${s.fails[id]} failed` : "";
      s.marked[id] = target;
      s.confirmed[id] = target;
      delete s.fails[id];
      delete s.retryAt[id];
      save(o.marked, s.marked);
      if (s.gaveUp[id] !== undefined) {
        delete s.gaveUp[id];
        save(o.gaveUp, s.gaveUp);
      }
      log(`KAKAO_MARKREAD_OK ${name} ${target} server ${back.watermark}${after}`);
      continue;
    }
    const why =
      mr.code !== 0 ? oneLine(mr, 150) : !back ? `unreadable reply ${oneLine(mr, 100)}` : back.status !== 0 ? `NOTIREAD status ${back.status}` : `server read mark ${back.watermark ?? "missing"} is behind ${target}`;
    const n = (s.fails[id] ?? 0) + 1;
    if (n >= MARKREAD_TRIES) {
      // Retrying a mark the server keeps refusing only repeats the alarm; a newer message (another target) starts over.
      delete s.fails[id];
      delete s.retryAt[id];
      s.gaveUp[id] = target;
      save(o.gaveUp, s.gaveUp);
      log(`KAKAO_MARKREAD_GIVEUP ${name} ${target} after ${n} failed, not marked again until a newer message: ${why}`);
      if (refused) return;
      continue;
    }
    const wait = Math.min(o.pollMs * 2 ** (n - 1), 2 * o.sweepMs);
    s.fails[id] = n;
    s.retryAt[id] = now() + wait;
    log(`KAKAO_MARKREAD_FAIL ${name} ${target} attempt ${n}, retry in ${Math.round(wait / 1000)}s: ${why}`);
    if (refused) return; // counted as this room's failed mark too, so the rooms after it get their turn
  }
}

if (import.meta.main) {
  const bounded = process.argv.indexOf("--bounded");
  if (bounded >= 0) process.exit(await runBounded(process.argv[bounded + 1] ?? "", Number(process.argv[bounded + 2]), process.argv.slice(bounded + 3)));
  await resolveInstance(process.cwd());
  await loadEnvFile(envFilePath());
  const options = kakaoOptions(process.env);
  if (!options.self) {
    console.log("KAKAO_WATCH_OFF DORI_KAKAO_SELF_ID is not set");
    process.exit(0);
  }
  const at = process.argv.indexOf("--mark-read");
  if (at >= 0) {
    console.log(JSON.stringify(await markReadOnce(options, process.argv[at + 1] ?? "", process.argv[at + 2] ?? "", process.argv[at + 3] ?? "0")));
    process.exit(0);
  }
  if (process.argv.includes("--refresh")) {
    console.log(JSON.stringify(await refreshLogin(await import(kakaoSdk(options)))));
    process.exit(0);
  }
  for (const file of [options.rooms, options.inbox, options.lock]) mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const state = loadKakaoState(options);
  const log = (line: string) => console.log(`${new Date().toISOString()} ${line}`);
  const tick = () => kakaoTick(options, state, run, Date.now, log);
  if (process.argv.includes("--once")) {
    await tick();
    console.log("KAKAO_WATCH_ONCE");
  } else {
    startKakaoProofSocket(process.env["DORI_KAKAO_PROOF_SOCKET"] || "dori-kakao-proof", state.proofRecords, console.log);
    console.log("KAKAO_WATCH_READY");
    for (;;) {
      await tick().catch((e: unknown) => log(`KAKAO_WATCH_FAIL ${e instanceof Error ? e.message : String(e)}`));
      await Bun.sleep(options.pollMs);
    }
  }
}
