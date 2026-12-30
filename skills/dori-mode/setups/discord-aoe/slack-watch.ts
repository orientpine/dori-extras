#!/usr/bin/env bun
// Slack watcher for a Dori with its own Slack app (a bot, never a member's account). Off unless DORI_SLACK_APP_TOKEN is
// set. Socket Mode: no public port, one outgoing WebSocket. Each human message the bot can see becomes one inbox row
// (scope "slack"); a DM, a mention of the bot or a reply in a thread the Dori posted in also prints one SLACK_MSG line for
// the lead's monitor. Replies go out with dori send slack --to <channel> [--thread <ts>] under the bot's name.
// --wait waits for the tokens instead of exiting; --set-tokens asks for them on the terminal and writes them to dori.env.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { configPath, envFilePath, loadConfig, loadEnvFile, resolveInstance } from "../../scripts/src/config.ts";
import { appendInboxRow } from "../../scripts/src/inbox-append.ts";
import { newAttempt, noteUneyed, readUneyed } from "../../scripts/src/messenger/slack.ts";
import { fromOtherSlackIdentity } from "../../scripts/src/messenger/slack-identity.ts";
import { slackToken, TokenFileError } from "../../scripts/src/slack-token.ts";
import type { LedgerThread } from "../../scripts/src/messenger/thread-ledger.ts";

export type SlackWatchOptions = {
  readonly appToken: string;
  readonly botToken: string;
  // why the bot token file cannot be used (#201), naming the path, never the value
  readonly botTokenProblem?: string;
  readonly owner: readonly string[];
  // the Dori's names, as DORI_KAKAO_MENTION is for KakaoTalk: a person's message holding one wakes the lead like a mention
  readonly mention: RegExp | null;
  readonly api: string;
  readonly inbox: string;
  readonly threads: string;
  // the record of messages dori send slack answered and took the eyes off (noteUneyed in messenger/slack.ts)
  readonly uneyed: string;
};

// The bot token as every dori command reads it (#201): DORI_SLACK_TOKEN, else the file DORI_SLACK_TOKEN_FILE names, which is
// what a lane or a handed-over or revived lead gets (the variable blanked).
const botTokenOf = (env: Record<string, string | undefined>): { readonly botToken: string; readonly botTokenProblem?: string } => {
  try {
    return { botToken: slackToken(env)?.trim() ?? "" };
  } catch (e) {
    return { botToken: "", botTokenProblem: e instanceof TokenFileError ? e.message : "DORI_SLACK_TOKEN_FILE cannot be read" };
  }
};

export const slackWatchOptions = (env: Record<string, string | undefined>, stateDir: string): SlackWatchOptions => ({
  appToken: env["DORI_SLACK_APP_TOKEN"]?.trim() ?? "",
  ...botTokenOf(env),
  owner: (env["DORI_SLACK_OWNER_ID"] ?? "").split(",").map((x) => x.trim()).filter(Boolean),
  mention: env["DORI_SLACK_MENTION"]?.trim() ? new RegExp(env["DORI_SLACK_MENTION"].trim(), "i") : null,
  api: env["DORI_SLACK_API"]?.trim() || "https://slack.com/api",
  inbox: env["DORI_DISCORD_INBOX"]?.trim() || join(stateDir, "discord", "inbox.jsonl"),
  threads: join(stateDir, "slack-threads.json"),
  uneyed: join(stateDir, "slack-uneyed.log"),
});

// Why the watcher cannot run yet, or "" when both tokens are there. Only the prefix is checked, never printed whole.
export const missingTokens = (o: Pick<SlackWatchOptions, "appToken" | "botToken" | "botTokenProblem">): string =>
  !o.appToken
    ? "DORI_SLACK_APP_TOKEN is not set"
    : !o.appToken.startsWith("xapp-")
      ? "DORI_SLACK_APP_TOKEN is not an app-level token (xapp-)"
      : o.botTokenProblem
        ? o.botTokenProblem
        : !o.botToken
        ? "DORI_SLACK_TOKEN is not set"
        : !o.botToken.startsWith("xoxb-")
          ? "DORI_SLACK_TOKEN is not a bot token (xoxb-): this watcher never uses a member's token"
          : "";

