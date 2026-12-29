// What the watcher does for its local socket: agent-messenger's KakaoTalk commands on the one held connection, with the same
// words in and the same JSON out as its CLI, and the pace they are sent at.
import { readFileSync, statSync } from "node:fs";
import { basename } from "node:path";
import { type KMsg, readJson, save } from "./kakao-core.ts";

type Sent = { success: boolean };
type Message = KMsg & { type: number };
type Chat = { chat_id: string; type?: string | number; display_name?: string | null };
type SendOne = (chat: string, data: Uint8Array, filename: string, mime?: string) => Promise<Sent>;
export type CommandClient = {
  getChats(options: { all?: boolean; search?: string; resolveTitles?: boolean }): Promise<Chat[]>;
  getChat(chat: string): Promise<Chat>;
  getMessages(chat: string, options: { count: number; from?: string }): Promise<Message[]>;
  getMembers(chat: string): Promise<unknown[]>;
  getProfile(): Promise<unknown>;
  leaveChat(chat: string): Promise<Sent>;
  markRead(chat: string, log: string, options?: { linkId: string }): Promise<Sent>;
  sendMessage(chat: string, text: string, options?: { replyTo: Message }): Promise<Sent>;
  sendMultiPhoto(chat: string, photos: { data: Uint8Array; filename: string }[]): Promise<Sent>;
  sendAttachment: SendOne;
  sendPhoto: SendOne;
  sendVideo: SendOne;
  sendAudio: SendOne;
  sendFile: SendOne;
};
export type Answer = { code: number; out: string; err: string };
export const OFF = 3;
export const BUSY = 4;
export const LIMIT = 5;
export const no = (code: number, err: string): Answer => ({ code, out: "", err: `${err}\n` });

// options with a value, options without, and how many operands, as agent-messenger's own commands take them
const COMMANDS: Readonly<Record<string, { readonly values?: readonly string[]; readonly flags?: readonly string[]; readonly least: number; readonly most: number }>> = {
  "chat list": { values: ["search"], flags: ["all", "resolve-titles"], least: 0, most: 0 },
  "chat leave": { least: 1, most: 1 },
  "message list": { values: ["count", "from"], least: 1, most: 1 },
  "message send": { values: ["reply-to"], least: 2, most: 2 },
  "message upload": { values: ["mime", "as"], least: 2, most: 31 },
  "message mark-read": { values: ["link-id"], least: 2, most: 2 },
  "member list": { least: 1, most: 1 },
  whoami: { least: 0, most: 0 },
};
const KINDS = ["auto", "photo", "video", "audio", "file", "multi"];
export type Command = { readonly name: string; readonly operands: readonly string[]; readonly options: Readonly<Record<string, string>> };

export const parseCommand = (words: readonly string[]): Command | string => {
  const name = words[0] === "whoami" ? "whoami" : words.slice(0, 2).join(" ");
  const spec = Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : undefined;
  if (!spec) return `unknown command '${name}'`;
  const operands: string[] = [];
  const options: Record<string, string> = {};
  const rest = words.slice(name === "whoami" ? 1 : 2);
  for (let word = rest.shift(), plain = false; word !== undefined; word = rest.shift()) {
    if (!plain && word === "--") plain = true;
    else if (plain || !word.startsWith("-") || word === "-") operands.push(word);
    else {
      const [, long = "", value] = /^--([a-z-]+)(?:=(.*))?$/s.exec(word === "-n" ? "--count" : word) ?? [];
      if (value === undefined && (long === "pretty" || spec.flags?.includes(long))) options[long] = "yes";
      else if (spec.values?.includes(long)) {
        const given = value ?? rest.shift();
        if (given === undefined) return `option '${word}' needs a value`;
        options[long] = given;
      } else return `unknown option '${word}'`; // --account too: the session holds the one signed-in account
    }
  }
  if (operands.length < spec.least || operands.length > spec.most) return `'${name}' takes ${spec.least === spec.most ? spec.least : `${spec.least} to ${spec.most}`} operands`;
  const { count, as: kind } = options;
  if (count !== undefined && !/^[1-9]\d{0,3}$/.test(count)) return `--count takes a number from 1 to 9999, not '${count}'`;
  if (kind !== undefined && !KINDS.includes(kind)) return `--as takes ${KINDS.join(", ")}, not '${kind}'`;
  if (kind === "multi" && operands.length < 3) return "--as=multi takes 2 or more files";
  return { name, operands, options };
};

// The words that parse to the same command again.
export const wordsOf = ({ name, operands, options }: Command): string[] => [
  ...name.split(" "), ...Object.entries(options).map(([long, value]) => (long === "pretty" || COMMANDS[name]?.flags?.includes(long) ? `--${long}` : `--${long}=${value}`)), "--", ...operands,
];

