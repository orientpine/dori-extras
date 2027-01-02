import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { isOmoExecutable } from "./executable.ts";
import { isRuntimeKind, type Ran, run, type Runner, type RunOptions } from "./run.ts";
import { supervisionProblem } from "./supervision.ts";
import type { ArgvTemplate, DoriConfig, UpdateService } from "./config-types.ts";
import { defaultConfig } from "./config-defaults.ts";
import { OWNER_SPEECHES } from "./config-discord.ts";
import { retiredNamesValid } from "./retired-names.ts";
import { heavyDynamicProblem, heavyQueueProblem } from "./config-heavy.ts";
import { ConfigError } from "./config-validation.ts";
import { configPath, expandHome } from "./config-env.ts";
import { parseBridges } from "./config-alert-bridge.ts";
import { followProblem, servicesProblem } from "./config-update.ts";

export * from "./config-heavy.ts";
export * from "./config-discord.ts";
export * from "./config-workflow-types.ts";
export * from "./config-types.ts";
export * from "./config-defaults.ts";
export * from "./config-validation.ts";
export * from "./config-env.ts";

type Raw = Record<string, Record<string, unknown> | undefined>;

// Keys a consolidation replaced or a removal left unread (one reviewer list; owner Q740). An old key still
// works where it has a new home, moved there unless the new key is set too; one with none is ignored. Each gives one
// CONFIG_OLD_KEY line, so a config can be fixed at leisure.
export const migrateOldKeys = (input: Raw): { readonly raw: Raw; readonly warnings: readonly string[] } => {
  const raw: Raw = Object.fromEntries(Object.entries(input).map(([k, v]) => [k, v && typeof v === "object" && !Array.isArray(v) ? { ...v } : v]));
  const warnings: string[] = [];
  const section = (name: string): Record<string, unknown> => (raw[name] ??= {});
  const take = (from: string, key: string): unknown => {
    const s = raw[from];
    if (!s || !(key in s)) return undefined;
    const v = s[key];
    delete s[key];
    return v;
  };
  const move = (from: string, key: string, to: string, toKey: string, convert: (v: unknown) => unknown = (v) => v): void => {
    const v = take(from, key);
    if (v === undefined) return;
    const target = section(to);
    const kept = toKey in target;
    if (!kept) target[toKey] = convert(v);
    warnings.push(`CONFIG_OLD_KEY ${from}.${key} -> ${to}.${toKey}${kept ? " (both set: the new key wins)" : ""}; rename it in the config`);
  };
  const drop = (from: string, key: string, why: string): void => {
    if (take(from, key) !== undefined) warnings.push(`CONFIG_OLD_KEY ${from}.${key} is no longer read: ${why}; remove it from the config`);
  };
  const removedLeadAlerts = "the lead wake and owner alerts were removed (owner Q740)";
  for (const key of ["leadWakeMin", "leadInboxMin"]) if (Object.hasOwn(raw, key)) { delete raw[key]; warnings.push(`CONFIG_OLD_KEY ${key} is no longer read: ${removedLeadAlerts}; remove it from the config`); }
  for (const key of ["leadLimitText", "leadLimitNoTimeText", "leadBackText", "leadDownText", "leadResumedText", "leadResumeFailText"]) drop("discord", key, removedLeadAlerts);
  if (Object.hasOwn(raw, "compactionTrial")) {
    delete raw["compactionTrial"];
    warnings.push("CONFIG_OLD_KEY compactionTrial is no longer read: the early-compaction trial and automatic early compaction were removed (owner Q743); remove it from the config");
  }
  const userReviewers = "models" in (input["reviewers"] ?? {});
  drop("handover", "laneRepeats", "the stuck ladder, dori tree, challenge, fork-explore, research and intent-check were removed (owner Q740)");
  for (const key of ["prompt", "title", "model", "services", "timers", "verifyMin", "cwd", "watchers", "readyMin", "laneContextPct", "laneCompactions", "laneAgeH", "laneAfterCompactK", "leadContextPct", "leadCompactions", "leadAgeH", "leadAfterCompactK", "autoRolloverLanes", "autoRolloverLead", "autoRetryMin", "autoWaitMin", "trainingTags", "trainingWatch", "supplementRounds", "proposalText", "statsPeers"]) drop("handover", key, "lead and lane rollover was removed (owner Q740)");
  for (const key of ["auditAfterMin", "auditWindowH", "auditLeadH", "auditSummaryAt"]) drop("handover", key, "the rollover audit was removed (owner Q740)");
  drop("discord", "doneText", "a close posts nothing in the lane's thread; it only marks it done (owner Q749)");
  // owner 2026-11-04 "이거 뭐야? 시간도 안맞고 말이야 도움도 안돼": freshness posts nothing in the owner's thread on its own
  for (const key of ["quietText", "postRawReports"]) drop("discord", key, "dori freshness posts nothing in the owner's thread on its own; a silent lane's last report goes to the lead, who tells the owner in one plain line if he needs it");
  for (const key of ["reportText", "frozenText", "sizeText"]) drop("handover", key, "lead and lane rollover was removed (owner Q740)");
  if (Object.hasOwn(raw, "directives")) {
    delete raw["directives"];
    warnings.push("CONFIG_OLD_KEY directives is no longer read: the directive ledger and the code that read it were removed, and omo's own agreements and memory keep the owner's standing instructions (owner Q745, Q1075); remove it from the config");
  }
  drop("discord", "repliedInText", "a card resolved without --answer now reads discord.closed, since nobody answered it");
  drop("discord", "leadCompactionStuckText", "lead and lane rollover was removed (owner Q740)");
  drop("handover", "proposalOptions", "lead and lane rollover was removed (owner Q740)");
  move("explore", "challengeModels", "reviewers", "models");
  // owner Q740 (2026-12-04): the daily token scorecard is gone; what other commands read stays in scorecard
  for (const key of ["language", "sessions", "inbox", "replyPattern", "postTo", "keepDays"]) drop("scorecard", key, "dori scorecard was removed (owner Q740)");
  // the periodic owner check was removed on 2026-11-02 (owner card Q442): its shared reviewer settings live in reviewers,
  // and the rest is no longer read
  const oc = raw["autoSignals"]?.["ownerCheck"] as Record<string, unknown> | undefined;
  if (oc && typeof oc === "object") {
    delete section("autoSignals")["ownerCheck"];
    const old = "autoSignals.ownerCheck";
    const to = (key: string, target: Record<string, unknown>, where: string): void => {
      if (!(key in oc)) return;
      const kept = key in target;
      if (!kept) target[key] = oc[key];
      warnings.push(`CONFIG_OLD_KEY ${old}.${key} -> ${where}.${key}${kept ? " (both set: the new key wins)" : ""}; rename it in the config`);
    };
    const models = oc["models"];
    if (Array.isArray(models)) {
      // both old lists set: one list holding both (challenge order first); only a reviewers.models the config sets itself wins
      const moved = section("reviewers")["models"];
      if (!userReviewers) section("reviewers")["models"] = [...new Set([...(Array.isArray(moved) ? moved : []), ...models, ...(Array.isArray(moved) ? [] : defaultConfig().reviewers.models)])];
      if (models[0] && !("first" in oc) && !("first" in section("reviewers"))) section("reviewers")["first"] = models[0];
      warnings.push(`CONFIG_OLD_KEY ${old}.models -> reviewers.models (one list) and reviewers.first; rename it in the config`);
    }
    for (const key of ["first", "command", "minutes"]) to(key, section("reviewers"), "reviewers");
    for (const key of ["reports", "maxReports", "relays", "enabled", "minIntervalMin", "maxPerDay", "perTick"]) if (key in oc) warnings.push(`CONFIG_OLD_KEY ${old}.${key} is no longer read: the periodic check of lane reports was removed; remove it from the config`);
  }
  // owner Q740 (2026-12-04): the stuck ladder, the hypothesis tree, challenge, fork-explore, research and intent-check
  for (const name of ["sameFix", "stuck", "signals", "autoSignals"]) {
    for (const key of Object.keys(raw[name] ?? {})) drop(name, key, "the stuck ladder, dori tree, challenge, fork-explore, research and intent-check were removed (owner Q740)");
    delete raw[name];
  }
  for (const key of ["hypothesesFrom", "researchAt", "driftBelow", "stagePattern", "minHypotheses", "sendResearchToLane", "researchText", "researchVerifyMin", "treeLines", "branchCommand", "branchMinutes"]) drop("explore", key, "the stuck ladder, dori tree, challenge, fork-explore, research and intent-check were removed (owner Q740)");
  drop("reviewers", "allowSameFamily", "it was for dori challenge, removed with owner Q740");
  return { raw, warnings };
};