export type SlackEvent = {
  readonly type?: string;
  readonly subtype?: string;
  readonly channel?: string;
  readonly channel_type?: string;
  readonly user?: string;
  readonly bot_id?: string;
  readonly text?: string;
  readonly ts?: string;
  readonly thread_ts?: string;
  readonly files?: readonly { readonly name?: string }[];
};
export type Self = { readonly userId: string; readonly botId: string };
export type Addressed = "dm" | "mention" | "own-thread" | "name" | null;

const SEEN_MAX = 2000;

export type WatchDeps = {
  readonly call: (method: string, params: Record<string, unknown>) => Promise<Record<string, unknown>>;
  readonly threads: () => Promise<readonly LedgerThread[]>;
  readonly append: (row: Record<string, unknown>) => void;
  readonly log: (line: string) => void;
  readonly now: () => number;
  // the record dori send slack shares (noteUneyed): whether a message was answered, and the watcher's own attempts
  readonly answered?: (channel: string, ts: string) => boolean;
  readonly note?: (fact: "answered" | "done", channel: string, ts: string, attempt: string) => void;
  // how long the eyes reaction may take before the message goes on without waiting for it
  readonly reactMs?: number;
};

// One event in, at most one inbox row out. The same message reaches the app twice when it mentions the bot in a channel
// (app_mention and message.channels) and again when Slack retries an envelope; it is taken in once.
export class SlackWatch {
  private readonly seen = new Set<string>();
  private readonly names = new Map<string, string | null>();
  private reactOff = false;
  constructor(
    private readonly o: SlackWatchOptions,
    private readonly self: Self,
    private readonly deps: WatchDeps,
  ) {}

  private async name(user: string): Promise<string | null> {
    if (this.names.has(user)) return this.names.get(user) ?? null;
    let name: string | null = null;
    try {
      const u = (await this.deps.call("users.info", { user }))["user"] as { name?: string; real_name?: string; profile?: { display_name?: string; real_name?: string } } | undefined;
      name = u?.profile?.display_name || u?.profile?.real_name || u?.real_name || u?.name || null;
    } catch {
      // users:read not granted or the user is gone: the row keeps the id, and the lookup is not repeated
    }
    this.names.set(user, name);
    return name;
  }

