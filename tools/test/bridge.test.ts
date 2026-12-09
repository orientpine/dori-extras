import { expect, onTestFinished, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseConfig } from "../src/bridge/config.ts";
import { discordFromEnv } from "../src/bridge/discord.ts";
import { check } from "../src/bridge/main.ts";
import { shadowHandoff } from "../src/inbox/contract.ts";
import type { Handoff, QueuedMessage } from "../src/inbox/contract.ts";

const inbox = "/retired/.dori/state/inbox with spaces.jsonl";
const reports = "/retired/.dori/state/reports.jsonl";
const row = (id: string, extra: Record<string, unknown> = {}) => JSON.stringify({ kind: "watch", id, ...extra }) + "\n";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "dt-bridge-"));
  onTestFinished(() => rmSync(dir, { force: true, recursive: true }));
  const config = parseConfig({
    prefix: ["node-dori-do", "{account}"],
    sources: [{ name: "retired", account: "work-account", files: [inbox, reports], body: false, kinds: ["watch", "alert-bridge"] }],
  });
  const files = new Map([[inbox, ""], [reports, ""]]);
  const output = join(dir, "shadow.jsonl");
  const discordOutput = join(dir, "discord.jsonl");
  const state = join(dir, "bridge.json");
  const log: string[] = [];
  const checkOnce = (selected = config, handoff: Handoff = shadowHandoff(output, () => 42),
    lane: (target: string) => Handoff = () => async () => { throw new Error("no lane"); }) => check(selected, dir, {
    log: line => log.push(line),
    handoff,
    lane,
    discord: discordFromEnv({ DORI_TOOLS_SHADOW: discordOutput }),
    run: async argv => {
      const [command, account, tail, flag, offset, separator, file, ...extra] = argv;
      if (command !== "node-dori-do" || account !== "work-account" || tail !== "tail" ||
          flag !== "-c" || !/^\+[1-9]\d*$/.test(offset) || separator !== "--" || extra.length) {
        throw new Error("invalid tail invocation");
      }
      const contents = files.get(file);
      return contents === undefined
        ? { code: 1, stdout: Buffer.from(row("failed-command-output")) }
        : { code: 0, stdout: Buffer.from(contents).subarray(Number(offset) - 1) };
    },
  });
  const lines = (): readonly QueuedMessage[] => {
    try {
      return readFileSync(output, "utf8").trimEnd().split("\n").map(line => JSON.parse(line));
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
      throw error;
    }
  };
  const ids = () => lines().map(message => / id=([^\]]+)/.exec(message.text)?.[1]);
  return { checkOnce, config, files, ids, lines, log, state, discordOutput };
}

test("a calendar override posts a KST reminder once per event, without a lead notification", async () => {
  const f = fixture();
  const destination = `discord:${123_456_789_012_345_678n}`;
  const config = parseConfig({
    prefix: f.config.prefix,
    sources: [{ ...f.config.sources[0], kinds: ["watch", "calendar-soon"], routes: {
      "calendar-soon": { to: destination, body: true, template: "calendar-soon" },
    } }],
  });
  await f.checkOnce(config);
  f.files.set(inbox, row("event-1", { kind: "calendar-soon", summary: "Fixture\nReminder", start_iso: "2026-12-09T16:07:00Z" }) +
    row("bad", { kind: "calendar-soon", summary: "Wrong", start_iso: "bad-time" }) + row("ordinary"));
  await f.checkOnce(config);
  f.files.set(reports, row("event-1", { kind: "calendar-soon", summary: "Duplicate", start_iso: "2026-12-09T16:08:00Z" }));
  await f.checkOnce(config);
  expect(readFileSync(f.discordOutput, "utf8").trimEnd().split("\n").map(line => JSON.parse(line))).toEqual([
    { to: destination, text: "곧 시작: Fixture Reminder 01:07" },
  ]);
  expect(f.ids()).toEqual(["ordinary"]);
});

test("an unavailable desk retries only its metadata, while reminders and default lead alerts progress", async () => {
  const f = fixture();
  const destination = `discord:${123_456_789_012_345_678n}`;
  const config = parseConfig({
    prefix: f.config.prefix,
    sources: [{ ...f.config.sources[0], kinds: undefined, body: true, routes: {
      "calendar-soon": { to: destination, body: true, template: "calendar-soon" },
      mail: { to: "lane:mail-desk" }, plaud: { to: "lane:mail-desk" }, recall: { to: "lane:mail-desk" },
    } }],
  });
  await f.checkOnce(config);
  f.files.set(inbox, row("same-id", { kind: "mail", source: "gmail", content: "private mail" }) +
    row("event", { kind: "calendar-soon", summary: "Fixture", start_iso: "2026-12-09T00:07:00Z" }) +
    row("same-id", { kind: "plaud", title: "private recording" }) +
    JSON.stringify({ kind: "recall", channel_id: "channel", reply_to_id: "reply", text: "private recall" }) + "\n" +
    row("default"));
  expect(await f.checkOnce(config)).toBe(false);
  expect(f.ids()).toEqual(["default"]);
  expect(readFileSync(f.discordOutput, "utf8").trimEnd().split("\n")).toHaveLength(1);
  const delivered: string[] = [];
  const desk = (target: string): Handoff => async text => {
    delivered.push(`${target}: ${text}`);
    return "QUEUED";
  };
  expect(await f.checkOnce(config, undefined, desk)).toBe(true);
  expect(await f.checkOnce(config, undefined, desk)).toBe(true);
  expect(delivered).toEqual([
    "mail-desk: [BRIDGE retired kind=mail id=same-id] mailbox=gmail",
    "mail-desk: [BRIDGE retired kind=plaud id=same-id]",
    "mail-desk: [BRIDGE retired kind=recall id=channel/reply]",
  ]);
  expect(f.ids()).toEqual(["default"]);
  expect(readFileSync(f.discordOutput, "utf8").trimEnd().split("\n")).toHaveLength(1);
});

