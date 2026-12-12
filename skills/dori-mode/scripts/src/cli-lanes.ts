import { statSync } from "node:fs";

import { adoptLane, doneWeakWarning, laneStartText, launchEnvArgs, launchLane, relatedGate, renderBrief, reopenLaneThread, setDone, setGpu, setThread, threadGate, ThreadMissingError, validateLaunch } from "./launch.ts";
import { syncRegistry } from "./sync.ts";
import { postLaneStart } from "./messenger/discord-thread.ts";
import type { Command } from "./cli-context.ts";
import { cwdChoices, die } from "./cli-context.ts";
import { makeDiscordDeps } from "./cli-deps-discord.ts";

const launchCommand: Command = async (context) => {
  const { key, need, threadOpt, noThreadOpt, whyNewOpt, opt, tags, flags, many, budgetOpts, deps, config, discordToken } = context;
  const { ownDiscord } = makeDiscordDeps(context);
  const input = { key: key ?? "", title: need("title"), brief: need("brief"), done: need("done"), thread: threadOpt(), noThread: noThreadOpt(), whyNew: whyNewOpt(), model: opt("model"), cwd: opt("cwd"), tags: tags(), doneWeakOk: Boolean(flags.values["done-weak-ok"]), goal: opt("goal"), useGpu: Boolean(flags.values["use-gpu"]), budget: budgetOpts(), activityPaths: many("activity-path") };
  // checked first, before any warning, ledger read, model call or write (upstream sisyphuslabs/dori-superagent#243): a
  // missing --cwd went on through every gate to the runtime
  if (!statSync(input.brief, { throwIfNoEntry: false })?.isFile()) die(`brief not found: ${input.brief}`);
  // a brief that does not say where the change lives opened silently in defaultCwd; --cwd is where our launch names the
  // place (upstream sisyphuslabs/dori-superagent#303, https://github.com/sisyphuslabs/dori-superagent/pull/303)
  const cwd = input.cwd || die(`LAUNCH_NO_CWD ${input.key}: ${await cwdChoices(deps.registry, config.defaultCwd)}; nothing was written or opened`);
  if (!statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) die(`LAUNCH_NO_CWD ${input.key}: no directory ${cwd}; nothing was written or opened`);
  // LAUNCH_THREAD_IS_CHANNEL / LAUNCH_RELATED_THREAD: nothing opened, exit 4
  const threadMissing = (e: unknown): never => {
    if (e instanceof ThreadMissingError) die(e.message, 4);
    throw e;
  };
  if (flags.values["dry-run"]) {
    await validateLaunch(deps, input);
    try {
      threadGate(deps, input);
      for (const line of await relatedGate(deps, input)) console.log(line);
    } catch (e) {
      threadMissing(e);
    }
    const weak = await doneWeakWarning(input, cwd);
    if (weak) console.log(weak);
    const rendered = await renderBrief(deps, input);
    for (const line of rendered.lines) console.log(line);
    console.log(rendered.text);
    console.log(`DRY_RUN ${input.key}: brief not written, no pane opened, nothing registered`);
    return;
  }
  const leadBrief = await Bun.file(input.brief).text().catch(() => "");
  const r = await launchLane(deps, input, (line) => console.log(line)).catch(threadMissing);
  console.log(`LAUNCHED ${r.lane.key} pane=${r.lane.pane} tab=${r.lane.tab ?? "?"}`);
  if (r.lane.thread.startsWith("discord:")) {
    if (!discordToken) console.log(`THREAD_START_NO_TOKEN ${r.lane.thread}: DORI_DISCORD_TOKEN is not set, so no first message was posted`);
    else {
      const started = await Promise.resolve().then(() => postLaneStart(ownDiscord(discordToken), r.lane.thread, laneStartText(config.discord.laneStartText, r.lane, leadBrief))).catch((e: unknown) => `THREAD_START_FAILED ${r.lane.thread}: ${e instanceof Error ? e.message : String(e)}`);
      console.log(started);
    }
  }
  console.log(r.startup);
  process.exit(/^STARTUP_(OK|PENDING_GOAL|DONE) /.test(r.startup) ? 0 : 3);
};

const adoptCommand: Command = async (context) => {
  const { deps, key, need, threadOpt, tags, opt, flags, config } = context;
  const l = await adoptLane(deps, { key: key ?? "", title: need("title"), brief: need("brief"), done: need("done"), thread: threadOpt(), pane: need("pane"), tags: tags(), goal: opt("goal"), useGpu: Boolean(flags.values["use-gpu"]) });
  console.log(`ADOPTED ${l.key} pane=${l.pane} thread=${l.thread}`);
  const reopened = await reopenLaneThread(deps, l);
  if (reopened) console.log(reopened);
  if (config.backend === "aoe" && Object.keys(config.launchEnv).length) console.log(`ADOPT_ENV ${l.key}: the running session keeps the environment it started with; ${l.useGpu ? "no launchEnv" : "launchEnv"} applies from its next restart`);
  return;
};

const syncCommand: Command = async (context) => {
  const { deps, flags } = context;
  const r = await syncRegistry(deps, Boolean(flags.values.write));
  console.log("key | thread | pane | session | status");
  for (const row of [...r.rows, ...r.unregistered]) console.log([row.key, row.thread, row.pane, row.session, row.status].join(" | "));
  console.log(r.drift.length ? `DRIFT (${r.drift.length}):\n${r.drift.map((d) => `- ${d}`).join("\n")}` : "DRIFT none");
  console.log(flags.values.write ? "WROTE session ids" : "READ_ONLY");
  return;
};

const setThreadCommand: Command = async (context) => {
  const { flags, deps, lane, key } = context;
  const ref = flags.positionals[1]?.trim() ?? die("usage: dori set-thread <key> <adapter>:<id>");
  console.log(await setThread(deps, await lane(key ?? die("set-thread needs a lane key")), ref));
  return;
};

const doneSetCommand: Command = async (context) => {
  const { lane, key, deps, need, many } = context;
  const l = await lane(key ?? die("done-set needs a lane key"));
  for (const line of await setDone(deps, l, need("done"), many("reason").join("; "))) console.log(line);
  return;
};

const setGpuCommand: Command = async (context) => {
  const { flags, deps, lane, key } = context;
  const on = flags.positionals[1]?.trim();
  if (on !== "on" && on !== "off") die("usage: dori set-gpu <key> on|off");
  console.log(await setGpu(deps, await lane(key ?? die("set-gpu needs a lane key")), on === "on"));
  return;
};

const launchEnvCommand: Command = async (context) => {
  const { deps, key } = context;
  for (const arg of await launchEnvArgs(deps, key ?? die("usage: dori launch-env <tmux-session>"))) console.log(arg);
  return;
};

export const lanesCommands: Readonly<Record<string, Command>> = {
  "launch": launchCommand,
  "adopt": adoptCommand,
  "sync": syncCommand,
  "set-thread": setThreadCommand,
  "done-set": doneSetCommand,
  "set-gpu": setGpuCommand,
  "launch-env": launchEnvCommand,
};