  // The eyes read receipt goes on from here, at once and before the lead is woken, not on the agent's next turn (as the
  // Discord listener does): dori-superagent issue #9 (https://github.com/sisyphuslabs/dori-superagent/issues/9, MIT).
  // An app without reactions:write says so once and is not asked again; a failure never holds the message back.
  private async react(channel: string, ts: string): Promise<void> {
    if (this.reactOff) return;
    const ms = this.deps.reactMs ?? 3000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // a stalled reactions.add must not hold this message's SLACK_MSG or the events queued behind it (review of #251)
      const call = this.deps.call("reactions.add", { channel, timestamp: ts, name: "eyes" });
      // eyes that land after the answer already cleared them (a slow reactions.add past the deadline) come off again
      // (the answer notes the message answered before it asks for the removal, so eyes landing after that removal always
      // find the note)
      call.then(() => (this.deps.answered?.(channel, ts) ? this.uneye(channel, ts, ms) : undefined), () => {}); // a late failure of reactions.add after the deadline has nobody to tell
      await Promise.race([call, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`slack reactions.add: no answer within ${ms / 1000}s`)), ms); })]);
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      if (why.endsWith(": already_reacted")) return;
      if (/: (?:missing_scope|not_allowed_token_type|no_permission)$/.test(why)) {
        this.reactOff = true;
        this.deps.log(`SLACK_REACT_SKIPPED ${why}: the app has no reactions:write, so messages arrive without eyes until it is added and the app reinstalled`);
        return;
      }
      this.deps.log(`SLACK_REACT_FAIL ${channel} ${ts} ${why}`);
    } finally {
      clearTimeout(timer);
    }
  }

  // One removal attempt of its own in the shared record, opened before the request and closed only on Slack's answer:
  // one that fails, stalls past ms or dies with this process stays open, so the next answer there asks again.
  private async uneye(channel: string, ts: string, ms: number): Promise<void> {
    const attempt = newAttempt();
    this.deps.note?.("answered", channel, ts, attempt);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const call = this.deps.call("reactions.remove", { channel, timestamp: ts, name: "eyes" });
      call.catch(() => {});
      await Promise.race([call, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`slack reactions.remove: no answer within ${ms / 1000}s`)), ms); })]);
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      if (!why.endsWith(": no_reaction")) {
        this.deps.log(`SLACK_UNEYE_FAIL ${channel} ${ts} ${why}`);
        return;
      }
    } finally {
      clearTimeout(timer);
    }
    this.deps.note?.("done", channel, ts, attempt);
  }

  async addressed(ev: SlackEvent): Promise<Addressed> {
    if (ev.channel_type === "im" || ev.channel?.startsWith("D")) return "dm";
    if (ev.type === "app_mention" || (ev.text ?? "").includes(`<@${this.self.userId}>`)) return "mention";
    if (ev.thread_ts && (await this.deps.threads()).some((t) => t.channel === ev.channel && t.rootTs === ev.thread_ts)) return "own-thread";
    // "옥돌아 들리면 대답해봐" in a channel, no @: only reaches the app when it reads the whole channel (channels:history)
    if (this.o.mention?.test(ev.text ?? "")) return "name";
    return null;
  }

  async handle(ev: SlackEvent): Promise<Record<string, unknown> | null> {
    if (ev.type !== "message" && ev.type !== "app_mention") return null;
    // upstream #308 (fixes #307): another agent's or bot's post is taken in like a person's; only this Dori's own
    // user and bot, edits, deletes and joins are not
    if (!ev.channel || !ev.ts || !ev.user || !fromOtherSlackIdentity(ev, { selfUserId: this.self.userId, ...(this.self.botId ? { selfBotId: this.self.botId } : {}) })) return null;
    const key = `${ev.channel}:${ev.ts}`;
    if (this.seen.has(key)) return null;
    this.seen.add(key);
    if (this.seen.size > SEEN_MAX) this.seen.delete(this.seen.values().next().value ?? "");
    const addressed = await this.addressed(ev);
    const files = (ev.files ?? []).map((f) => f.name ?? "file");
    const content = [ev.text ?? "", ...files.map((f) => `[file: ${f}]`)].filter(Boolean).join("\n");
    const author = await this.name(ev.user);
    // where a reply goes: the thread the message is in; a channel message starts a thread under itself; a plain DM is
    // answered in the DM itself
    const replyThread = ev.thread_ts ?? (addressed === "dm" ? null : ev.ts);
    const row = {
      ts: new Date(this.deps.now()).toISOString(),
      id: ev.ts,
      channel_id: ev.channel,
      thread_ts: ev.thread_ts ?? null,
      reply_thread: replyThread,
      scope: "slack",
      author_id: ev.user,
      author_name: author,
      author_kind: this.o.owner.includes(ev.user) ? "owner" : "member",
      addressed,
      mentions_self: addressed === "mention" || addressed === "name",
      content,
    };
    // the eyes go on before the row is written, so dori send slack, which reads the rows, never clears a message whose
    // eyes are still on their way (only a reactions.add past the deadline can, and that one is taken off again above)
    if (addressed) await this.react(ev.channel, ev.ts);
    this.deps.append(row);
    if (addressed) this.deps.log(`SLACK_MSG ${ev.channel} ${replyThread ?? "-"} ${addressed} ${author ?? ev.user}${row.author_kind === "owner" ? " (owner)" : ""}: ${content.slice(0, 160).replace(/\n/g, " ")}`);
    return row;
  }
}

export type Sock = { send: (data: string) => void; close: () => void; ping: () => void };
export type SocketDeps = {
  readonly open: (url: string, on: { message: (data: string) => void; close: () => void; pong: () => void }) => Sock;
  readonly connect: () => Promise<string>;
  readonly handle: (ev: SlackEvent) => Promise<unknown>;
  readonly log: (line: string) => void;
  readonly sleep: (ms: number) => Promise<void>;
  readonly pingMs: number;
  readonly refused?: ReturnType<typeof refusals>;
};

