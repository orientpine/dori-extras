import { expect, test } from "bun:test";
import { existsSync, mkdtempDisposableSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { shadowHandoff } from "../src/inbox/contract.ts";
import { backfill } from "../src/discord/history.ts";
import { DiscordIntake } from "../src/discord/message.ts";
import type { DiscordMessage, IntakeConfig } from "../src/discord/message.ts";
import { DiscordRest } from "../src/discord/rest.ts";
import { DiscordState } from "../src/discord/state.ts";

const owner = { id: "1" };
const bot = { id: "2", bot: true };
const openedAt = Date.UTC(2026, 0, 1);
const message = (id: string, extra: Partial<DiscordMessage> = {}): DiscordMessage => ({
  id, channel_id: "10", guild_id: "9", author: owner, content: "hello",
  timestamp: new Date(openedAt).toISOString(), ...extra,
});

function fixture(dir: string, options: Partial<IntakeConfig> & {
  shadow?: boolean; warn?: (event: string) => void; failHandoff?: (text: string) => boolean;
  history?: Record<string, unknown[]>;
} = {}) {
  const laneFile = join(dir, "lanes.json");
  writeFileSync(laneFile, JSON.stringify({ "12": openedAt, "11": openedAt + 1000 }));
  const config: IntakeConfig = {
    guild: "9", channel: "10", owner: owner.id, ownerWebhook: "3",
    downloads: true, autoUnEye: true, stateDir: dir, laneFile, ...options,
  };
  const shadow = options.shadow ?? true;
  const requests: { method: string; url: URL; auth: string | null }[] = [];
  const channels: Record<string, unknown> = {
    "11": { id: "11", type: 11, guild_id: "9", parent_id: "10" },
    "12": { id: "12", type: 12, guild_id: "9", parent_id: "14" },
    "13": { id: "13", type: 1 },
    "14": { id: "14", type: 0, guild_id: "9", parent_id: "10" },
    "15": { id: "15", type: 11, guild_id: "9", parent_id: "14" },
    "16": { id: "16", type: 11, guild_id: "9", parent_id: "14" },
    "17": { id: "17", type: 11, guild_id: "9", parent_id: "14" },
    "18": { id: "18", type: 11, guild_id: "9", parent_id: "14", owner_id: "6" },
    "60": { id: "60", type: 12, guild_id: "9", parent_id: "14" },
    "61": { id: "61", type: 12, guild_id: "9", parent_id: "14" },
    "62": { id: "62", type: 11, guild_id: "9", parent_id: "14" },
    "50": { id: "50", type: 0, guild_id: "8", name: "general" },
    "51": { id: "51", type: 0, guild_id: "7", name: "lab" },
    "52": { id: "52", type: 0, guild_id: "8", name: "random" },
    "53": { id: "53", type: 11, guild_id: "8", parent_id: "50" },
  };
  // Thread 15 was started from a card that bot 6 posted in channel 14; our bot posted inside thread 17;
  // bot 6 opened thread 18 without a starter; the bot may not read thread 60's starter, nor anything of thread 61.
  const starters: Record<string, string> = { "14/15": "6" };
  const history: Record<string, unknown[]> = { "15": [], "16": [{ author: { id: "4" } }], "17": [{ author: bot }], "60": [{ author: bot }], ...options.history };
  const forbidden = new Set(["14/60", "14/61", "61"]);
  const fake = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    requests.push({ method, url, auth: new Headers(init?.headers).get("Authorization") });
    if (method === "PUT" || method === "DELETE") return new Response(null, { status: 204 });
    if (url.hostname === "cdn.discordapp.com") return new Response("downloaded-bytes");
    if (url.pathname === "/api/v10/guilds/9/members/2") return Response.json({ roles: ["80"] });
    if (url.pathname === "/api/v10/guilds/8/members/2") return Response.json({ roles: ["88"] });
    if (url.pathname === "/api/v10/guilds/8") return Response.json({ id: "8", name: "Friends" });
    if (url.pathname === "/api/v10/guilds/7") return Response.json({ id: "7", name: "Lab" });
    if (url.pathname === "/api/v10/guilds/9/threads/active") return Response.json({ threads: [] });
    if (url.pathname === "/api/v10/users/@me") return Response.json({ id: bot.id });
    const id = url.pathname.match(/^\/api\/v10\/channels\/(\d+)$/)?.[1];
    if (id && channels[id]) return Response.json(channels[id]);
    const starter = url.pathname.match(/^\/api\/v10\/channels\/(\d+\/messages\/\d+)$/)?.[1]?.replace("/messages", "");
    if (starter && forbidden.has(starter)) return new Response(null, { status: 403 });
    if (starter) return starters[starter]
      ? Response.json({ id: starter.split("/")[1], author: { id: starters[starter] } }) : new Response(null, { status: 404 });
    const listed = url.pathname.match(/^\/api\/v10\/channels\/(\d+)\/messages$/)?.[1];
    if (listed && forbidden.has(listed)) return new Response(null, { status: 403 });
    if (listed === "62") return new Response(null, { status: 401 });
    if (listed && history[listed]) return Response.json(history[listed]);
    throw new Error(`Unexpected fake request ${method} ${url.pathname}`);
  };
  const output = join(dir, "output.jsonl");
  const shadowed = shadowHandoff(output, () => 42);
  const handoff: typeof shadowed = async (text, from) => {
    if (options.failHandoff?.(text)) throw new Error("fake handoff failure");
    return shadowed(text, from);
  };
  const rest = new DiscordRest({ token: "fake-only", shadow }, Object.assign(fake, { preconnect: fetch.preconnect }));
  const state = new DiscordState(dir, shadow);
  const warn = options.warn ?? (event => { throw new Error(event); });
  const intake = new DiscordIntake({ state, config, rest, handoff, warn });
  intake.ready(bot.id);
  return {
    intake, state, requests, config, rest, handoff, warn,
    texts: (): string[] => readFileSync(output, "utf8").trim().split("\n").map(line => JSON.parse(line).text),
  };
}

