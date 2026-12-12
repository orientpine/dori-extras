import { expect, test } from "bun:test";
import { join } from "node:path";
import { defaultDiscordWords } from "../src/config.ts";
import { inboxRows } from "../src/inbox-append.ts";
import { Discord } from "../src/messenger/discord.ts";
import { QuestionCards, QuestionStore } from "../src/messenger/discord-cards.ts";
import { cacheOpenDiscordLaneThreads } from "../src/messenger/discord-lane-threads.ts";
import { type DiscordMessage, DiscordListener } from "../src/messenger/discord-listener.ts";
import type { Http } from "../src/messenger/http.ts";
import { Registry } from "../src/registry.ts";
import { fakeClock, withState } from "./fakes.ts";

const GUILD = "10001";
const OWNER = "10002";
const CHANNEL = "10003";
const FOREIGN_PARENT = "10004";
const THREAD = "10005";
const ROLE = "10006";
const FORBIDDEN_THREAD = "10009";
const OPENED_AT = "2026-01-02T03:00:00.000Z";
const OPENED_SNOWFLAKE = "1456482130329600000";
const oldMessage = () => msg("1456482130329599999", { timestamp: "2026-01-02T02:59:59.999Z" });
const newMessage = () => msg("1456482130333794305", { timestamp: "2026-01-02T03:00:00.001Z" });
const msg = (id: string, patch: Partial<DiscordMessage> = {}): DiscordMessage =>
  ({ id, channel_id: THREAD, guild_id: GUILD, author: { id: OWNER }, content: "keep going", timestamp: "2026-01-02T03:00:00Z", ...patch });

const setup = (dir: string, threadGuild = GUILD, parent = FOREIGN_PARENT, archived = false) => {
  const registry = new Registry(dir);
  let time = 0;
  const now = () => time;
  const history: DiscordMessage[] = [];
  const afterValues: string[] = [];
  const http: Http = async ({ url, method }) => {
    const { pathname: path, searchParams } = new URL(url);
    const after = searchParams.get("after") ?? "0";
    if (path.endsWith(`/channels/${THREAD}/messages`)) afterValues.push(after);
    if (path.endsWith(`/channels/${FORBIDDEN_THREAD}/messages`)) return { status: 403, headers: {}, body: '{"code":50001}' };
    const data = path.endsWith(`/channels/${THREAD}/messages`) ? history.filter((m) => BigInt(m.id) > BigInt(after))
      : path.endsWith("/messages") ? []
      : path.endsWith("/users/@me/channels") ? { id: "10007" }
      : path.endsWith("/threads/active") ? { threads: parent === CHANNEL && !archived ? [{ id: THREAD, parent_id: CHANNEL }] : [] }
      : { parent_id: parent, guild_id: threadGuild };
    return { status: method === "PUT" ? 204 : 200, headers: {}, body: method === "PUT" ? "" : JSON.stringify(data) };
  };
  const dc = new Discord(http, fakeClock(0), "test");
  const words = { ...defaultDiscordWords, mentionRoleIds: [ROLE] };
  const cards = new QuestionCards(dc, new QuestionStore(dir), { channel: CHANNEL, owner: OWNER, words }, now);
  const inboxFile = join(dir, "discord", "inbox.jsonl");
  let receive: (raw: string) => void = () => { throw new Error("test gateway not started"); };
  const restart = () => new DiscordListener({
    dc, cards, token: "test", guild: GUILD, channel: CHANNEL, owner: OWNER, ownerWebhook: "10008",
    words, inboxFile, now, log: () => {}, fatal: () => {},
    open: () => ({ send: () => {}, close: () => {}, onMessage: (cb) => { receive = cb; }, onClose: () => {} }),
    timers: { setInterval: () => 0, clearInterval: () => {}, setTimeout: () => 0 },
    openLaneThreads: cacheOpenDiscordLaneThreads(registry, now, () => {}),
  });
  const openLane = (thread = `discord:${THREAD}`, key = "moved") =>
    registry.write({ key, title: "Moved lane", thread, status: "working", brief: "", done: "", openedAt: OPENED_AT });
  return {
    listener: restart(), restart, registry, history, openLane, afterValues,
    gatewayMessage: (d: DiscordMessage) => receive(JSON.stringify({ op: 0, t: "MESSAGE_CREATE", d })),
    advance: () => { time += 10_000; },
    rows: () => inboxRows(inboxFile, () => {}),
  };
};

