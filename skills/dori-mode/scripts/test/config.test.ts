import { afterEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { ConfigError, defaultConfig, fill, loadConfig, loadEnvFile } from "../src/config.ts";
import { configKeys, knownConfigKeys } from "../src/config-keys.ts";
import { withState } from "./fakes.ts";

const state = withState();
afterEach(() => {
  delete process.env["DORI_STATE_DIR"];
});

test("all retired rollover keys warn once while legacy frozen close and inbox settings still load", async () => {
  const fixture = withState();
  try {
    const file = join(fixture.dir, "config.json");
    const keys = ["prompt", "title", "model", "services", "timers", "verifyMin", "cwd", "watchers", "readyMin", "laneContextPct", "laneCompactions", "laneAgeH", "laneAfterCompactK", "leadContextPct", "leadCompactions", "leadAgeH", "leadAfterCompactK", "autoRolloverLanes", "autoRolloverLead", "autoRetryMin", "autoWaitMin", "trainingTags", "trainingWatch", "supplementRounds", "proposalText", "statsPeers"];
    writeFileSync(file, JSON.stringify({ handover: { ...Object.fromEntries(keys.map((key) => [key, true])), frozenCloseH: 12, inbox: "~/notices.jsonl" }, discord: { leadCompactionStuckText: "obsolete" } }));
    const warnings: string[] = [];
    const config = await loadConfig(file, "/home/ana", (line) => warnings.push(line));
    expect(config.handover).toEqual({ frozenCloseH: 12, inbox: "/home/ana/notices.jsonl" });
    expect(warnings.map((line) => line.split(" ")[1])).toEqual([...keys.map((key) => `handover.${key}`), "discord.leadCompactionStuckText"]);
    expect(warnings.every((line) => line.startsWith("CONFIG_OLD_KEY "))).toBe(true);
  } finally {
    fixture.done();
  }
});

test("the retired compactionTrial object is dropped with one CONFIG_OLD_KEY warning", async () => {
  const fixture = withState();
  try {
    const file = join(fixture.dir, "config.json");
    writeFileSync(file, JSON.stringify({ compactionTrial: { from: "", until: "", atK: 300, exclude: "[", allLanes: true } }));
    const warnings: string[] = [];
    const config = await loadConfig(file, "/home/ana", (line) => warnings.push(line));
    expect(config).not.toHaveProperty("compactionTrial");
    expect(warnings).toEqual([`CONFIG_OLD_KEY compactionTrial is no longer read: the early-compaction trial and automatic early compaction were removed (owner Q743); remove it from the config (${file})`]);
  } finally {
    fixture.done();
  }
});

test("the shipped example config loads, with ~ paths expanded and unset fields defaulted", async () => {
  const c = await loadConfig(join(import.meta.dir, "../../references/config.example.json"), "/home/ana");
  expect(c.stateDir).toBe("/home/ana/.dori/state");
  expect(c.defaultCwd).toBe("/home/ana/code/my-project");
  expect(c.closeAfterMin).toBe(5);
  expect(c.guard.diskFreeMinGb).toBe(50);
});

test("startupWaitSeconds is a nonnegative number of seconds; anything else falls back to 180", async () => {
  const path = join(state.dir, "startup-wait.json");
  writeFileSync(path, JSON.stringify({ startupWaitSeconds: 300 }));
  expect((await loadConfig(path, "/home/ana")).startupWaitSeconds).toBe(300);
  for (const value of [null, "300", -1, {}, [300]]) {
    writeFileSync(path, JSON.stringify({ startupWaitSeconds: value }));
    expect((await loadConfig(path, "/home/ana")).startupWaitSeconds).toBe(180);
  }
});

test("a missing config file falls back to defaults and DORI_STATE_DIR wins over the file", async () => {
  process.env["DORI_STATE_DIR"] = state.dir;
  const c = await loadConfig("/nonexistent/config.json", "/home/ana");
  expect(c.stateDir).toBe(state.dir);
  expect(c.agentCommand).toEqual(["omo", "{prompt}"]);
  expect(c.defaultModel).toBeUndefined();
});

test("the discord-aoe setup's config loads as the aoe backend with built-in thread hooks, and unset Discord words keep their defaults", async () => {
  const c = await loadConfig(join(import.meta.dir, "../../setups/discord-aoe/config.json"), "/home/ana");
  expect(c.backend).toBe("aoe");
  expect(c.hooks.threadDone).toEqual(["dori", "thread", "done", "{thread}", "{text}"]);
  expect(c.discord.done).toBe("done");
  expect(c.discord.timeZone).toBe("UTC");
  expect(c.discord.statusStyle).toBe("emoji");
  expect((await loadConfig("/nonexistent/config.json", "/home/ana")).discord.statusStyle).toBe("words");
});

test("the env file fills its values, skips comments and strips quotes; an inherited instance value never wins over it (#201 review 7)", async () => {
  const file = join(state.dir, "dori.env");
  writeFileSync(file, "# Discord\nDORI_DISCORD_OWNER=111\nDORI_DISCORD_CHANNEL='222'\nexport_me=x\nDORI_DISCORD_TOKEN=from-file\n");
  const env: Record<string, string | undefined> = { DORI_DISCORD_OWNER: "from-env" };
  await loadEnvFile(file, env);
  expect(env).toEqual({ DORI_DISCORD_OWNER: "111", DORI_DISCORD_CHANNEL: "222", DORI_DISCORD_TOKEN: "from-file" });
  await loadEnvFile(join(state.dir, "missing.env"), env);
});

test("an env file with Windows CRLF line ends fills its values like an LF one", async () => {
  const file = join(state.dir, "crlf.env");
  writeFileSync(file, "# Discord\r\nDORI_DISCORD_TOKEN=from-file\r\nDORI_DISCORD_CHANNEL='222'\r\n");
  const env: Record<string, string | undefined> = {};
  await loadEnvFile(file, env);
  expect(env).toEqual({ DORI_DISCORD_TOKEN: "from-file", DORI_DISCORD_CHANNEL: "222" });
});

test("a stateGit.everyMin that is not a number of minutes, or is under 1 ms, is refused instead of committing back to back", async () => {
  const path = join(state.dir, "every.json");
  for (const everyMin of ["5m", -1, 1e-9, null]) {
    writeFileSync(path, JSON.stringify({ stateGit: { everyMin } }));
    await expect(loadConfig(path, "/home/ana")).rejects.toThrow("stateGit.everyMin must be a number of minutes: 0 turns it off, or 1 ms (0.0000167) or more");
  }
  for (const everyMin of [0, 10, 0.5]) {
    writeFileSync(path, JSON.stringify({ stateGit: { everyMin } }));
    expect((await loadConfig(path, "/home/ana")).stateGit.everyMin).toBe(everyMin);
  }
});

test("launchEnv defaults to none, loads a name with an empty value, and a value that is not a string is refused", async () => {
  const path = join(state.dir, "env.json");
  expect((await loadConfig(join(state.dir, "missing.json"), "/home/ana")).launchEnv).toEqual({});
  writeFileSync(path, JSON.stringify({ launchEnv: { CUDA_VISIBLE_DEVICES: "" } }));
  expect((await loadConfig(path, "/home/ana")).launchEnv).toEqual({ CUDA_VISIBLE_DEVICES: "" });
  writeFileSync(path, JSON.stringify({ launchEnv: { CUDA_VISIBLE_DEVICES: 0 } }));
  await expect(loadConfig(path, "/home/ana")).rejects.toThrow("launchEnv must map variable names to strings");
  writeFileSync(path, JSON.stringify({ launchEnv: ["CUDA_VISIBLE_DEVICES="] }));
  await expect(loadConfig(path, "/home/ana")).rejects.toThrow(ConfigError);
});

test("hook templates fill each argument separately, so text with spaces or quotes stays one argument", () => {
  const argv = fill(["notify", "--thread", "{thread}", "--text", "{text}"], { thread: "chat:1/2", text: `it's "done"; rm -rf /` });
  expect(argv).toEqual(["notify", "--thread", "chat:1/2", "--text", `it's "done"; rm -rf /`]);
});

test("documents every configuration field when defaultConfig defines it", async () => {
  // Given
  const defaults = defaultConfig();
  const text = await Bun.file(join(import.meta.dir, "../../references/scripts.md")).text();
  const documented = new Set([...text.matchAll(/`([a-zA-Z][\w.]*)`/g)].map((match) => match[1]));
  const required = [
    ...Object.keys(defaults),
    ...configKeys({ scorecard: defaults.scorecard, update: defaults.update, reviewers: defaults.reviewers, explore: defaults.explore, handover: defaults.handover }),
  ];
  // When
  const missing = required.filter((key) => !documented.has(key));
  // Then
  expect(missing).toEqual([]);
});

test("every key the config loader knows is documented, and every DORI_ variable the code reads is in dori.env.example or the settings section", async () => {
  // Given
  const root = join(import.meta.dir, "../..");
  const scripts = await Bun.file(join(root, "references/scripts.md")).text();
  const documented = new Set([...scripts.matchAll(/`([a-zA-Z][\w.]*)`/g)].map((match) => match[1]));
  const example = await Bun.file(join(root, "setups/discord-aoe/dori.env.example")).text();
  const readme = await Bun.file(join(root, "setups/discord-aoe/README.md")).text();
  const settings = readme.slice(readme.indexOf("## Settings per Dori"), readme.indexOf("## Optional local helpers"));
  const sources = ["scripts/src/**/*.ts", "setups/**/*.{ts,sh,service}"].flatMap((pattern) => [...new Bun.Glob(pattern).scanSync(root)]);
  const read = new Set<string>();
  for (const file of sources) for (const m of (await Bun.file(join(root, file)).text()).matchAll(/\bDORI_[A-Z0-9_]*[A-Z0-9]\b/g)) read.add(m[0]);
  // log-line tags, not variables
  for (const tag of ["DORI_SHELL_CHECK_PASS", "DORI_SCRATCH_LEFT", ...["OK", "USAGE", "NOT_INSTALLED", "HALTED", "TIMEOUT", "ERROR", "EMPTY", "QUOTA", "PRIVATE", "CONTEXT", "RECORD_FAILED", "SKIP", "IMAGE", "NO_ALPHA"].map((t) => `DORI_AGY_${t}`)]) read.delete(tag);
  // When
  // instances is [] by default, so its entry fields come from a sample; the discord words are documented by their bare names in the discord row
  const keys = [...knownConfigKeys(), ...configKeys({ instances: [{ config: "", envFile: "" }] })];
  const discordRow = scripts.split("\n").find((line) => line.startsWith("| `discord` |")) ?? "";
  const discordWords = new Set([...discordRow.matchAll(/`([a-zA-Z]\w*)`/g)].map((match) => `discord.${match[1]}`));
  const keysMissing = keys.filter((key) => !documented.has(key) && !discordWords.has(key));
  const listed = new Set([...example.matchAll(/\bDORI_[A-Z0-9_]*[A-Z0-9]\b/g), ...settings.matchAll(/`(DORI_[A-Z0-9_]*[A-Z0-9])`/g)].map((m) => m[1] ?? m[0]));
  const varsMissing = [...read].filter((name) => !listed.has(name)).sort();
  // Then
  expect(sources.length).toBeGreaterThan(10);
  expect(read.has("DORI_DISCORD_TOKEN")).toBe(true);
  expect(keysMissing).toEqual([]);
  expect(varsMissing).toEqual([]);
});

test("expands update paths and defaults watchLog and alertPane when config overrides state and lead", async () => {
  // Given
  const fixture = withState();
  try {
    const file = join(fixture.dir, "config.json");
    writeFileSync(file, JSON.stringify({ stateDir: "~/custom-state", leadPane: "lead", update: { repo: "~/clone", services: [{ unit: "test", log: "~/service.log" }] } }));
    // When
    const config = await loadConfig(file, "/home/ana");
    // Then
    expect(config.watchLog).toBe("/home/ana/custom-state/lanes.log");
    expect(config.update.repo).toBe("/home/ana/clone");
    expect(config.update.alertPane).toBe("lead");
    expect(config.update.services).toEqual([{ unit: "test", terminal: "", log: "/home/ana/service.log", paths: ["skills/dori-mode/scripts/src/"], ready: "" }]);
    expect(config.update.readyTimeoutSec).toBe(60);
  } finally { fixture.done(); }
});

test("old reviewer-list keys still move to reviewers, and the keys of the removed stuck ladder, signals, research and lead alerts (owner Q740) are dropped, each with one CONFIG_OLD_KEY line", async () => {
  // Given
  const fixture = withState();
  try {
    const file = join(fixture.dir, "config.json");
    writeFileSync(file, JSON.stringify({
      sameFix: { after: 4, sendToLane: true },
      explore: { hypothesesFrom: 3, researchAt: 2, driftBelow: 0.2, stagePattern: "phase", challengeModels: ["xai/grok-4.7"] },
      handover: { laneRepeats: 3, auditAfterMin: 0, auditWindowH: 0, auditLeadH: 6, auditSummaryAt: "", frozenCloseH: 12, reportText: "I moved {who} ({from} -> {to})", frozenText: "{from} frozen", sizeText: "{old}k -> {now}k" },
      signals: { attemptPattern: "try (\\d)" },
      autoSignals: { repeatAfter: 5, attemptPattern: "처방", ownerCheck: { models: ["chatgpt-subscription/gpt-6-luna"], minutes: 2, reports: 4, enabled: true, perTick: 1 } },
      stuck: { fixatedAfter: 5 }, leadWakeMin: 0, leadInboxMin: 10,
      discord: { leadLimitText: "old", leadLimitNoTimeText: "old", leadBackText: "old", leadDownText: "old", leadResumedText: "old", leadResumeFailText: "old", locale: "ko-KR" },
    }));
    const warned: string[] = [];
    // When
    const config = await loadConfig(file, "/home/ana", (line) => warned.push(line));
    // Then
    const retiredAuditKeys = ["auditAfterMin", "auditWindowH", "auditLeadH", "auditSummaryAt"];
    for (const key of retiredAuditKeys) {
      expect(key in config.handover).toBe(false);
      expect(warned.filter((w) => w.startsWith(`CONFIG_OLD_KEY handover.${key} is no longer read:`))).toHaveLength(1);
    }
    expect(config.handover.frozenCloseH).toBe(12);
    expect(["sameFix", "stuck", "signals", "autoSignals", "leadWakeMin", "leadInboxMin"].filter((k) => k in config)).toEqual([]);
    expect(["leadLimitText", "leadLimitNoTimeText", "leadBackText", "leadDownText", "leadResumedText", "leadResumeFailText"].filter((k) => k in config.discord)).toEqual([]); expect(config.discord.locale).toBe("ko-KR");
    // both old lists: one list holding both, the challenge order first (challenge, grok-4.7)
    expect(config.reviewers.models).toEqual(["xai/grok-4.7", "chatgpt-subscription/gpt-6-luna"]);
    // the removed periodic check (2026-11-02): its reviewer settings move to reviewers, the rest is dropped
    expect(config.reviewers).toMatchObject({ first: "chatgpt-subscription/gpt-6-luna", minutes: 2 });
    expect(Object.keys(config.explore).sort()).toEqual(["authCommand", "challengeCommand", "challengeMinutes", "modelsCommand"]);
    expect("laneRepeats" in config.handover).toBe(false);
    expect(["reportText", "frozenText", "sizeText"].filter((k) => k in config.handover)).toEqual([]);
    expect(warned.map((w) => w.split(" ")[1])).toEqual(["leadWakeMin", "leadInboxMin", "discord.leadLimitText", "discord.leadLimitNoTimeText", "discord.leadBackText", "discord.leadDownText", "discord.leadResumedText", "discord.leadResumeFailText", "handover.laneRepeats", "handover.auditAfterMin", "handover.auditWindowH", "handover.auditLeadH", "handover.auditSummaryAt", "handover.reportText", "handover.frozenText", "handover.sizeText", "explore.challengeModels", "autoSignals.ownerCheck.models", "autoSignals.ownerCheck.minutes", "autoSignals.ownerCheck.reports", "autoSignals.ownerCheck.enabled", "autoSignals.ownerCheck.perTick", "sameFix.after", "sameFix.sendToLane", "stuck.fixatedAfter", "signals.attemptPattern", "autoSignals.repeatAfter", "autoSignals.attemptPattern", "explore.hypothesesFrom", "explore.researchAt", "explore.driftBelow", "explore.stagePattern"]);
    expect(warned.find((w) => w.includes(" stuck.fixatedAfter "))).toBe(`CONFIG_OLD_KEY stuck.fixatedAfter is no longer read: the stuck ladder, dori tree, challenge, fork-explore, research and intent-check were removed (owner Q740); remove it from the config (${file})`);
    expect(warned.every((w) => w.startsWith("CONFIG_OLD_KEY "))).toBe(true);
    // a config without old keys loads quietly, and scorecard.lanesLog defaults to the watch log
    writeFileSync(file, JSON.stringify({ watchLog: "~/w.log" }));
    const clean: string[] = [];
    expect((await loadConfig(file, "/home/ana", (line) => clean.push(line))).scorecard.lanesLog).toBe("/home/ana/w.log");
    expect(clean).toEqual([]);
  } finally {
    fixture.done();
  }
});

test("discord.quietText, discord.postRawReports and discord.repliedInText load with one CONFIG_OLD_KEY line each and are not kept; the other discord words stay", async () => {
  // Given the words a Dori set when freshness still posted a status line in the owner's thread (before 2026-11-04).
  const fixture = withState();
  try {
    const file = join(fixture.dir, "config.json");
    writeFileSync(file, JSON.stringify({ discord: { quietText: "진행 중이야 — 마지막 보고는 {min}분 전.", postRawReports: false, repliedInText: "형 글로 답함", locale: "ko-KR" } }));
    const warned: string[] = [];
    // When
    const config = await loadConfig(file, "/home/ana", (line) => warned.push(line));
    // Then
    expect(warned.map((w) => w.split(" ").slice(0, 6).join(" "))).toEqual(["CONFIG_OLD_KEY discord.quietText is no longer read:", "CONFIG_OLD_KEY discord.postRawReports is no longer read:", "CONFIG_OLD_KEY discord.repliedInText is no longer read:"]);
    expect(["quietText", "postRawReports", "repliedInText"].filter((k) => k in config.discord)).toEqual([]);
    expect(config.discord.locale).toBe("ko-KR");
  } finally {
    fixture.done();
  }
});