// Slack's answers that say the tokens or the app are no longer good: asking again every minute cannot change them.
const REFUSED = /^slack [\w.]+: (invalid_auth|not_authed|account_inactive|token_revoked|token_expired|not_allowed_token_type|missing_scope|no_permission|app_not_installed)$/;
const REFUSED_WAIT_MS = 5 * 60_000;
const REFUSED_WAIT_MAX_MS = 60 * 60_000;

// How long to wait after a refusal (5 min, doubled up to 1 h, so a repaired app comes back by itself), undefined for any
// other failure; tell runs once per run of refusals, with what happened and what to do. The line for each later try
// (stillRefused) is one the monitor filter does not take.
export const refusals = (tell: (note: string) => void) => {
  let n = 0;
  return {
    wait: (e: unknown): number | undefined => {
      const code = REFUSED.exec(e instanceof Error ? e.message : String(e))?.[1];
      if (!code) return undefined;
      if (n === 0) tell(`Slack refuses this watcher's tokens (${code}), so no Slack message arrives. Check the app in Slack; with new tokens (--set-tokens) restart the watcher. It also tries again by itself, in 5 minutes and then less often, at least once an hour.`);
      return Math.min(REFUSED_WAIT_MS * 2 ** n++, REFUSED_WAIT_MAX_MS);
    },
    over: (): void => {
      n = 0;
    },
  };
};

const stillRefused = (e: unknown, ms: number): string => `SLACK_STILL_REFUSED ${e instanceof Error ? e.message : String(e)}, next try in ${ms / 60_000} min`;

// Socket Mode until stopped: open a connection URL, ack every envelope at once, hand events_api payloads on, and on a
// disconnect message or a closed socket open a fresh URL (Slack refreshes connections every few hours). A connection
// that dies without a close (sleep, a dropped route) is found by a ping every pingMs: no frame and no pong since the
// last one closes it and opens a fresh URL. Failures to connect, and connections that end before Slack's hello, back off
// from 1 s to 60 s; refused tokens wait longer (refusals). Resolves only when
// stop.stopped is set (tests).
export const runSocket = async (deps: SocketDeps, stop: { stopped: boolean } = { stopped: false }): Promise<void> => {
  let ready = false;
  let wait = 1000;
  // one event at a time, in the order Slack sent them, so the inbox keeps that order
  let queue: Promise<unknown> = Promise.resolve();
  while (!stop.stopped) {
    let url: string;
    try {
      url = await deps.connect();
    } catch (e) {
      const refused = deps.refused?.wait(e);
      deps.log(refused === undefined ? `SLACK_CONNECT_FAIL ${e instanceof Error ? e.message : String(e)}, retry in ${wait / 1000}s` : stillRefused(e, refused));
      if (stop.stopped) return;
      await deps.sleep(refused ?? wait);
      wait = Math.min(wait * 2, 60_000);
      continue;
    }
    let hello = false;
    await new Promise<void>((done) => {
      let finished = false;
      let heard = true;
      let health: ReturnType<typeof setInterval> | undefined;
      const end = () => {
        if (finished) return;
        finished = true;
        clearInterval(health);
        done();
      };
      const sock = deps.open(url, {
        close: end,
        pong: () => {
          heard = true;
        },
        message: (data) => {
          heard = true;
          let env: { envelope_id?: string; type?: string; reason?: string; payload?: { event?: SlackEvent } };
          try {
            env = JSON.parse(data);
          } catch {
            deps.log("SLACK_PARSE_FAIL a frame that is not JSON");
            return;
          }
          if (env.envelope_id) sock.send(JSON.stringify({ envelope_id: env.envelope_id }));
          if (env.type === "hello") {
            wait = 1000;
            hello = true;
            deps.refused?.over();
            deps.log(ready ? "SLACK_WATCH_RECONNECTED" : "SLACK_WATCH_READY");
            ready = true;
          } else if (env.type === "disconnect") {
            deps.log(`SLACK_WATCH_REFRESH ${env.reason ?? "disconnect"}`);
            sock.close();
            end();
          } else if (env.type === "events_api" && env.payload?.event) {
            const ev = env.payload.event;
            queue = queue.then(() => deps.handle(ev)).catch((e: unknown) => deps.log(`SLACK_EVENT_FAIL ${e instanceof Error ? e.message : String(e)}`));
          }
        },
      });
      health = setInterval(() => {
        if (stop.stopped || !heard) {
          if (!stop.stopped) deps.log(`SLACK_WATCH_STALE no frame or pong for ${deps.pingMs / 1000}s, opening a new connection`);
          sock.close();
          end();
          return;
        }
        heard = false;
        try {
          sock.ping();
        } catch {
          // a socket that cannot even send a ping is dead: the next tick finds it silent and replaces it
        }
      }, deps.pingMs);
    });
    if (stop.stopped) return;
    if (hello) await deps.sleep(1000);
    else {
      deps.log(`SLACK_CONNECT_FAIL the connection ended before Slack's hello, retry in ${wait / 1000}s`);
      await deps.sleep(wait);
      wait = Math.min(wait * 2, 60_000);
    }
  }
};