export const loadConfig = async (path = configPath(), home = homedir(), warn: (line: string) => void = (line) => console.error(line)): Promise<DoriConfig> => {
  const base = defaultConfig(home);
  const file = Bun.file(path);
  const migrated = migrateOldKeys((await file.exists()) ? ((await file.json()) as Raw) : {});
  const raw = migrated.raw as Partial<DoriConfig>;
  const envLead = process.env["DORI_LEAD_PANE"];
  const leadRuntime: unknown = raw.leadRuntime;
  // https://github.com/sisyphuslabs/dori-superagent/pull/282 is not ported. Recognize its lead address only to refuse it.
  if (Object.hasOwn(migrated.raw, "laneRuntime") || leadRuntime === "omo-host" || [raw.leadPane, envLead].some((pane) => typeof pane === "string" && /^omo-host:[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(pane) && pane.startsWith("omo-host:"))) {
    throw new ConfigError(`${path}: the omo-host runtime (upstream #282) is not ported in this fork; leave laneRuntime unset and use leadRuntime "hc" or "herdr"`);
  }
  // https://github.com/sisyphuslabs/dori-superagent/pull/284: the lead must be on a terminal runtime.
  if (leadRuntime !== undefined && !isRuntimeKind(leadRuntime)) throw new ConfigError(`${path}: leadRuntime must be "herdr" or "hc" (unset: follows runtime), not ${JSON.stringify(leadRuntime)}`);
  for (const w of migrated.warnings) warn(`${w} (${path})`);
  const merged: DoriConfig = { ...base, ...raw, update: { ...base.update, ...raw.update }, guard: { ...base.guard, ...raw.guard }, hooks: { ...base.hooks, ...raw.hooks }, discord: { ...base.discord, ...raw.discord }, reviewers: { ...base.reviewers, ...raw.reviewers }, mergeGate: { ...base.mergeGate, ...raw.mergeGate }, scorecard: { ...base.scorecard, ...raw.scorecard }, explore: { ...base.explore, ...raw.explore }, handover: { ...base.handover, ...raw.handover }, supervision: { ...base.supervision, ...raw.supervision }, related: { ...base.related, ...raw.related }, stateGit: { ...base.stateGit, ...raw.stateGit, backup: { ...base.stateGit.backup, ...raw.stateGit?.backup } }, heavyQueue: { ...base.heavyQueue, ...raw.heavyQueue }, backlog: { ...base.backlog, ...raw.backlog } };
  if (merged.backlog.pairRepairPattern && merged.backlog.writeNeedsOwnerLink) warn(`CONFIG_BACKLOG_REPAIR_EXEMPT backlog.pairRepairPattern and backlog.writeNeedsOwnerLink are both on: #dori-pair repair requests start without an owner message link, because the owner's standing rule that faults of the Dori base go to the maintenance Dori is their approval (${path})`);
  if (raw.runtime !== undefined && !isRuntimeKind(raw.runtime)) throw new ConfigError(`${path}: runtime must be "herdr" or "hc" (unset: detected), not ${JSON.stringify(raw.runtime)}`);
  const supervisionBad = supervisionProblem((raw as { supervision?: unknown }).supervision);
  if (supervisionBad) throw new ConfigError(`${path}: invalid ${supervisionBad}`);
  // dori state-git loop sleeps everyMin: Bun.sleep(NaN) and any Bun.sleep under 1 ms return at once, so it would commit back
  // to back (the --loop check of upstream #131/#134, https://github.com/sisyphuslabs/dori-superagent/pull/134)
  const everyMin: unknown = merged.stateGit.everyMin;
  if (!(typeof everyMin === "number" && Number.isFinite(everyMin) && (everyMin === 0 || everyMin * 60_000 >= 1))) throw new ConfigError(`${path}: stateGit.everyMin must be a number of minutes: 0 turns it off, or 1 ms (0.0000167) or more, not ${JSON.stringify(everyMin)}`);
  const heavyProblem = heavyQueueProblem(merged.heavyQueue) ?? heavyDynamicProblem(merged); // https://github.com/sisyphuslabs/dori-superagent/pull/264
  if (heavyProblem) throw new ConfigError(`${path}: ${heavyProblem}`);
  // DORI_HEAVY_HOLD_DIR: the suite's own (test/preload.ts), so no test reads a hold this host really has on
  const heavyHoldDir: unknown = process.env["DORI_HEAVY_HOLD_DIR"] ?? merged.heavyHoldDir;
  // isAbsolute, not a leading "/": on native Windows an absolute path starts with a drive (C:\...)
  if (typeof heavyHoldDir !== "string" || !isAbsolute(heavyHoldDir)) throw new ConfigError(`${path}: heavyHoldDir (or DORI_HEAVY_HOLD_DIR) must be an absolute path every account on this host shares, not ${JSON.stringify(heavyHoldDir)}`);
  if (!OWNER_SPEECHES.includes(merged.discord.ownerSpeech)) throw new ConfigError(`${path}: discord.ownerSpeech must be "" (follow discord.locale), "casual" or "polite", not ${JSON.stringify(merged.discord.ownerSpeech)}`);
  if (!retiredNamesValid(merged.discord.retiredNames)) throw new ConfigError(`${path}: discord.retiredNames must map each old name to what to write instead, e.g. {"OldDori": "NewDori"}, not ${JSON.stringify(merged.discord.retiredNames)}`);
  if (typeof merged.discord.releaseAsk !== "string") throw new ConfigError(`${path}: discord.releaseAsk must be text naming how a release is asked here, or "", not ${JSON.stringify(merged.discord.releaseAsk)}`);
  const env: unknown = merged.launchEnv;
  if (!env || typeof env !== "object" || Array.isArray(env) || Object.values(env).some((v) => typeof v !== "string")) throw new ConfigError(`${path}: launchEnv must map variable names to strings, e.g. {"CUDA_VISIBLE_DEVICES": ""}`);
  const stateDir = expandHome(process.env["DORI_STATE_DIR"] ?? merged.stateDir, home);
  const leadPane = envLead ?? merged.leadPane;
  // https://github.com/sisyphuslabs/dori-superagent/pull/284: dori.sh and doriterm read the lead as written.
  if (leadRuntime === "hc" && leadPane && (typeof leadPane !== "string" || !leadPane.startsWith("hc:"))) throw new ConfigError(`${path}: with leadRuntime "hc" write the lead as hc:<terminal>, not ${JSON.stringify(leadPane)}: the attach helpers read it as written`);
  // a follow entry with no check would fast-forward blind: it is left out with one line, never followed
  const unchecked = (i: number, repo: string): [] => { warn(`CONFIG_FOLLOW_UNCHECKED update.follow[${i}] (${repo}) has no check, so it is not followed: set update.follow[${i}].check (${path})`); return []; };
  const service = (s: Partial<UpdateService>, paths: readonly string[]): UpdateService => ({ unit: s.unit ?? "", terminal: s.terminal ?? "", paths: s.paths ?? paths, log: expandHome(s.log ?? "", home), ready: s.ready ?? "" });
  const followBad = servicesProblem(raw.update?.services, "update.services") ?? followProblem(raw.update?.follow);
  if (followBad) throw new ConfigError(`${path}: ${followBad}`);
  const repo = raw.update?.repo ? expandHome(raw.update.repo, home) : (await run(["git", "-C", import.meta.dir, "rev-parse", "--show-toplevel"])).out || base.update.repo;
  return {
    ...merged,
    ...parseBridges(raw),
    stateDir,
    heavyHoldDir,
    watchLog: expandHome(raw.watchLog ?? join(stateDir, "lanes.log"), home),
    update: { ...merged.update, repo, alertPane: raw.update?.alertPane ?? leadPane, services: merged.update.services.map((s) => service(s, ["skills/dori-mode/scripts/src/"])), follow: merged.update.follow.flatMap((f, i) => f.check?.length ? [{ repo: expandHome(f.repo, home), branch: f.branch ?? "main", check: f.check, checkTimeoutSec: f.checkTimeoutSec ?? 900, services: (f.services ?? []).map((s) => service(s, ["src/"])) }] : unchecked(i, f.repo)) },
    defaultCwd: expandHome(merged.defaultCwd, home),
    handover: { ...merged.handover, inbox: expandHome(merged.handover.inbox, home) },
    sessionsDir: expandHome(merged.sessionsDir, home),
    // only a nonnegative number is a wait: a string or null would end every launch at its first check
    startupWaitSeconds: typeof raw.startupWaitSeconds === "number" && Number.isFinite(raw.startupWaitSeconds) && raw.startupWaitSeconds >= 0 ? raw.startupWaitSeconds : base.startupWaitSeconds,
    scorecard: { ...merged.scorecard, lanesLog: expandHome(merged.scorecard.lanesLog || (raw.watchLog ?? join(stateDir, "lanes.log")), home), leadSessions: expandHome(merged.scorecard.leadSessions, home) },
    stateGit: {
      ...merged.stateGit,
      dirs: merged.stateGit.dirs.map((d) => expandHome(d, home)),
      backup: { ...merged.stateGit.backup, ...Object.fromEntries((["dirs", "secretFiles", "messageFiles"] as const).map((k) => [k, merged.stateGit.backup[k].map((d) => expandHome(d, home))])) },
    },
    leadPane,
  };
};

export const fill = (template: ArgvTemplate, values: Readonly<Record<string, string>>): string[] =>
  template.map((part) => part.replace(/\{(\w+)\}/g, (whole, name: string) => values[name] ?? whole));

// A prompt spawned as one argument stops the spawn with E2BIG before omo starts: Linux takes at most 128 KiB in one
// argument (MAX_ARG_STRLEN), Windows 32,767 UTF-16 units in the whole command line. A plan with the lane area's
// hypothesis tree (133,093 bytes in ~/.dori/src, 2026-11-09) failed every dori challenge reviewer that way. So an omo
// template's "{prompt}" argument longer than PROMPT_ARG_BYTES is given as "-" and the prompt goes to omo's stdin, which
// omo -p reads as the prompt (omo --help: "Wait for stdin to close and prepend it to the prompt"). A shorter prompt, a
// prompt inside a longer argument, and another program's template keep the argument as it is.
export const PROMPT_ARG_BYTES = 30_000;

// An omo template also runs with omo's own plugin off. The variable, not the plugin's flag --omo-senpi-disabled: an omo
// installed from npm (omo-ai) loads the plugin despite --no-extensions, and a reviewer call once hung that way; the
// standalone omo does not load it then and refuses its flags ("Unknown option"). Both take the variable.
export const runWithPrompt = (run: Runner, template: ArgvTemplate, values: Readonly<Record<string, string>>, opts: RunOptions = {}): Promise<Ran> => {
  if (!isOmoExecutable(template[0] ?? "")) return run(fill(template, values), opts);
  const omo = { ...opts, env: { ...opts.env, OMO_SENPI_DISABLED: "1" } };
  const prompt = values["prompt"] ?? "";
  const at = template.indexOf("{prompt}");
  if (at < 0 || Buffer.byteLength(prompt) <= PROMPT_ARG_BYTES) return run(fill(template, values), omo);
  return run(fill(template.with(at, "-"), values), { ...omo, stdin: prompt });
};
