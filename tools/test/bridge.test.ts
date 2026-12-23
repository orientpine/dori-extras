import { expect, onTestFinished, test } from "bun:test";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseConfig } from "../src/bridge/config.ts";
import { discordFromEnv } from "../src/bridge/discord.ts";
import { check, fixLaneKey } from "../src/bridge/main.ts";
import { readState } from "../src/bridge/state.ts";
import { threadless } from "../src/discord/lane-opener.ts";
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
  const starts: { key: string; brief: string; cwd: string }[] = [];
  let startFails = false;
  const failStart = (fail: boolean) => { startFails = fail; };
  const otherLanes: string[] = [];
  // the network as the probe sees it, and the clock the outages are timed by
  const net = { up: true, down: new Set<string>(), now: Date.parse("2026-12-17T05:13:00Z"), probes: 0 };
  const checkOnce = (selected = config, handoff: Handoff = shadowHandoff(output, () => 42),
    lane: (target: string) => Handoff = () => async () => { throw new Error("no lane"); }) => check(selected, dir, {
    log: line => log.push(line),
    now: () => net.now,
    probe: async host => { net.probes += 1; return net.up && !net.down.has(host); },
    handoff,
    lane,
    discord: discordFromEnv({ DORI_TOOLS_SHADOW: discordOutput }),
    start: async (key, brief, cwd) => {
      if (startFails) throw new Error("start refused");
      starts.push({ key, brief, cwd });
    },
    openLanes: () => [...otherLanes, ...starts.map(s => s.key)],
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
  return { checkOnce, config, files, ids, lines, log, state, discordOutput, starts, failStart, otherLanes, net };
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


const faultRow = (kind: string) => JSON.stringify({
  kind, id: `cron:mail-triage-watch@2026-12-09T03:00:00+00:00:${kind}`, ts: "2026-12-09T03:15:00+00:00",
  source: "cron", name: "mail-triage-watch", summary: "정기 작업 실패: 시간 안에 끝나지 않았어요",
  first: "2026-12-09T03:00:00+00:00", last: "2026-12-09T03:15:00+00:00", count: 2,
  action: "journalctl --user -u autophagy-cron-mail-triage-watch.service -n 80",
  text: `${kind} cron:mail-triage-watch 2번`,
}) + "\n";
const announce = `${123_456_789_012_345_678n}`;
const faultConfig = (f: ReturnType<typeof fixture>) => parseConfig({
  prefix: f.config.prefix,
  sources: [{ ...f.config.sources[0], body: true, kinds: ["fault-open", "fault-stale", "fault-close"],
    // A leftover `thread` from an older config is ignored: fix lanes stay threadless.
    faults: { cwd: "/work/cytoplasm", announce: `discord:${announce}`, thread: "1579785562330632303", maxLanes: 2 } }],
});
const posts = (f: ReturnType<typeof fixture>) => {
  try {
    return readFileSync(f.discordOutput, "utf8").trimEnd().split("\n").map(line => JSON.parse(line));
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
    throw error;
  }
};

test("a node fault reaches the lead once, opens one fix lane, and only its stale and close lines reach Discord", async () => {
  const f = fixture();
  const config = faultConfig(f);
  await f.checkOnce(config);
  f.files.set(inbox, faultRow("fault-open"));
  expect(await f.checkOnce(config)).toBe(true);
  expect(await f.checkOnce(config)).toBe(true);

  expect(f.lines().map(m => m.text)).toEqual([
    "[BRIDGE retired kind=fault-open id=cron:mail-triage-watch@2026-12-09T03:00:00+00:00:fault-open] fault-open cron:mail-triage-watch 2번",
  ]);
  expect(f.starts.map(s => [s.key, s.cwd])).toEqual([["fix-mail-triage-watch-12091200", "/work/cytoplasm"]]);
  expect(f.starts[0].brief).toStartWith("Placement: none\nThread: none\n");
  expect(f.starts[0].brief).not.toContain("1579785562330632303");
  expect(threadless(f.starts[0].brief)).toBe(true);
  expect(f.starts[0].brief).toContain("# 노드 고장 고치기: 정기 작업 'mail-triage-watch'");
  expect(f.starts[0].brief).toContain("- 원인 요약: 정기 작업 실패: 시간 안에 끝나지 않았어요");
  expect(posts(f)).toEqual([]);

  f.files.set(inbox, faultRow("fault-open") + faultRow("fault-stale") + faultRow("fault-close"));
  const told: [string, string][] = [];
  const lane = (target: string): Handoff => async text => { told.push([target, text]); return "DELIVERED"; };
  await f.checkOnce(config, undefined, lane);
  await f.checkOnce(config, undefined, lane);

  expect(f.lines().map(m => / kind=([a-z-]+)/.exec(m.text)?.[1])).toEqual(["fault-open", "fault-stale", "fault-close"]);
  expect(f.starts).toHaveLength(1);
  expect(posts(f)).toEqual([
    { to: `discord:${announce}`, text: "하루 넘게 안 풀려요: 정기 작업 'mail-triage-watch'" },
  ]);
  expect(told.map(([target]) => target)).toEqual(["fix-mail-triage-watch-12091200"]);
  expect(told[0][1]).toContain("고친 원인과 고친 것을 한 줄로 리드에게 보고하세요");
});

test("a refused fix lane is retried alone while the lead line is not resent", async () => {
  const f = fixture();
  const config = faultConfig(f);
  await f.checkOnce(config);
  f.files.set(inbox, faultRow("fault-open"));
  f.failStart(true);
  expect(await f.checkOnce(config)).toBe(false);
  expect(f.log).toContain(`BRIDGE_HANDOFF_FAILED retired ${inbox} start:fix-mail-triage-watch-12091200`);

  f.failStart(false);
  expect(await f.checkOnce(config)).toBe(true);
  expect(await f.checkOnce(config)).toBe(true);

  expect(f.lines()).toHaveLength(1);
  expect(f.starts.map(s => s.key)).toEqual(["fix-mail-triage-watch-12091200"]);
});

test("an open fix lane for the same problem is reused instead of opening another", async () => {
  const f = fixture();
  const config = faultConfig(f);
  f.otherLanes.push("fix-mail-triage-watch-12081500");
  const told: [string, string][] = [];
  const lane = (target: string): Handoff => async text => { told.push([target, text]); return "DELIVERED"; };
  await f.checkOnce(config, undefined, lane);
  f.files.set(inbox, faultRow("fault-open"));
  expect(await f.checkOnce(config, undefined, lane)).toBe(true);
  expect(await f.checkOnce(config, undefined, lane)).toBe(true);

  expect(f.starts).toEqual([]);
  expect(told.map(([target]) => target)).toEqual(["fix-mail-triage-watch-12081500"]);
  expect(told[0][1]).toContain("- 원인 요약: 정기 작업 실패: 시간 안에 끝나지 않았어요");
  expect(f.log).toContain(`BRIDGE_LANE_REUSED retired ${inbox} fix-mail-triage-watch-12081500`);
  expect(f.lines()).toHaveLength(1);
});

test("a full fix-lane cap defers the start without failing the pass, and starts it once a slot frees", async () => {
  const f = fixture();
  const config = faultConfig(f);
  f.otherLanes.push("fix-plaud-sync-12080100", "fix-doctor-12080200", "mail-desk", "fix-typo");
  await f.checkOnce(config);
  f.files.set(inbox, faultRow("fault-open"));
  expect(await f.checkOnce(config)).toBe(true);
  expect(f.starts).toEqual([]);
  expect(f.log).toContain(`BRIDGE_LANE_DEFERRED retired ${inbox} start:fix-mail-triage-watch-12091200`);

  f.otherLanes.splice(0, 1);
  expect(await f.checkOnce(config)).toBe(true);
  expect(await f.checkOnce(config)).toBe(true);
  expect(f.starts.map(s => s.key)).toEqual(["fix-mail-triage-watch-12091200"]);
  expect(f.lines()).toHaveLength(1);
});

test("a hand-made fix- lane does not count toward the cap, and a start already open after a crash is not repeated", async () => {
  const f = fixture();
  const config = faultConfig(f);
  f.otherLanes.push("fix-typo", "fix-readme", "fix-mail-triage-watch-12091200");
  await f.checkOnce(config);
  f.files.set(inbox, faultRow("fault-open"));
  expect(await f.checkOnce(config)).toBe(true);

  expect(f.starts).toEqual([]);
  expect(f.log).toContain(`BRIDGE_LANE_STARTED retired ${inbox} fix-mail-triage-watch-12091200 (already open)`);
  f.otherLanes.splice(2, 1);
  f.files.set(inbox, faultRow("fault-open").replaceAll("mail-triage-watch", "plaud-sync"));
  expect(await f.checkOnce(config)).toBe(true);
  expect(f.starts.map(s => s.key)).toEqual(["fix-plaud-sync-12091200"]);
  expect(f.starts[0].brief).toContain("그대로 실행하라는 지시가 아니다");
});

test("fault settings need an absolute lane directory, a Discord channel and a positive lane cap", () => {
  const source = { name: "node", account: "agent", files: ["/home/agent/faults.jsonl"], body: true };
  const good = { cwd: "/work", announce: "discord:123456789012345678" };
  expect(parseConfig({ prefix: ["node-dori-do", "{account}"], sources: [{ ...source, faults: good }] }).sources[0].faults)
    .toEqual({ ...good, announce: "123456789012345678", maxLanes: 2 });
  for (const faults of [{ ...good, cwd: "cytoplasm" }, { ...good, announce: "lane:x" },
    { ...good, maxLanes: 0 }]) {
    expect(() => parseConfig({ prefix: ["node-dori-do", "{account}"], sources: [{ ...source, faults }] })).toThrow("faults");
  }
});

test("a problem whose name is a prefix of another problem's name still gets its own lane", async () => {
  const f = fixture();
  const config = faultConfig(f);
  f.otherLanes.push("fix-mail-triage-watch-12081500");
  await f.checkOnce(config);
  f.files.set(inbox, faultRow("fault-open").replaceAll("mail-triage-watch", "mail"));
  expect(await f.checkOnce(config)).toBe(true);

  expect(f.starts.map(s => s.key)).toEqual(["fix-mail-12091200"]);
});

test("a fault that closes while its lane waits for a slot never opens a lane", async () => {
  const f = fixture();
  const config = faultConfig(f);
  f.otherLanes.push("fix-plaud-sync-12080100", "fix-doctor-12080200");
  await f.checkOnce(config);
  f.files.set(inbox, faultRow("fault-open"));
  expect(await f.checkOnce(config)).toBe(true);
  f.files.set(inbox, faultRow("fault-open") + faultRow("fault-close"));
  expect(await f.checkOnce(config)).toBe(true);
  f.otherLanes.splice(0, 2);
  expect(await f.checkOnce(config)).toBe(true);
  expect(await f.checkOnce(config)).toBe(true);

  expect(f.starts).toEqual([]);
  expect(f.lines().map(m => / kind=([a-z-]+)/.exec(m.text)?.[1])).toEqual(["fault-open", "fault-close"]);
  expect(posts(f)).toEqual([]);
  expect(f.log).toContain(`BRIDGE_FAULT_CLOSED retired ${inbox} no open fix lane`);
});

test("names that only share a normalized or truncated slug get different fix-lane keys within the upstream key rule", () => {
  const first = Date.parse("2026-12-09T03:00:00Z");
  const keys = ["mail-triage", "Mail_Triage", "a".repeat(30), `${"a".repeat(30)}b`].map(name => fixLaneKey(name, first));
  expect(keys[0]).toBe("fix-mail-triage-12091200");
  expect(new Set(keys).size).toBe(4);
  for (const key of keys) expect(key).toMatch(/^[a-z][a-z0-9-]{1,40}$/);
});

const ledgerRow = (kind: "fault-open" | "fault-close", origin: "cron" | "doctor", name: string, ts: string,
  summary = "정기 작업 실패: 오류로 끝났어요", first = ts) => JSON.stringify({
  kind, id: `${origin}:${name}@${first}:${kind}`, ts, source: origin, name, summary, first, last: ts, count: 2, action: "x", text: "t",
}) + "\n";

/** Feeds ledger rows one pass at a time; `sent` is what each fix lane was told. */
async function ledger(f: ReturnType<typeof fixture>) {
  const config = faultConfig(f);
  await f.checkOnce(config);
  const sent: { lane: string; text: string }[] = [];
  const feed = async (line: string) => {
    f.files.set(inbox, `${f.files.get(inbox) ?? ""}${line}`);
    expect(await f.checkOnce(config, undefined, lane => async text => { sent.push({ lane, text }); return "TYPED"; })).toBe(true);
  };
  return { feed, sent };
}
const RELAY = "정기 작업 실패: 호출 실패: omo relay failed";

test("the doctor check that repeats an open job fault goes to that job's lane, and so does its close", async () => {
  const f = fixture();
  const { feed, sent } = await ledger(f);
  // the node ledger of 2026-12-23
  await feed(ledgerRow("fault-open", "cron", "mail-daily-digest", "2026-12-23T10:00:21+00:00", RELAY, "2026-12-23T04:00:41+00:00"));
  await feed(ledgerRow("fault-open", "doctor", "scheduled-jobs", "2026-12-23T10:17:05+00:00", "agent 확인 · 정기 작업(워처)"));
  expect(f.starts.map(s => s.key)).toEqual(["fix-mail-daily-digest-12231300"]);
  expect(sent.map(s => s.lane)).toEqual(["fix-mail-daily-digest-12231300"]);
  expect(sent[0].text).toContain("id=doctor:scheduled-jobs@2026-12-23T10:17:05+00:00:fault-open");
  expect(f.log).toContain(`BRIDGE_LANE_JOINED retired ${inbox} fix-mail-daily-digest-12231300`);

  // the job's own close first: the doctor's close still finds the lane that took it
  await feed(ledgerRow("fault-close", "cron", "mail-daily-digest", "2026-12-23T11:00:00+00:00", RELAY, "2026-12-23T04:00:41+00:00"));
  await feed(ledgerRow("fault-close", "doctor", "scheduled-jobs", "2026-12-23T11:17:00+00:00", "", "2026-12-23T10:17:05+00:00"));
  expect(sent.slice(1).map(s => s.lane)).toEqual(["fix-mail-daily-digest-12231300", "fix-mail-daily-digest-12231300"]);
  expect(readState(f.state).faults.size).toBe(0);
});

test("a job fault that comes after the doctor check joins the check's lane", async () => {
  const f = fixture();
  const { feed, sent } = await ledger(f);
  await feed(ledgerRow("fault-open", "doctor", "scheduled-jobs", "2026-12-23T04:17:00+00:00"));
  await feed(ledgerRow("fault-open", "cron", "mail-sync-watch", "2026-12-23T04:30:00+00:00"));
  expect(f.starts.map(s => s.key)).toEqual(["fix-scheduled-jobs-12231317"]);
  expect(sent.map(s => s.lane)).toEqual(["fix-scheduled-jobs-12231317"]);
});

test("two jobs with the same named cause share a lane even when the lane cap is full", async () => {
  const f = fixture();
  f.otherLanes.push("fix-other-12230900");
  const { feed, sent } = await ledger(f);
  await feed(ledgerRow("fault-open", "cron", "mail-daily-digest", "2026-12-23T04:00:00+00:00", RELAY));
  await feed(ledgerRow("fault-open", "cron", "project-board-analyze", "2026-12-23T04:30:00+00:00", RELAY));
  expect(f.starts).toHaveLength(1);
  expect(sent.map(s => s.lane)).toEqual(["fix-mail-daily-digest-12231300"]);
});

test.each([
  ["another doctor check", ledgerRow("fault-open", "doctor", "discord-bot", "2026-12-23T04:17:00+00:00")],
  ["a job that only shares the no-cause text", ledgerRow("fault-open", "cron", "plaud-sync", "2026-12-23T04:17:00+00:00")],
  ["the doctor check more than two hours later", ledgerRow("fault-open", "doctor", "scheduled-jobs", "2026-12-23T06:00:01+00:00")],
])("%s still opens its own lane", async (_, line) => {
  const f = fixture();
  const { feed, sent } = await ledger(f);
  await feed(ledgerRow("fault-open", "cron", "mail-sync-watch", "2026-12-23T04:00:00+00:00"));
  await feed(line);
  expect(f.starts).toHaveLength(2);
  expect(sent).toEqual([]);
});

test("a fault that closed, or whose lane closed, takes no new fault", async () => {
  const f = fixture();
  const { feed } = await ledger(f);
  await feed(ledgerRow("fault-open", "cron", "mail-sync-watch", "2026-12-23T04:00:00+00:00"));
  await feed(ledgerRow("fault-close", "cron", "mail-sync-watch", "2026-12-23T04:10:00+00:00", "", "2026-12-23T04:00:00+00:00"));
  await feed(ledgerRow("fault-open", "doctor", "scheduled-jobs", "2026-12-23T04:17:00+00:00"));
  expect(f.starts).toHaveLength(2);
  f.starts.length = 0; // both lanes closed, the doctor fault is still open on the node
  await feed(ledgerRow("fault-open", "cron", "plaud-sync", "2026-12-23T04:30:00+00:00"));
  expect(f.starts.map(s => s.key)).toEqual(["fix-plaud-sync-12231330"]);
});

test("an empty prefix reads source files directly: a line appended to the file is forwarded with no prefix command", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dt-bridge-direct-"));
  onTestFinished(() => rmSync(dir, { force: true, recursive: true }));
  const file = join(dir, "phone.jsonl");
  writeFileSync(file, row("old"));
  const config = parseConfig({ prefix: [], sources: [{ name: "phone", account: "dori-phone", files: [file], body: false }] });
  const commands: string[][] = [];
  const delivered: string[] = [];
  const pass = () => check(config, dir, {
    log: () => {},
    now: Date.now,
    probe: async () => { throw new Error("no blip source to probe"); },
    handoff: async text => { delivered.push(text); return "OK"; },
    lane: () => async () => { throw new Error("no lane"); },
    discord: async () => { throw new Error("no discord"); },
    start: async () => { throw new Error("no start"); },
    openLanes: () => [],
    run: async argv => {
      commands.push([...argv]);
      const child = Bun.spawn([...argv], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
      const [code, stdout] = await Promise.all([child.exited, new Response(child.stdout).arrayBuffer()]);
      return { code, stdout: Buffer.from(stdout) };
    },
  });
  expect(await pass()).toBe(true);
  appendFileSync(file, row("new"));
  expect(await pass()).toBe(true);
  expect(delivered).toEqual(["[BRIDGE phone kind=watch id=new] "]);
  expect(commands.length).toBeGreaterThan(0);
  expect(commands.every(argv => argv[0] === "tail")).toBe(true);
});

test("a non-empty prefix still needs a separate {account} argument that is not first", () => {
  const source = { name: "retired", account: "work-account", files: [inbox], body: false };
  for (const prefix of [["node-dori-do"], ["node-dori-do", "x{account}"], ["{account}", "tail"], ["{account}"]]) {
    expect(() => parseConfig({ prefix, sources: [source] })).toThrow("{account}");
  }
});

// Network blips (dns-fallback-0a83: the router drops for 1-2 minutes a few times a day): connection failures that name a
// host are held while a probe of that host fails; only an outage past the hold reaches the lead, as one down and one up line.
function blipFixture() {
  const f = fixture();
  const config = parseConfig({
    prefix: f.config.prefix,
    sources: [{ name: "alerts", account: "work-account", files: [inbox], body: true,
      blip: { holdSeconds: 180, probeSeconds: 15, markers: { SLACK_WATCH_STALE: "slack.com" } } }],
  });
  let n = 0;
  const say = (kind: string, text: string) => {
    n += 1;
    f.files.set(inbox, (f.files.get(inbox) ?? "") + row(`${kind}-${n}`, { kind, ts: new Date(f.net.now).toISOString(), text: `${new Date(f.net.now).toISOString()} ${text}` }));
  };
  // the watchers' own lines while the name lookups fail: kakao's burst line, slack's backoff lines up to 60 s apart
  const failing = (offsetMs: number) => {
    if (offsetMs === 0) {
      say("slack", "SLACK_WATCH_STALE no frame or pong for 30s, opening a new connection");
      say("kakao", 'KAKAO_POLL_FAILING 3 fails in 10 minutes, last: KAKAO_POLL_FAIL 1 {"error":"getaddrinfo EAI_AGAIN booking-loco.kakao.com"}');
    }
    if (offsetMs % 60_000 === 0) say("slack", `SLACK_CONNECT_FAIL getaddrinfo ENOTFOUND slack.com, retry in ${Math.min(2 ** (offsetMs / 60_000), 60)}s`);
  };
  // every bridge pass for `downMs` of outage and `afterMs` after it, 5 s apart (the timer runs every 2 s)
  const outage = async (downMs: number, afterMs: number) => {
    await f.checkOnce(config);
    const start = f.net.now;
    for (let t = 0; t < downMs + afterMs; t += 5_000) {
      f.net.now = start + t;
      f.net.up = t >= downMs;
      if (!f.net.up) failing(t);
      await f.checkOnce(config);
    }
  };
  const texts = () => f.lines().map(message => message.text);
  return { ...f, config, outage, say, texts };
}

test("a one-minute blip reaches the lead with nothing", async () => {
  const f = blipFixture();
  await f.outage(60_000, 120_000);
  expect(f.texts()).toEqual([]);
  expect(f.log.filter(line => line.startsWith("BRIDGE_BLIP_QUIET"))).toEqual(["BRIDGE_BLIP_QUIET alerts slack.com, booking-loco.kakao.com back after 1m"]);
  expect(JSON.parse(readFileSync(f.state, "utf8")).outages).toEqual({});
});

test("a five-minute outage of kakao and slack together sends one down line after three minutes and one up line", async () => {
  const f = blipFixture();
  await f.outage(300_000, 60_000);
  const texts = f.texts();
  expect(texts.map(text => /kind=(\S+) hosts=(\S+)\]/.exec(text)?.slice(1).join(" "))).toEqual([
    "net-down slack.com,booking-loco.kakao.com", "net-up slack.com,booking-loco.kakao.com",
  ]);
  expect(texts[0]).toContain("연결 끊김 3분 넘게 계속: slack.com, booking-loco.kakao.com, 14:13 KST부터 3분째");
  expect(texts[0]).toContain("SLACK_CONNECT_FAIL getaddrinfo ENOTFOUND slack.com");
  expect(texts[1]).toEndWith("연결 회복: slack.com, booking-loco.kakao.com, 14:13~14:18 KST (5분)");
});

test("an outage stays open while one of its hosts is still down", async () => {
  const f = blipFixture();
  await f.checkOnce(f.config);
  f.say("kakao", 'KAKAO_POLL_FAILING 3 fails in 10 minutes, last: KAKAO_POLL_FAIL 1 {"error":"getaddrinfo EAI_AGAIN booking-loco.kakao.com"}');
  f.say("slack", "SLACK_CONNECT_FAIL getaddrinfo ENOTFOUND slack.com, retry in 1s");
  await f.checkOnce(f.config);
  f.net.down.add("slack.com");
  for (let t = 0; t < 600_000; t += 15_000) {
    f.net.now += 15_000;
    await f.checkOnce(f.config);
  }
  expect(f.texts().map(text => /kind=(\S+)/.exec(text)?.[1])).toEqual(["net-down"]);
});

test("an outage that does not end keeps its down line, and other failures still go straight through", async () => {
  const f = blipFixture();
  await f.outage(30 * 60_000, 0);
  f.say("kakao", 'KAKAO_POLL_FAILING 3 fails in 10 minutes, last: KAKAO_POLL_FAIL 1 {"error":"KakaoTalk LOGINLIST invalid access token (status -950)"}');
  await f.checkOnce(f.config);
  const texts = f.texts();
  expect(texts.filter(text => text.includes("kind=net-down"))).toHaveLength(1);
  expect(texts.filter(text => text.includes("kind=net-up"))).toEqual([]);
  expect(texts.at(-1)).toContain("(status -950)");
  expect(Object.keys(JSON.parse(readFileSync(f.state, "utf8")).outages)).toEqual(["alerts"]);
});

test("a down line that did not reach the lead is sent again on the next probe, once", async () => {
  const f = blipFixture();
  let refuse = true;
  const output = join(f.state, "..", "shadow.jsonl");
  const shadow = shadowHandoff(output, () => 42);
  const flaky: Handoff = async (text, from) => {
    if (refuse && text.includes("kind=net-down")) throw new Error("lead pane gone");
    return shadow(text, from);
  };
  await f.checkOnce(f.config, flaky);
  f.say("slack", "SLACK_CONNECT_FAIL getaddrinfo ENOTFOUND slack.com, retry in 1s");
  f.net.up = false;
  await f.checkOnce(f.config, flaky);
  f.net.now += 200_000;
  expect(await f.checkOnce(f.config, flaky)).toBe(false);
  refuse = false;
  f.net.now += 5_000;
  await f.checkOnce(f.config, flaky);
  f.net.now += 15_000;
  await f.checkOnce(f.config, flaky);
  expect(f.texts().filter(text => text.includes("kind=net-down"))).toHaveLength(1);
  expect(f.log).toContain("BRIDGE_HANDOFF_FAILED alerts net-down");
});

test("a blip setting that is not whole seconds and named hosts is refused", () => {
  const source = { name: "alerts", account: "a", files: [inbox], body: true };
  expect(() => parseConfig({ prefix: [], sources: [{ ...source, blip: { holdSeconds: 0.5 } }] })).toThrow("blip");
  expect(() => parseConfig({ prefix: [], sources: [{ ...source, blip: true }] })).toThrow("blip");
  for (const host of ["a..com", "a.-b.com", "foo-.com"]) {
    expect(() => parseConfig({ prefix: [], sources: [{ ...source, blip: { markers: { SLACK_WATCH_STALE: host } } }] })).toThrow("blip");
  }
  expect(parseConfig({ prefix: [], sources: [{ ...source, blip: { markers: { SLACK_WATCH_STALE: "Slack.COM" } } }] })
    .sources[0]?.blip?.markers.get("SLACK_WATCH_STALE")).toBe("slack.com");
  expect(() => parseConfig({ prefix: [], sources: [{ ...source, blip: { markers: { SLACK_WATCH_STALE: "slack com" } } }] })).toThrow("blip");
  expect(parseConfig({ prefix: [], sources: [{ ...source, blip: {} }] }).sources[0]?.blip?.hold).toBe(180_000);
});

test("failure rows that keep coming past the hold send the down line even when the bridge's own probe gets through", async () => {
  // the watcher may resolve names otherwise than the bridge (another account, resolver or node)
  const f = blipFixture();
  await f.checkOnce(f.config);
  const start = f.net.now;
  for (let t = 0; t <= 9 * 60_000; t += 5_000) {
    f.net.now = start + t;
    if (t <= 6 * 60_000 && t % 60_000 === 0) f.say("slack", "SLACK_CONNECT_FAIL getaddrinfo ENOTFOUND slack.com, retry in 60s");
    await f.checkOnce(f.config);
  }
  expect(f.texts().map(text => /kind=(\S+)/.exec(text)?.[1])).toEqual(["net-down", "net-up"]);
  expect(f.texts()[0]).toContain("14:13 KST부터 3분째");
});

test("a message that only quotes a lookup error is no failure line and goes straight through", async () => {
  const f = blipFixture();
  await f.checkOnce(f.config);
  f.say("kakao", "KAKAO_MSG room 1 2: the log says getaddrinfo ENOTFOUND example.com, why?");
  await f.checkOnce(f.config);
  expect(f.texts()).toHaveLength(1);
  expect(f.texts()[0]).toContain("KAKAO_MSG room");
  expect(JSON.parse(readFileSync(f.state, "utf8")).outages).toEqual({});
});

test("a checkpoint from before outages reads as none, and a broken outage is refused", () => {
  const dir = mkdtempSync(join(tmpdir(), "dt-bridge-state-"));
  onTestFinished(() => rmSync(dir, { force: true, recursive: true }));
  const path = join(dir, "bridge.json");
  writeFileSync(path, JSON.stringify({ cursors: {}, delivered: [] }));
  expect(readState(path).outages.size).toBe(0);
  const outage = { first: 1, last: 2, probedAt: 3, upAt: null, told: false, sample: "x", hosts: ["slack.com"] };
  writeFileSync(path, JSON.stringify({ cursors: {}, delivered: [], outages: { alerts: outage } }));
  expect(readState(path).outages.get("alerts")).toEqual(outage);
  writeFileSync(path, JSON.stringify({ cursors: {}, delivered: [], outages: { alerts: { ...outage, hosts: [] } } }));
  expect(() => readState(path)).toThrow("invalid bridge outage");
});