test("owner messages in a foreign-parent thread count only while this Dori has an open lane there, unless mentioned", async () => {
  const state = withState();
  try {
    const { listener, registry, openLane, advance, rows } = setup(state.dir);
    await listener.onMessage(msg("101"));
    await openLane();
    advance();
    await listener.onMessage(msg("102"));
    await registry.patch("moved", { status: "closed" });
    advance();
    await listener.onMessage(msg("103"));
    await listener.onMessage(msg("104", { mention_roles: [ROLE] }));
    expect(rows()).toEqual([
      expect.objectContaining({ id: "102", channel_id: THREAD, scope: "thread" }),
      expect.objectContaining({ id: "104", channel_id: THREAD, scope: "mention" }),
    ]);
  } finally {
    state.done();
  }
});

test("a foreign open lane does not admit other users, bots, channel-only owner webhooks, or other guilds", async () => {
  const state = withState();
  try {
    const { listener, openLane, rows } = setup(state.dir);
    await openLane();
    await listener.onMessage(msg("101", { author: { id: "other" }, mention_roles: [ROLE] }));
    await listener.onMessage(msg("102", { author: { id: OWNER, bot: true } }));
    await listener.onMessage(msg("103", { author: { id: "hook-bot", bot: true }, webhook_id: "10008" }));
    await listener.onMessage(msg("104", { guild_id: "another-guild" }));
    expect(rows()).toEqual([]);
  } finally {
    state.done();
  }
});

test("legacy done and other messenger lanes do not grant foreign Discord thread scope", async () => {
  const state = withState();
  try {
    const { listener, registry, openLane, advance, rows } = setup(state.dir);
    await openLane(`telegram:${THREAD}`);
    await listener.onMessage(msg("101"));
    await openLane();
    const lane = await registry.read("moved");
    await Bun.write(registry.path("moved"), JSON.stringify({ ...lane, status: "done" }));
    advance();
    await listener.onMessage(msg("102"));
    expect(rows()).toEqual([]);
  } finally {
    state.done();
  }
});

test("Discord history backfills an open lane's foreign thread even when it is absent from active threads", async () => {
  const state = withState();
  try {
    const { listener, history, openLane, rows, afterValues } = setup(state.dir);
    await openLane();
    history.push(oldMessage(), newMessage());
    const added = await listener.backfill();
    expect(afterValues).toEqual([OPENED_SNOWFLAKE]);
    expect(added).toBe(1);
    expect(rows()).toEqual([expect.objectContaining({ id: newMessage().id, channel_id: THREAD, scope: "thread" })]);
  } finally {
    state.done();
  }
});

test("a pre-existing cursor cannot let backfill add owner messages older than the lane", async () => {
  const state = withState();
  try {
    const { history, openLane, rows, restart } = setup(state.dir);
    await openLane();
    await Bun.write(join(state.dir, "discord", "backfill.json"), JSON.stringify({ [THREAD]: "1" }));
    history.push(oldMessage(), newMessage());
    expect(await restart().backfill()).toBe(1);
    expect(rows()).toEqual([expect.objectContaining({ id: newMessage().id, scope: "thread" })]);
  } finally {
    state.done();
  }
});

test("a gateway replay cannot add a pre-lane message or add a seen message after restart", async () => {
  const state = withState();
  try {
    const { listener, restart, gatewayMessage, openLane, rows } = setup(state.dir);
    await openLane();
    listener.start();
    gatewayMessage(newMessage());
    await listener.settled();
    const restarted = restart();
    restarted.start();
    gatewayMessage(oldMessage());
    gatewayMessage(newMessage());
    await restarted.settled();
    expect(rows()).toEqual([expect.objectContaining({ id: newMessage().id, scope: "thread" })]);
  } finally {
    state.done();
  }
});

test.each([false, true])("an own-channel thread still backfills pre-lane messages (archived: %s)", async (archived) => {
  const state = withState();
  try {
    const { listener, history, openLane, rows, afterValues } = setup(state.dir, GUILD, CHANNEL, archived);
    await openLane();
    history.push(oldMessage());
    expect(await listener.backfill()).toBe(1);
    expect(afterValues).toEqual(["0"]);
    expect(rows()).toEqual([expect.objectContaining({ id: oldMessage().id, scope: "thread" })]);
  } finally {
    state.done();
  }
});

test("an inaccessible open lane thread does not break history backfill", async () => {
  const state = withState();
  try {
    const { listener, history, openLane, rows } = setup(state.dir);
    await openLane(`discord:${FORBIDDEN_THREAD}`, "inaccessible");
    await openLane();
    history.push(newMessage());
    expect(await listener.backfill()).toBe(1);
    expect(rows()).toEqual([expect.objectContaining({ id: newMessage().id, channel_id: THREAD, scope: "thread" })]);
  } finally {
    state.done();
  }
});

test("backfill does not admit history from a registered thread in another guild", async () => {
  const state = withState();
  try {
    const { listener, history, openLane, rows } = setup(state.dir, "another-guild");
    await openLane();
    history.push(newMessage());
    expect(await listener.backfill()).toBe(0);
    expect(rows()).toEqual([]);
  } finally {
    state.done();
  }
});
