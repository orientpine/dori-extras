import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { reviveTarget } from "./lane-revive.ts";
import { fileLog, installTaskRefusal, serve, serveLoops, spawnLoop, TASK_NAME, taskArgv } from "./serve.ts";
import { findLead } from "./lead.ts";
import { wakeCheck } from "./lead-down.ts";
import { configPath } from "./config.ts";
import { sendVerified } from "./panes.ts";
import { applyUpdate } from "./update.ts";
import { deadPaneTick, newDeadPaneState } from "./dead-panes.ts";
import { watchTick } from "./done-flow.ts";
import { leadNow } from "./hc-pane.ts";
import { guardPass, guardStatePath, outsideLines, readGuardState, sampleHost, sampleOutside } from "./host-guard.ts";
import { statusOf } from "./registry.ts";
import { bootCheck, envSlackCheck } from "./boot.ts";
import { Reports } from "./reports.ts";
import { Worklog } from "./worklog.ts";
import { Slack } from "./messenger/slack.ts";
import { fetchHttp } from "./messenger/http.ts";
import { doriCore, hcCoreRunning, realClock, run, runtimesOf } from "./run.ts";
import { canLaunch } from "./routing.ts";
import { eyesOff } from "./messenger/discord-listener.ts";
import { transcribe } from "./messenger/voice.ts";
import type { Command } from "./cli-context.ts";
import { die, every } from "./cli-context.ts";
import { makeDiscordDeps } from "./cli-deps-discord.ts";
import { CheckpointError, takeLock } from "./checkpoint-lock.ts";

const eyesCommand: Command = async (context) => {
  const { key, onlyOptions, flags, config } = context;
  const { discordClient } = makeDiscordDeps(context);
  if (key !== "off") die("usage: dori eyes off <message id | link>", 2);
  onlyOptions("eyes off", [], 2);
  const ref = flags.positionals[1] ?? die("usage: dori eyes off <message id | link>", 2);
  const inbox = process.env["DORI_DISCORD_INBOX"]?.trim() || join(config.stateDir, "discord", "inbox.jsonl");
  console.log(await eyesOff(discordClient(), join(dirname(inbox), "eyes.json"), ref, process.env["DORI_DISCORD_PAIR_CHANNEL"]?.trim() ?? "").catch((e: unknown) => die(`EYES_OFF_FAIL ${ref} ${e instanceof Error ? e.message : String(e)}`)));
  return;
};

const updateCommand: Command = async (context) => {
  const { config, flags } = context;
  process.exitCode = await applyUpdate({ config, configPath: configPath(), git: run, systemctl: run, clock: realClock, send: (pane, text) => sendVerified(run, realClock, config, pane, text), print: (line) => console.log(line) }, { pull: Boolean(flags.values.pull), dryRun: Boolean(flags.values["dry-run"]) }) ? 0 : 1;
  return;
};

const bootCommand: Command = async (context) => {
  const { deps } = context;
  const sessionDirs = [process.env["PI_SESSION_DIR"], process.env["PI_SESSION_FILE"] && dirname(process.env["PI_SESSION_FILE"])];
  const result = await bootCheck({
    ...deps,
    reports: new Reports(deps.config.stateDir),
    worklog: new Worklog(deps.config.stateDir),
    rts: runtimesOf(deps.run, { runtime: deps.config.runtime }),
    hcCoreUp: () => hcCoreRunning(),
    // a bad token file is a failed boot line, not an exit: boot is the read-only report a fresh lead depends on (#201)
    slack: envSlackCheck((token) => new Slack(fetchHttp, realClock, { token, cookie: process.env["DORI_SLACK_COOKIE"] }, process.env["DORI_SLACK_API"]?.trim() || undefined)),
    monitorDirs: sessionDirs.flatMap((dir) => (dir ? [join(dir, "extensions", "terminal")] : [])),
  });
  for (const line of result.lines) console.log(line);
  process.exitCode = result.exitCode;
  return;
};

const watchCommand: Command = async (context) => {
  const { deps } = context;
  const coreHome = process.env["DORI_HOME"] || join(homedir(), ".dori-up");
  console.log("LANE_WATCH_READY");
  for (;;) {
    for (const line of await watchTick({ ...deps, coreHome, leadPaneNow: () => leadNow(configPath()) }).catch((e: unknown) => [`LANE_WATCH_WARN ${String(e).slice(0, 200)}`])) console.log(line);
    await Bun.sleep(30_000);
  }
};

const deadPanesCommand: Command = async (context) => {
  const { loopMinutes, deps, config } = context;
  const seen = new Set<string>();
  const panes = newDeadPaneState();
  await every(loopMinutes(), async () => {
    const paused = (await deps.registry.open()).flatMap((l) => (statusOf(l) === "paused" && l.pane ? [l.pane] : []));
    for (const line of await deadPaneTick(run, config, seen, new Date().toISOString().slice(0, 13), paused, panes)) console.log(line);
  });
  return;
};