test.each([
  ["owner channel", message("20"), "[OWNER discord ch=10 msg=20] hello"],
  ["other user", message("20", { author: { id: "4" } }), undefined],
  ["bot claiming owner ID", message("20", { author: { id: owner.id, bot: true } }), undefined],
  ["own-channel thread, regardless of lane open time", message("20", { channel_id: "11" }), "[OWNER discord ch=10 thread=11 msg=20] hello"],
  ["REST DM", message("20", { channel_id: "13", guild_id: undefined }), "[OWNER discord ch=13 msg=20] hello"],
  ["reply calling the bot", message("20", { channel_id: "14", type: 19, referenced_message: { author: bot }, message_reference: { message_id: "19" } }), "[OWNER discord ch=14 msg=20 reply=19] hello"],
  ["ordinary channel with a parent, no mention", message("20", { channel_id: "14" }), "[OWNER discord ch=14 msg=20] hello"],
  ["registered owner webhook", message("20", { author: { id: "3", bot: true }, webhook_id: "3" }), "[OWNER discord ch=10 msg=20 via=owner-webhook] hello"],
  ["unregistered webhook", message("20", { webhook_id: "4" }), undefined],
  ["mention from another guild", message("20", { guild_id: "8", mentions: [bot] }), undefined],
] as const)("routes %s", async (name, input, expected) => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "dori-discord-"));
  const warnings: string[] = [];
  const f = fixture(dir.path, { warn: event => warnings.push(event) });
  using state = f.state;
  await f.intake.receive(message("19"), "rest");
  await f.intake.receive(input, "rest");
  expect(f.texts().slice(1)).toEqual(expected ? [expected] : []);
  expect(warnings).toEqual([]);
});