// parseCommand has checked the kind and the number of files.
const upload = (client: CommandClient, chat: string, paths: readonly string[], options: Readonly<Record<string, string>>): Promise<Sent> => {
  const files = paths.map((path) => ({ data: new Uint8Array(readFileSync(path)), filename: basename(path) }));
  const [file] = files;
  if (options["as"] === "multi" || !file) return client.sendMultiPhoto(chat, files);
  const { data, filename } = file;
  switch (options["as"]) {
    case "photo":
      return client.sendPhoto(chat, data, filename);
    case "video":
      return client.sendVideo(chat, data, filename);
    case "audio":
      return client.sendAudio(chat, data, filename);
    case "file":
      return client.sendFile(chat, data, filename, options["mime"]);
    default:
      return client.sendAttachment(chat, data, filename, options["mime"]);
  }
};

const send = async (client: CommandClient, chat: string, text: string, replyTo: string | undefined): Promise<Sent> => {
  if (replyTo === undefined) return client.sendMessage(chat, text);
  const target = (await client.getMessages(chat, { count: 100 })).find((m) => m.log_id === replyTo);
  if (!target) throw new Error(`Reply target log-id ${replyTo} not found in the latest 100 messages of chat ${chat}`);
  return client.sendMessage(chat, text, { replyTo: target });
};

// active: rooms a message came to on this connection. The client's own list is the one the login brought, so a room that
// has woken up since is asked for by itself.
const chats = async (client: CommandClient, options: Readonly<Record<string, string>>, active: ReadonlySet<string>): Promise<Chat[]> => {
  const search = options["search"];
  const list = await client.getChats({ all: "all" in options, resolveTitles: "resolve-titles" in options, ...(search === undefined ? {} : { search }) });
  const listed = new Set(list.map((c) => c.chat_id));
  for (const id of active) {
    if (listed.has(id)) continue;
    const chat = await client.getChat(id).catch(() => undefined); // a room that is gone does not take the list with it
    if (chat && (search === undefined || chat.display_name?.toLowerCase().includes(search.toLowerCase()))) list.push(chat);
  }
  return list;
};

export const runCommand = async (client: CommandClient, c: Command, active: ReadonlySet<string>): Promise<Answer> => {
  const [chat = "", second = ""] = c.operands;
  const { options } = c;
  const say = (result: unknown, code = 0): Answer => ({ code, out: `${JSON.stringify(result, null, options["pretty"] ? 2 : undefined)}\n`, err: "" });
  try {
    switch (c.name) {
      case "whoami":
        return say(await client.getProfile());
      case "chat list":
        return say(await chats(client, options, active));
      case "chat leave":
        {
          const result = await client.leaveChat(chat);
          return say(result, result.success ? 0 : 1);
        }
      case "member list":
        return say(await client.getMembers(chat));
      case "message list":
        return say(await client.getMessages(chat, { count: Number.parseInt(options["count"] ?? "20", 10), ...(options["from"] ? { from: options["from"] } : {}) }));
      case "message mark-read": {
        const result = await client.markRead(chat, second, options["link-id"] ? { linkId: options["link-id"] } : undefined);
        return say(result, result.success ? 0 : 1);
      }
      case "message send":
        return say(await send(client, chat, second, options["reply-to"]));
      default:
        return say(await upload(client, chat, c.operands.slice(1), options));
    }
  } catch (e) {
    return { code: 1, out: "", err: `${JSON.stringify({ error: e instanceof Error ? e.message : String(e) })}\n` };
  }
};

// A send counts only with a real log id: KakaoTalk can answer success with log_id 0 and post nothing (an album in an open
// chat, 2026-12-28), and a refused text comes back as success false. An answer that failed by itself keeps its own words.
export const delivered = (before: string, after: string, a: Answer): Answer => {
  if (a.code === BUSY || a.code === LIMIT || a.code === OFF) return a;
  let problem: string | undefined = a.code === 0 ? undefined : a.err.trim() || `exit ${a.code}`;
  if (a.out) {
    const result = JSON.parse(a.out) as { success?: unknown; log_id?: unknown; status_code?: unknown };
    if (result.success !== true) problem = `KakaoTalk did not confirm it (status ${result.status_code ?? "unknown"})`;
    else if (String(result.log_id ?? "0") === "0") problem = "KakaoTalk answered success without a message (log_id 0)";
  }
  return problem === undefined ? a : { ...a, code: a.code || 1, err: `${before}${problem}${after}\n` };
};