test("first-run seeding never replays complete or partially written history", async () => {
  const f = fixture();
  const history = row("history", { text: "이전 기록" });
  const partial = row("partial", { text: "older" });
  f.files.set(inbox, history + partial.slice(0, -5));

  expect(await f.checkOnce()).toBe(true);
  expect(f.ids()).toEqual([]);
  expect(f.log).toContain(`BRIDGE_SEEDED retired ${inbox}`);
  expect(statSync(f.state).mode & 0o777).toBe(0o600);

  f.files.set(inbox, history + partial + row("fresh"));
  await f.checkOnce();
  expect(f.ids()).toEqual(["fresh"]);
});

test("body:false forwards only routing metadata and filters unwanted kinds and bridge rows", async () => {
  const f = fixture();
  await f.checkOnce();
  f.files.set(inbox, row("metadata", { text: "private text", content: "private content", title: "private title" }) +
    row("filtered", { kind: "other" }) + row("loop", { kind: "alert-bridge" }));

  await f.checkOnce();

  expect(f.lines()).toEqual([{ at: 42, from: "bridge:retired", text: "[BRIDGE retired kind=watch id=metadata] " }]);
});

test("body:true waits for complete UTF-8 rows and caps content at 500 characters", async () => {
  const f = fixture();
  const config = { ...f.config, sources: f.config.sources.map(source => ({ ...source, body: true })) };
  await f.checkOnce(config);
  const line = row("long", { content: "🙂".repeat(501) });
  f.files.set(inbox, line.slice(0, -1));
  await f.checkOnce(config);
  expect(f.lines()).toEqual([]);

  f.files.set(inbox, line + row("next", { text: "안녕\n다시" }));
  await f.checkOnce(config);
  await f.checkOnce(config);

  expect(f.lines().map(message => message.text)).toEqual([
    `[BRIDGE retired kind=watch id=long] ${"🙂".repeat(500)}`,
    "[BRIDGE retired kind=watch id=next] 안녕 다시",
  ]);
});

test("restart dedupes source refs across files and rescans a same-size replacement", async () => {
  const f = fixture();
  await f.checkOnce();
  const first = row("first", { text: "한글" });
  const stale = row("stale");
  f.files.set(inbox, first + stale);
  await f.checkOnce();

  f.files.set(inbox, first + row("fresh"));
  f.files.set(reports, JSON.stringify({ kind: "watch", ref: "first" }) + "\n" +
    JSON.stringify({ kind: "watch", key: "lane", at: "2026-12-09T00:00:00Z" }) + "\n");
  await f.checkOnce();
  await f.checkOnce();

  expect(f.ids()).toEqual(["first", "stale", "fresh", "lane@2026-12-09T00:00:00.000Z:watch"]);
});

test("a failed read keeps the cursor and a later truncation to empty still admits new rows", async () => {
  const f = fixture();
  await f.checkOnce();
  const first = row("before", { text: "long".repeat(100) });
  f.files.set(inbox, first);
  await f.checkOnce();
  const checkpoint = readFileSync(f.state, "utf8");

  f.files.delete(inbox);
  expect(await f.checkOnce()).toBe(false);
  expect(readFileSync(f.state, "utf8")).toBe(checkpoint);
  f.files.set(inbox, first + row("after"));
  await f.checkOnce();
  f.files.set(inbox, "");
  await f.checkOnce();
  f.files.set(inbox, row("after-truncate"));
  await f.checkOnce();

  expect(f.ids()).toEqual(["before", "after", "after-truncate"]);
});

test("a failed handoff retries that row without resending earlier successful rows", async () => {
  const f = fixture();
  await f.checkOnce();
  f.files.set(inbox, row("held") + row("retry"));
  const held: string[] = [];

  expect(await f.checkOnce(f.config, async text => {
    if (text.includes("id=retry")) throw new Error("unavailable");
    held.push(text);
    return "HELD";
  })).toBe(false);
  await f.checkOnce();

  expect(held).toEqual(["[BRIDGE retired kind=watch id=held] "]);
  expect(f.ids()).toEqual(["retry"]);
});