test("the owner's own posts anywhere in the owner guild reach the lead, whoever started the thread", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "dori-owner-anywhere-"));
  const warnings: string[] = [];
  const f = fixture(dir.path, { warn: event => warnings.push(event) });
  using state = f.state;
  // 2026-12-10 22:38 KST: the owner replied to their own post in a card thread outside the owner channel; the card's
  // bot was not a listed thread bot, nothing mentioned or replied to us, and the post never reached the lead.
  await f.intake.receive(message("20", {
    channel_id: "15", type: 19, referenced_message: { author: owner }, message_reference: { message_id: "19" },
  }), "gateway");
  await f.intake.receive(message("21", { channel_id: "16" }), "gateway");
  await f.intake.receive(message("22", { channel_id: "14" }), "gateway");
  await f.intake.receive(message("23", { channel_id: "61" }), "gateway");
  await f.intake.receive(message("24", { channel_id: "12", timestamp: new Date(openedAt - 1).toISOString() }), "gateway");
  await f.intake.receive(message("25", { channel_id: "15", author: { id: "4" } }), "gateway");
  await f.intake.receive(message("26", { guild_id: "8", channel_id: "53" }), "gateway");
  await f.intake.receive(message("27", { channel_id: "14", webhook_id: "5" }), "gateway");
  await f.intake.receive(message("28", { channel_id: "15", author: { id: owner.id, bot: true } }), "gateway");
  await f.intake.receive(message("29", { channel_id: "14" }), "gateway");
  expect(f.texts()).toEqual([
    "[OWNER discord ch=14 thread=15 msg=20 reply=19] hello",
    "[OWNER discord ch=14 thread=16 msg=21] hello",
    "[OWNER discord ch=14 msg=22] hello",
    "[OWNER discord ch=14 thread=61 msg=23] hello",
    "[OWNER discord ch=14 thread=12 msg=24] hello",
    "[OWNER discord ch=14 msg=29] hello",
  ]);
  expect(warnings).toEqual([]);
  // No thread history or starter lookups decide whether the owner is heard.
  expect(f.requests.some(req => req.url.pathname.includes("/messages") && req.method === "GET")).toBe(false);
  // A channel first heard from now is rescanned from that post, not from its whole history.
  const cursors = Object.fromEntries(f.state.channels().map(row => [row.channel, row.cursor]));
  // A later post keeps the first cursor; a lane thread keeps no cursor (its scan starts at the lane's opening).
  expect(cursors).toMatchObject({ "15": "19", "16": "20", "14": "21", "61": "22", "12": null });
});

test("a mention outside the owner channel stays a mention row when a replay starts without READY", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "dori-owner-anywhere-mention-"));
  const f = fixture(dir.path);
  using state = f.state;
  const replay = new DiscordIntake({ state: f.state, config: f.config, rest: f.rest, handoff: f.handoff, warn: f.warn });
  await replay.receive(message("20", { channel_id: "15", mentions: [bot] }), "rest");
  expect(f.texts().map(line => JSON.parse(line))).toMatchObject([
    { id: "20", scope: "mention", channel_id: "15", link: "https://discord.com/channels/9/15/20" },
  ]);
});

test("an owner post whose handoff failed in a newly heard channel is recovered by the scan, without older history", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "dori-owner-anywhere-retry-"));
  const warnings: string[] = [];
  let failing = true;
  const post = message("22", { channel_id: "14" });
  const f = fixture(dir.path, {
    warn: event => warnings.push(event), failHandoff: () => failing,
    history: { "10": [], "11": [], "12": [], "14": [post] },
  });
  using state = f.state;
  await expect(f.intake.receive(post, "gateway")).rejects.toThrow("fake handoff failure");
  expect(f.state.hasSeen("22")).toBe(false);
  failing = false;
  expect(await backfill({ config: f.config, rest: f.rest, state: f.state, intake: f.intake, warn: event => warnings.push(event) }))
    .toBe(true);
  expect(f.texts()).toEqual(["[OWNER discord ch=14 msg=22] hello"]);
  expect(f.requests.filter(req => req.url.pathname === "/api/v10/channels/14/messages").map(req => req.url.search))
    .toEqual(["?after=21&limit=100"]);
  expect(warnings).toEqual([]);
});