// agent-messenger waits 60 s for KakaoTalk to confirm a file, the transfer included: 59.0 MB is the largest that arrived
// (2026-12-15), 147 MB and 221 MB did not.
export const MAX_FILE_BYTES = 60_000_000;

// One message per file, in order; the first that does not arrive ends the upload. Only an explicit `--as multi` goes as one
// album.
export const uploads = async (c: Command, send: (one: Command, files: number) => Promise<Answer>): Promise<Answer> => {
  const [chat = "", ...paths] = c.operands;
  for (const path of paths) {
    const stat = statSync(path, { throwIfNoEntry: false });
    const size = stat?.isFile() ? stat.size : undefined;
    if (size === undefined || size > MAX_FILE_BYTES)
      return no(2, `KAKAO_REFUSED '${basename(path)}' ${size === undefined ? "is not a file" : `is ${(size / 1e6).toFixed(1)} MB, over the ${MAX_FILE_BYTES / 1e6} MB one file may be`}; nothing was sent`);
  }
  const batches = c.options["as"] === "multi" ? [paths] : paths.map((path) => [path]);
  let out = "";
  for (const [done, batch] of batches.entries()) {
    const names = batch.map((path) => `'${basename(path)}'`).join(", ");
    const after = `; ${done} of ${batches.length} sent before it, ${batches.length - done - 1} not tried; look in the room before sending it again`;
    const a = delivered(`KAKAO_UPLOAD_FAILED ${names}: `, after, await send({ ...c, operands: [chat, ...batch] }, batch.length));
    out += a.out;
    if (a.code !== 0 && done === 0) return a;
    // OFF, BUSY and LIMIT say that nothing went out and it may be asked again: not once a file has
    if (a.code !== 0) return { code: 1, out, err: a.err.startsWith("KAKAO_UPLOAD_FAILED") ? a.err : `KAKAO_UPLOAD_FAILED ${names}: ${a.err.trim().replace(/; nothing was (?:sent|done)\b.*$/s, "")}${after}\n` };
  }
  return { code: 0, out, err: "" };
};

export type PaceOptions = { readonly anyGapMs: number; readonly roomGapMs: number; readonly filesADay: number; readonly files: string };
const DAY = 86_400_000;
// What a send still needs before its caller stops waiting: with less left it is not begun. A file may take agent-messenger's
// whole 60 s.
const ANSWER_MS = 3000;
const FILE_MS = 60_000;

// Sends go out one at a time, anyGapMs after the last one and roomGapMs after the last one in the same room, and at most
// filesADay files in 24 hours (kept in a file over a restart). A send that would begin too late for its caller, or after its
// caller has left, is refused and never goes out afterwards.
export class Pace {
  private tail: Promise<unknown> = Promise.resolve();
  private last = Number.NEGATIVE_INFINITY;
  private readonly rooms = new Map<string, number>();
  constructor(private readonly o: PaceOptions, private readonly now: () => number, private readonly sleep: (ms: number) => Promise<unknown>) {}

  async turn(room: string, files: number, deadline: number, gone: () => boolean, job: () => Promise<Answer>): Promise<Answer> {
    const busy = no(BUSY, "KAKAO_BUSY other sends come first and this one could not begin in time; nothing was sent, try it again");
    const latest = deadline - ANSWER_MS - (files > 0 ? FILE_MS : 0);
    let begun = false;
    let dropped = false;
    const run = this.tail.then(async () => {
      const wait = Math.max(this.last + this.o.anyGapMs, (this.rooms.get(room) ?? Number.NEGATIVE_INFINITY) + this.o.roomGapMs) - this.now();
      if (dropped || gone() || this.now() + Math.max(wait, 0) > latest) return busy;
      if (wait > 0) await this.sleep(wait);
      if (dropped || gone()) return busy;
      begun = true;
      const sent = readJson<number[]>(this.o.files, []).filter((at) => at > this.now() - DAY);
      if (files > 0 && sent.length + files > this.o.filesADay)
        return no(LIMIT, `KAKAO_FILE_LIMIT ${sent.length} files went out in the last 24 hours and ${this.o.filesADay} is the limit; nothing was sent`);
      if (files > 0) save(this.o.files, [...sent, ...Array<number>(files).fill(this.now())]);
      try {
        const answer = await job();
        // the connection was gone before the job began: nothing went out, so it costs nothing
        if (files > 0 && answer.code === OFF) save(this.o.files, sent);
        return answer;
      } finally {
        this.last = this.now();
        this.rooms.set(room, this.last);
      }
    });
    this.tail = run.catch(() => {});
    const late = this.sleep(Math.max(latest - this.now(), 0)).then(() => {
      if (begun) return run;
      dropped = true;
      return busy;
    });
    return Promise.race([run, late]);
  }
}