const slackCall = (api: string, token: string) => async (method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> => {
  const res = await fetch(`${api}/${method}`, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json; charset=utf-8" }, body: JSON.stringify(params) });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok || body["ok"] !== true) throw new Error(`slack ${method}: ${String(body["error"] ?? res.status)}`);
  return body;
};

const readThreads = (file: string) => async (): Promise<readonly LedgerThread[]> => (existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as LedgerThread[]) : []);

export const startWatch = async (o: SlackWatchOptions, log: (line: string) => void, stop: { stopped: boolean } = { stopped: false }, pingMs = 30_000, reactMs = 3000, sleep: (ms: number) => Promise<void> = (ms) => Bun.sleep(ms)): Promise<void> => {
  let notices = 0;
  const refused = refusals((note) => {
    const ts = new Date().toISOString();
    log(`SLACK_REFUSED ${note}`);
    try {
      appendInboxRow(o.inbox, { ts, id: `slack-refused-${ts}-${++notices}`, kind: "slack-refused", content: note });
    } catch (e) {
      log(`SLACK_REFUSED_NOTICE_FAIL ${o.inbox} ${e instanceof Error ? e.message : String(e)}`); // the watcher goes on
    }
  });
  const bot = slackCall(o.api, o.botToken);
  // a network error or a Slack outage at start is waited out like a failed connect, never an exit the monitor misses
  let me: Record<string, unknown> | undefined;
  for (let wait = 1000; !me; wait = Math.min(wait * 2, 60_000)) {
    try {
      me = await bot("auth.test", {});
      refused.over(); // the bot token works; the app token is told on its own
    } catch (e) {
      const refusedMs = refused.wait(e);
      log(refusedMs === undefined ? `SLACK_AUTH_FAIL ${e instanceof Error ? e.message : String(e)}, retry in ${wait / 1000}s` : stillRefused(e, refusedMs));
      if (stop.stopped) return;
      await sleep(refusedMs ?? wait);
    }
  }
  const self = { userId: String(me["user_id"] ?? ""), botId: String(me["bot_id"] ?? "") };
  mkdirSync(dirname(o.inbox), { recursive: true, mode: 0o700 });
  const watch = new SlackWatch(o, self, { call: bot, threads: readThreads(o.threads), append: (row) => appendInboxRow(o.inbox, row), log, now: Date.now, reactMs, answered: (channel, ts) => readUneyed(o.uneyed).answered.has(`${channel}:${ts}`), note: (fact, channel, ts, attempt) => noteUneyed(o.uneyed, fact, `${channel}:${ts}`, attempt) });
  log(`SLACK_WATCH_START team ${String(me["team"] ?? "?")} bot ${String(me["user"] ?? self.userId)}`);
  await runSocket(
    {
      connect: async () => String((await slackCall(o.api, o.appToken)("apps.connections.open", {}))["url"]),
      open: (url, on) => {
        const ws = new WebSocket(url);
        ws.addEventListener("message", (e) => on.message(String(e.data)));
        ws.addEventListener("close", () => on.close());
        ws.addEventListener("error", () => on.close());
        ws.addEventListener("pong", () => on.pong());
        return { send: (d) => ws.send(d), close: () => ws.close(), ping: () => ws.ping() };
      },
      handle: (ev) => watch.handle(ev),
      log,
      sleep,
      pingMs,
      refused,
    },
    stop,
  );
};

// Replaces (or adds) the given KEY=VALUE lines in an env file and leaves it mode 0600; other lines stay as they were.
export const writeEnvValues = (path: string, values: Record<string, string>): void => {
  const lines = existsSync(path) ? readFileSync(path, "utf8").replace(/\n$/, "").split("\n") : [];
  const kept = lines.filter((l) => !Object.keys(values).some((k) => new RegExp(`^\\s*${k}=`).test(l)));
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${[...kept, ...Object.entries(values).map(([k, v]) => `${k}=${v}`)].join("\n")}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
};

const ask = async (prompt: string, hidden: boolean): Promise<string> => {
  process.stdout.write(prompt);
  const tty = hidden && process.stdin.isTTY;
  if (tty) Bun.spawnSync(["stty", "-echo"], { stdin: "inherit" });
  try {
    for await (const line of console) return line.trim();
    return "";
  } finally {
    if (tty) {
      Bun.spawnSync(["stty", "echo"], { stdin: "inherit" });
      process.stdout.write("\n");
    }
  }
};

// --set-tokens: the owner pastes the two tokens (hidden) and, optionally, his member id. Both tokens are checked against
// Slack before anything is written; nothing but the team and bot names is printed.
const setTokens = async (api: string): Promise<number> => {
  const botToken = await ask("Bot User OAuth Token (xoxb-...): ", true);
  const appToken = await ask("App-Level Token (xapp-...): ", true);
  const owner = await ask("Your Slack member ID (U..., Enter to skip): ", false);
  const why = missingTokens({ appToken, botToken });
  if (why) {
    console.log(`SLACK_TOKENS_REFUSED ${why}; nothing was written`);
    return 2;
  }
  if (owner && !/^[UW][A-Z0-9]+$/.test(owner)) {
    console.log("SLACK_TOKENS_REFUSED the member ID looks like U0123ABCD; nothing was written");
    return 2;
  }
  try {
    const me = await slackCall(api, botToken)("auth.test", {});
    await slackCall(api, appToken)("apps.connections.open", {});
    writeEnvValues(envFilePath(), { DORI_SLACK_TOKEN: botToken, DORI_SLACK_APP_TOKEN: appToken, ...(owner ? { DORI_SLACK_OWNER_ID: owner } : {}) });
    console.log(`SLACK_TOKENS_SET team ${String(me["team"] ?? "?")} bot ${String(me["user"] ?? "?")}${owner ? " owner set" : ""} -> ${envFilePath()} (0600)`);
    return 0;
  } catch (e) {
    console.log(`SLACK_TOKENS_REFUSED ${e instanceof Error ? e.message : String(e)}; nothing was written`);
    return 1;
  }
};

if (import.meta.main) {
  await resolveInstance(process.cwd());
  await loadEnvFile(envFilePath());
  const config = await loadConfig(configPath());
  const log = (line: string) => console.log(`${new Date().toISOString()} ${line}`);
  if (process.argv.includes("--set-tokens")) process.exit(await setTokens(slackWatchOptions(process.env, config.stateDir).api));
  let options = slackWatchOptions(process.env, config.stateDir);
  let why = missingTokens(options);
  if (why && !process.argv.includes("--wait")) {
    console.log(`SLACK_WATCH_OFF ${why}`);
    process.exit(0);
  }
  if (why) {
    const every = Number(process.env["DORI_SLACK_WAIT_MS"]) > 0 ? Number(process.env["DORI_SLACK_WAIT_MS"]) : 30_000;
    log(`SLACK_WATCH_WAIT ${why}; reading ${envFilePath()} every ${every / 1000}s`);
    while (why) {
      await Bun.sleep(every);
      const env = { ...process.env };
      await loadEnvFile(envFilePath(), env);
      options = slackWatchOptions(env, config.stateDir);
      why = missingTokens(options);
    }
  }
  await startWatch(options, log);
}