test("owner log gets one 0600 row per handed-off owner message, none for webhooks or other users", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "dori-owner-log-"));
  const ownerLog = join(dir.path, "owner.jsonl");
  writeFileSync(ownerLog, "", { mode: 0o644 });
  const f = fixture(dir.path, { ownerLog });
  using state = f.state;
  await f.intake.receive(message("20"), "rest");
  await f.intake.receive(message("21", { author: { id: "4" } }), "rest");
  await f.intake.receive(message("22", { author: { id: "3", bot: true }, webhook_id: "3" }), "rest");
  await f.intake.receive(message("23", { channel_id: "11", content: "in thread" }), "rest");
  await f.intake.receive(message("20"), "rest");
  expect(f.texts()).toHaveLength(3);
  expect(statSync(ownerLog).mode & 0o777).toBe(0o600);
  expect(readFileSync(ownerLog, "utf8").trim().split("\n").map(line => JSON.parse(line))).toEqual([
    { id: "20", ts: new Date(openedAt).toISOString(), channel_id: "10", author_id: owner.id, content: "hello" },
    { id: "23", ts: new Date(openedAt).toISOString(), channel_id: "11", author_id: owner.id, content: "in thread" },
  ]);
});

test("owner log records a voice note's transcript", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "dori-owner-log-"));
  const ownerLog = join(dir.path, "owner.jsonl");
  const f = fixture(dir.path, { ownerLog, transcribe: ["/bin/sh", "-c", "printf 'spoken words'"] });
  using state = f.state;
  await f.intake.receive(message("20", {
    content: "", flags: 1 << 13,
    attachments: [{ filename: "voice.ogg", url: "https://cdn.discordapp.com/attachments/10/99/v.ogg", content_type: "audio/ogg" }],
  }), "rest");
  expect(JSON.parse(readFileSync(ownerLog, "utf8")).content).toBe("spoken words");
});

test("a failed owner-log append warns with its code and still delivers and marks the message seen", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "dori-owner-log-"));
  const warnings: string[] = [];
  const f = fixture(dir.path, { ownerLog: join(dir.path, "missing", "owner.jsonl"), warn: event => warnings.push(event) });
  using state = f.state;
  await f.intake.receive(message("20"), "rest");
  expect(f.texts()).toEqual(["[OWNER discord ch=10 msg=20] hello"]);
  expect(f.state.hasSeen("20")).toBe(true);
  expect(warnings).toEqual(["owner log append failed for message 20 (ENOENT)"]);
});

test("pair peers and watch alerts reach the lead as fork rows, but not unlisted authors, non-alerts, or self", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "dori-scoped-"));
  const f = fixture(dir.path, {
    shadow: false, downloads: false,
    pairChannel: "40", pairBots: ["4", bot.id], watchChannels: ["41"], watchBots: ["5", bot.id],
  });
  using state = f.state;
  const attachment = { filename: "sample.png", url: "https://cdn.discordapp.com/attachments/40/20/sample.png" };
  const pair = message("20", {
    channel_id: "40", author: { id: "4", bot: true }, content: "ZzangDori: polish this",
    attachments: [attachment], message_reference: { message_id: "19" },
  });
  const watch = message("25", { channel_id: "41", author: { id: "5", bot: true }, content: "신규 실패: embedding" });
  for (const input of [
    pair,
    { ...pair, id: "21", content: "Thanks, got it", attachments: [], message_reference: undefined },
    { ...pair, id: "22", author: { id: "6", bot: true }, mentions: [bot] },
    { ...pair, id: "23", author: bot, message_reference: undefined },
    { ...pair, id: "24", guild_id: "8" },
    watch,
    { ...watch, id: "26", content: "신규 실패: 없음" },
    { ...watch, id: "27", author: { id: "6", bot: true } },
    { ...watch, id: "28", channel_id: "42" },
    { ...watch, id: "29", author: bot },
  ]) await f.intake.receive(input, "gateway");

  const rows = f.texts().map(line => JSON.parse(line));
  expect(rows.map(row => [row.id, row.scope])).toEqual([["20", "pair-bot"], ["21", "pair-bot"], ["25", "watch"]]);
  expect(rows[0]).toEqual({
    ts: pair.timestamp, id: "20", channel_id: "40", scope: "pair-bot", author_id: "4",
    content: pair.content, transcript: null, attachments: [{ ...attachment, content_type: null }], reply_to: "19",
  });
  expect(rows[1].content).toBe("Thanks, got it");
  expect(rows[2].link).toBe("https://discord.com/channels/9/41/25");
  expect(f.requests).toEqual([]);
});