const guardCommand: Command = async (context) => {
  const { loopMinutes, config } = context;
  const statePath = guardStatePath(config.stateDir);
  const state = readGuardState(statePath);
  const outside = new Set<number>();
  // this Dori's own core, and the default core beside it when that is another one (the doriterm host's bridges live there)
  const own = doriCore() ?? "default";
  const hc = { cores: [{ name: own, own: true }, ...(own === "default" ? [] : [{ name: "default", own: false }])], up: (core: string) => hcCoreRunning(core), run };
  const deps = { statePath, hc };
  const minutes = loopMinutes();
  console.log("HOST_GUARD_READY");
  await every(minutes, async () => {
    // one guard pass at a time per state dir (the dori-lanes loop and a one-shot dori guard), so a stuck core is restarted once;
    // takeLock is flock(2) itself (no flock binary, which macOS lacks), let go by the kernel if this process dies
    let release: (() => void) | undefined;
    let skipped = "";
    try {
      mkdirSync(dirname(statePath), { recursive: true });
      release = takeLock(`${statePath}.lock`, Date.now(), "guard pass", statePath);
    } catch (e) {
      if (!(e instanceof CheckpointError)) throw e;
      skipped = `HOST_GUARD_SKIPPED ${e.message}`;
    }
    const lines = release ? await guardPass(await sampleHost(run, config), config.guard, state, deps).finally(release) : [skipped];
    for (const line of [...lines, ...outsideLines(await sampleOutside(run), outside)]) console.log(line);
  });
  return;
};

const canLaunchCommand: Command = async (context) => {
  const { config } = context;
  const v = canLaunch(await sampleHost(run, config), config.guard);
  console.log(v.ok ? "CAN_LAUNCH" : `HOLD ${v.reasons.join(" | ")}`);
  process.exit(v.ok ? 0 : 4);
};

const leadCommand: Command = async (context) => {
  const { config } = context;
  console.log(await findLead(run, config));
  return;
};

const wakeCheckCommand: Command = async ({ deps, onlyOptions, opt }) => {
  onlyOptions("wake-check", ["account", "via"], 0);
  const account = opt("account");
  const via = opt("via");
  if (account === undefined && via === undefined) {
    for (const line of await wakeCheck(deps)) console.log(line);
    return;
  }
  if (!account || !/^[a-zA-Z_][a-zA-Z0-9_.-]*[$]?$/.test(account) || !via) return die("wake-check needs a valid --account and --via 'PREFIX {account} TARGET-DORI'", 2);
  const argv = via.split(/\s+/);
  if (!argv.includes("{account}") || argv[0] === "{account}" || argv.at(-1) === "{account}") die("--via must contain {account} as an argument and end with the target Dori executable", 2);
  // Pass argv, not shell source. The target process resolves its own config, runtime and marks.
  const result = await deps.run([...argv.map((arg) => arg === "{account}" ? account : arg), "wake-check"]);
  if (result.out) console.log(result.out);
  if (result.err) console.error(result.err);
  process.exitCode = result.code;
};

const serveCommand: Command = async (context) => {
  const { flags, opt, config, cliUrl } = context;
  const cli = fileURLToPath(cliUrl);
  const sessionWatch = fileURLToPath(new URL("../../setups/discord-aoe/session-watch.ts", cliUrl));
  if (flags.values["install-task"]) {
    const refused = installTaskRefusal((Array.isArray(flags.values.only) ? flags.values.only : []).map(String), opt("log"));
    if (refused) die(refused);
    const argv = taskArgv(process.execPath, cli, config.stateDir);
    const r = await run(argv);
    console.log(r.code === 0 ? `SERVE_TASK_INSTALLED "${TASK_NAME}" at logon` : `SERVE_TASK_FAIL ${(r.err || r.out).slice(0, 200)}`);
    if (r.code !== 0) process.exitCode = 1;
    return;
  }
  const only = new Set(Array.isArray(flags.values.only) ? flags.values.only : []);
  const kakaoWatch = process.env["DORI_KAKAO_SELF_ID"] ? fileURLToPath(new URL("../../setups/discord-aoe/kakao-watch.ts", cliUrl)) : undefined;
  const loops = serveLoops(process.execPath, cli, sessionWatch, process.platform, kakaoWatch).filter((l) => !only.size || only.has(l.tag));
  const log = opt("log") ?? join(config.stateDir, "serve.log");
  console.log(`SERVE_READY ${loops.map((l) => l.tag).join(",")} log ${log}`);
  await serve(loops, { start: spawnLoop, log: fileLog(log, realClock), clock: realClock });
  return;
};

const reviveCommand: Command = async (context) => {
  const { key, deps, opt } = context;
  // dori never ends a live agent: only a pane whose agent is gone, or an open lane's pane that is gone, is started again
  const line = await reviveTarget(deps, key ?? die("usage: dori revive <lane key | herdr or hc pane> [--text TEXT]"), opt("text") ?? "");
  console.log(line);
  if (!line.startsWith("REVIVE_OK") && !line.startsWith("REVIVE_ALREADY_RUNNING")) process.exitCode = 1;
  return;
};

const transcribeCommand: Command = async (context) => {
  const { config, key } = context;
  console.log(await transcribe(run, config.hooks.transcribe, key ?? die("transcribe needs an audio file path")));
  return;
};

export const opsCommands: Readonly<Record<string, Command>> = {
  "boot": bootCommand,
  "eyes": eyesCommand,
  "update": updateCommand,
  "watch": watchCommand,
  "dead-panes": deadPanesCommand,
  "guard": guardCommand,
  "can-launch": canLaunchCommand,
  "lead": leadCommand,
  "wake-check": wakeCheckCommand,
  "serve": serveCommand,
  "revive": reviveCommand,
  "transcribe": transcribeCommand,
};