test.each([
  [message("20", { channel_id: "14", mentions: [bot] }), "gateway"],
  [message("20", { channel_id: "15", mention_roles: ["80"] }), "rest"],
  [message("20", { channel_id: "15", mention_roles: ["81"] }), "gateway"],
] as const)("hands authenticated bot/member/configured role mentions over without losing the original channel", async (input, source) => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "dori-mention-"));
  const f = fixture(dir.path, { shadow: false, mentionRoleIds: ["81"] });
  using state = f.state;
  await f.intake.receive({ ...input, id: "19", author: { id: "4" } }, source);
  await f.intake.receive({ ...input, id: "21", author: { id: "5", bot: true } }, source);
  await f.intake.receive(input, source);
  expect(f.texts().map(line => JSON.parse(line))).toMatchObject([{
    id: "20", scope: "mention", channel_id: input.channel_id, author_id: owner.id,
    link: `https://discord.com/channels/9/${input.channel_id}/20`,
  }]);
  expect(f.requests.filter(req => req.method !== "GET").map(req => req.url.pathname)).toEqual([
    `/api/v10/channels/${input.channel_id}/messages/20/reactions/%F0%9F%91%80/@me`,
  ]);
  await f.intake.receive(message("22", {
    author: bot, content: `Answered https://discord.com/channels/9/${input.channel_id}/20`,
  }), "gateway");
  expect(f.requests.filter(req => req.method === "DELETE").map(req => req.url.pathname)).toEqual([
    `/api/v10/channels/${input.channel_id}/messages/20/reactions/%F0%9F%91%80/@me`,
  ]);
});

test("calls from another server reach the lead as guest-call rows; the owner guild still hears only the owner", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "dori-guest-"));
  const warnings: string[] = [];
  const f = fixture(dir.path, {
    shadow: false, callNames: ["짱돌"], guestGuilds: ["8", "7"], guestPerMinute: 4,
    warn: event => warnings.push(event), failHandoff: text => JSON.parse(text).id === "29",
  });
  using state = f.state;
  const guest = (id: string, extra: Partial<DiscordMessage> = {}) => message(id, {
    guild_id: "8", channel_id: "50", author: { id: "6", username: "friend", global_name: "Friend" }, ...extra,
  });
  for (const input of [
    guest("20", { mentions: [bot] }),
    guest("21", { mention_roles: ["88"], member: { nick: "Buddy" } }),
    guest("22", { content: "짱돌아 안녕" }),
    guest("23", { referenced_message: { author: bot }, message_reference: { message_id: "19" } }),
    guest("24"),
    guest("25", { author: { id: "7", bot: true }, mentions: [bot] }),
    guest("26", { webhook_id: "4", mentions: [bot] }),
    guest("27", { content: "내짱돌 어디 갔지" }),
    guest("28", { guild_id: "6", mentions: [bot] }),
    message("30", { channel_id: "14", author: { id: "6" }, mentions: [bot], content: "짱돌" }),
    guest("31", { mentions: [bot] }),
  ]) await f.intake.receive(input, "gateway");
  await f.intake.receive(guest("29", { guild_id: "7", channel_id: "51", mentions: [bot] }), "gateway");
  await f.intake.receive(guest("32", { guild_id: "7", channel_id: "51", mentions: [bot] }), "gateway");

  const rows = f.texts().map(line => JSON.parse(line));
  expect(rows.map(row => [row.id, row.scope, row.guild_id, row.author_name])).toEqual([
    ["20", "guest-call", "8", "Friend"], ["21", "guest-call", "8", "Buddy"], ["22", "guest-call", "8", "Friend"],
    ["23", "guest-call", "8", "Friend"], ["32", "guest-call", "7", "Friend"],
  ]);
  expect(rows[0]).toMatchObject({
    channel_id: "50", author_id: "6", content: "hello", guild_name: "Friends", channel_name: "general",
    link: "https://discord.com/channels/8/50/20",
  });
  expect(rows[4]).toMatchObject({ guild_name: "Lab", channel_name: "lab", link: "https://discord.com/channels/7/51/32" });
  expect(warnings).toEqual([
    "guest call limit (4/min) reached; message 31 in guild 8 not handed over",
    "guest call 29 in guild 7 could not be handed over and is not retried",
  ]);
  expect(f.requests.filter(req => req.method === "PUT").map(req => req.url.pathname.split("/")[6])).toEqual(["20", "21", "22", "23", "32"]);
});

test("simultaneous calls in different channels of one server share its limit", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "dori-guest-burst-"));
  const warnings: string[] = [];
  const f = fixture(dir.path, { shadow: false, guestGuilds: ["8"], guestPerMinute: 1, warn: event => warnings.push(event) });
  using state = f.state;
  const call = (id: string, channel_id: string) =>
    message(id, { guild_id: "8", channel_id, author: { id: "6" }, mentions: [bot] });
  await Promise.all([f.intake.receive(call("20", "50"), "gateway"), f.intake.receive(call("21", "52"), "gateway")]);
  expect(f.texts().map(line => JSON.parse(line).id)).toEqual(["20"]);
  expect(warnings).toEqual(["guest call limit (1/min) reached; message 21 in guild 8 not handed over"]);
});

test.each([
  ["no listed servers", { guestPerMinute: 5 }],
  ["a zero limit", { guestGuilds: ["8"], guestPerMinute: 0 }],
] as const)("other servers are ignored with %s", async (_name, options) => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "dori-guest-off-"));
  const f = fixture(dir.path, options);
  using state = f.state;
  await f.intake.receive(message("19"), "gateway");
  await f.intake.receive(message("20", { guild_id: "8", channel_id: "50", author: { id: "6" }, mentions: [bot] }), "gateway");
  expect(f.texts()).toEqual(["[OWNER discord ch=10 msg=19] hello"]);
});

test("a listed peer's reply clears only the uncalled owner pair message, including across restart", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "dori-pair-eyes-"));
  const options = { shadow: false, pairChannel: "40", pairBots: ["4"], callNames: ["ZzangDori"] };
  const peer = message("23", {
    channel_id: "40", author: { id: "4", bot: true }, message_reference: { message_id: "20" },
    content: "Answered both https://discord.com/channels/9/40/21",
  });
  {
    const f = fixture(dir.path, options);
    using state = f.state;
    await f.intake.receive(peer, "gateway");
  }
  const f = fixture(dir.path, options);
  using state = f.state;
  await f.intake.receive(message("20", { channel_id: "40" }), "gateway");
  await f.intake.receive(message("21", { channel_id: "40", content: "ZZANGDORI, take this" }), "gateway");
  await f.intake.receive(peer, "gateway");
  expect(f.texts().map(line => { const { id, called } = JSON.parse(line); return [id, called]; })).toEqual([
    ["23", undefined], ["20", false], ["21", true],
  ]);
  expect(f.requests.filter(req => req.method !== "GET").map(req => [req.method, req.url.pathname.split("/")[6]])).toEqual([
    ["PUT", "20"], ["DELETE", "20"], ["PUT", "21"],
  ]);
});

test("an unregistered owner-channel audio webhook is informational, not an owner spoof", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "dori-audio-hook-"));
  const f = fixture(dir.path, { downloads: false, ownerWebhook: undefined });
  using state = f.state;
  await f.intake.receive(message("20", { webhook_id: "4" }), "gateway");
  await f.intake.receive(message("21", {
    webhook_id: "4", author: { id: "5", bot: true },
    attachments: [{ filename: "voice.m4a", url: "https://cdn.discordapp.com/attachments/10/21/voice.m4a" }],
  }), "gateway");
  expect(f.texts().map(line => JSON.parse(line))).toMatchObject([{
    id: "21", scope: "channel", via: "unknown-webhook", webhook_id: "4", author_id: "5",
  }]);
});

test("seen IDs survive a closed and reopened state database", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "dori-discord-"));
  {
    const first = fixture(dir.path);
    using state = first.state;
    await first.intake.receive(message("20"), "rest");
  }
  const resumed = fixture(dir.path);
  using state = resumed.state;
  await resumed.intake.receive(message("20", { content: "duplicate" }), "gateway");
  await resumed.intake.receive(message("21"), "gateway");
  expect(resumed.texts()).toEqual(["[OWNER discord ch=10 msg=20] hello", "[OWNER discord ch=10 msg=21] hello"]);
});

test("shadow transport sees only GETs, never eyes", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "dori-discord-"));
  const f = fixture(dir.path);
  using state = f.state;
  await f.intake.receive(message("20", { channel_id: "11" }), "gateway");
  await f.intake.receive(message("21", { channel_id: "11", author: bot }), "gateway");
  expect(f.requests.map(req => req.method)).toEqual(["GET"]);
  expect(f.requests.some(req => req.url.pathname.includes("/reactions/"))).toBe(false);
});

test.each([
  [true, ["PUT", "DELETE"]],
  [false, ["PUT"]],
] as const)("honors live auto-uneye=%s after a local bot reply", async (autoUnEye, methods) => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "dori-discord-"));
  const f = fixture(dir.path, { shadow: false, autoUnEye });
  using state = f.state;
  await f.intake.receive(message("20"), "gateway");
  await f.intake.receive(message("21", { author: { id: "4", bot: true } }), "gateway");
  await f.intake.receive(message("22", { author: bot, channel_id: "14" }), "gateway");
  await f.intake.receive(message("23", { author: bot }), "gateway");
  expect(f.requests.map(req => req.method)).toEqual([...methods]);
  expect(f.requests.every(req => req.url.pathname.endsWith("/20/reactions/%F0%9F%91%80/@me"))).toBe(true);
  expect(f.texts()).toEqual(["[OWNER discord ch=10 msg=20] hello"]);
});

test.each([
  ["photo.png", 0, undefined, "hello"],
  ["voice.bin", 1 << 13, undefined, "transcript: downloaded-bytes"],
  ["recording.m4a", 0, "video/mp4", "transcript: downloaded-bytes"],
] as const)("downloads and lists %s, transcribing audio", async (filename, flags, content_type, text) => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "dori-discord-"));
  const f = fixture(dir.path, {
    transcribe: [process.execPath, "-e", 'console.log("transcript: " + await Bun.file(process.argv.at(-1)).text())'],
  });
  using state = f.state;
  await f.intake.receive(message("20", {
    flags, attachments: [{ filename, url: `https://cdn.discordapp.com/attachments/10/99/${filename}`, content_type }],
  }), "rest");
  const file = join(dir.path, "files", "20", `0-${filename}`);
  expect(readFileSync(file, "utf8")).toBe("downloaded-bytes");
  expect(f.texts()).toEqual([`[OWNER discord ch=10 msg=20${text === "hello" ? "" : " via=voice"}] ${text}\n(files: ${file})`]);
  expect(f.requests.map(req => [req.method, req.auth])).toEqual([["GET", null]]);
});

test("replay CLI requires shadow and writes the contract queue offline", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "dori-discord-"));
  const input = join(dir.path, "fixture.jsonl");
  const output = join(dir.path, "queue.jsonl");
  writeFileSync(input, JSON.stringify(message("20", {
    guild_id: undefined,
    attachments: [{ filename: "photo.png", url: "https://cdn.discordapp.com/attachments/10/99/photo.png" }],
  })) + "\n");
  const args = [process.execPath, "--no-env-file", "src/discord/main.ts", "replay", input];
  const env = {
    PATH: process.env.PATH, HOME: dir.path, DORI_DISCORD_GUILD: "9", DORI_DISCORD_CHANNEL: "10",
    DORI_DISCORD_OWNER: "1", DORI_TOOLS_STATE: dir.path,
  };
  const refused = Bun.spawn(args, { env, stderr: "pipe", stdin: "ignore" });
  expect(await new Response(refused.stderr).text()).toContain("replay requires DORI_TOOLS_SHADOW");
  expect(await refused.exited).toBe(1);
  const ownerLog = join(dir.path, "owner.jsonl");
  const result = Bun.spawn(args, { env: { ...env, DORI_TOOLS_SHADOW: output, DORI_TOOLS_OWNER_LOG: ownerLog }, stderr: "pipe", stdin: "ignore" });
  expect(await new Response(result.stderr).text()).toBe("");
  expect(await result.exited).toBe(0);
  expect(existsSync(ownerLog)).toBe(false);
  expect(JSON.parse(readFileSync(output, "utf8"))).toEqual({
    at: expect.any(Number), from: "discord", text: "[OWNER discord ch=10 msg=20] hello\n(files: undownloaded:photo.png)",
  });
});

test("replay CLI loads the existing peer/watch environment names and hands off fork rows", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "dori-replay-scope-"));
  const input = join(dir.path, "fixture.jsonl");
  const output = join(dir.path, "queue.jsonl");
  const fake = join(dir.path, "fake.ts");
  writeFileSync(fake, `
    globalThis.fetch = async (input, init) => {
      const { pathname } = new URL(String(input));
      if (init?.method !== "GET") throw new Error("write in shadow");
      if (pathname === "/api/v10/users/@me") return Response.json({ id: "2" });
      if (["/api/v10/channels/40", "/api/v10/channels/41"].includes(pathname))
        return Response.json({ id: pathname.split("/").at(-1), guild_id: "9", type: 0 });
      throw new Error("unexpected offline HTTP request");
    };
  `);
  writeFileSync(input, [
    message("20", { guild_id: undefined, channel_id: "40", author: { id: "7", bot: true }, content: "ZzangDori, polish" }),
    message("21", { guild_id: undefined, channel_id: "41", author: { id: "5", bot: true }, content: "FAIL" }),
    message("22", { guild_id: undefined, channel_id: "41", author: { id: "5", bot: true }, content: "반복 실패" }),
  ].map(row => JSON.stringify(row)).join("\n") + "\n");
  const run = Bun.spawn([process.execPath, "--no-env-file", "--preload", fake, "src/discord/main.ts", "replay", input], {
    env: {
      PATH: process.env.PATH, HOME: dir.path, DORI_DISCORD_TOKEN: "fake-only",
      DORI_DISCORD_GUILD: "9", DORI_DISCORD_CHANNEL: "10", DORI_DISCORD_OWNER: "1",
      DORI_DISCORD_PAIR_CHANNEL: "40", DORI_DISCORD_PAIR_BOT: "4,6 7",
      DORI_DISCORD_WATCH_CHANNELS: "41", DORI_DISCORD_WATCH_BOTS: "5", DORI_DISCORD_WATCH_MATCH: "^FAIL$",
      DORI_TOOLS_STATE: dir.path, DORI_TOOLS_SHADOW: output,
    },
    stderr: "pipe", stdin: "ignore",
  });
  expect(await new Response(run.stderr).text()).toBe("");
  expect(await run.exited).toBe(0);
  expect(readFileSync(output, "utf8").trim().split("\n").map(line => {
    const { from, text } = JSON.parse(line);
    const { id, scope } = JSON.parse(text);
    return [from, id, scope];
  })).toEqual([["discord", "20", "pair-bot"], ["discord", "21", "watch"]]);
});

test("a voice note that is not downloaded is still named", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "dori-discord-"));
  const f = fixture(dir.path, { downloads: false });
  using state = f.state;
  await f.intake.receive(message("20", {
    content: "", flags: 1 << 13,
    attachments: [{ filename: "voice message.ogg", url: "https://cdn.discordapp.com/attachments/10/99/v.ogg", content_type: "audio/ogg" }],
  }), "rest");
  expect(f.texts()).toEqual(["[OWNER discord ch=10 msg=20] \n(files: undownloaded:voice_message.ogg)"]);
  expect(f.requests).toEqual([]);
});
