#!/usr/bin/env bun
import { ModelCheckError } from "./reviewer-models.ts";
import { ModelTemplateError } from "./model-ref.ts";
import { parseArgs } from "node:util";
import { CheckpointError } from "./checkpoints.ts";
import { LessonError } from "./lessons.ts";
import { WorklogError } from "./worklog.ts";
import { leadAlertPoster } from "./autoturn.ts";
import { readAnswerHistory } from "./missed-answers.ts";
import { LeadError } from "./lead.ts";
import { ConfigError, configPath, envFilePath, loadConfig, loadEnvFile, resolveInstance } from "./config.ts";
import { CORE_COMMANDS, coreCli, toCore } from "./core-cli.ts";
import { type FlowDeps, LaneStateError } from "./done-flow.ts";
import { HeavyJobError } from "./heavy-queue.ts";
import { LaunchError } from "./launch.ts";
import { TokenFileError } from "./slack-token.ts";
import { GateRefusal } from "./merge-gate.ts";
import { Registry } from "./registry.ts";
import { ReportError } from "./reports.ts";
import { useDoriState } from "./hc-pane.ts";
import { realClock, run, useConfiguredRuntime } from "./run.ts";
import { MessengerError, UnsafeMessageError } from "./messenger/http.ts";
import { openCardIds, QuestionError, QuestionStore } from "./messenger/discord-cards.ts";
import { discordThreadId, postInThread, threadName, ThreadRefError } from "./messenger/discord-thread.ts";
import { mapThread, threads } from "./messenger/thread-map.ts";
import { TranscriptionError } from "./messenger/voice.ts";
import { type Command, die, helpFor, makeCli } from "./cli-context.ts";
import { USAGE } from "./cli-usage.ts";
import { makeDiscordDeps } from "./cli-deps-discord.ts";
import { makeSignal } from "./cli-deps-frozen.ts";
import { lanesCommands } from "./cli-lanes.ts";
import { laneStateCommands } from "./cli-lane-state.ts";
import { reviewCommands } from "./cli-review.ts";
import { opsCommands } from "./cli-ops.ts";
import { freshnessCommands } from "./cli-freshness.ts";
import { heavyCommands } from "./cli-heavy.ts";
import { HeavyAdmissionError } from "./heavy-lock.ts";
import { stateGitCommands } from "./cli-state-git.ts";
import { backlogCommands } from "./cli-backlog.ts";
import { messengerCommands } from "./cli-messenger.ts";
import { inboundCommands } from "./cli-inbound.ts";
import { cardsCommands } from "./cli-cards.ts";
import { threadCommands } from "./cli-thread.ts";
import { journalCommands } from "./cli-journal.ts";
import { memoryCommands } from "./cli-memory.ts";
import { imageCommands } from "./image.ts";

await resolveInstance(process.cwd());
await loadEnvFile(envFilePath());
// an upstream-only command goes to the core before this CLI reads its config or its flags (one dori for both), with the
// instance and dori.env values resolved above
const first = process.argv[2] ?? "";
if (CORE_COMMANDS.has(first)) {
  const core = coreCli(process.env, import.meta.path);
  if (!core) {
    const set = process.env["DORI_CORE_CLI"];
    console.error(`CORE_MISSING dori ${first} is a core command: ${set ? `DORI_CORE_CLI ${set} is no other core's cli.ts` : "set DORI_CORE_CLI to the core's src/cli.ts (~/.dori/core or ~/.dori-up/src)"}`);
    process.exit(2);
  }
  process.exit(await toCore(core, process.argv.slice(2)));
}
const config = await loadConfig().catch((e: unknown) => (e instanceof ConfigError ? die(`CONFIG_INVALID ${e.message}`, 2) : Promise.reject(e)));
useConfiguredRuntime(config.runtime);
useDoriState({ stateDir: config.stateDir, configPath: configPath() });
const discordToken = process.env["DORI_DISCORD_TOKEN"]?.trim();
const deps: FlowDeps = {
  run,
  clock: realClock,
  registry: new Registry(config.stateDir),
  config,
  // a close leaves a thread with an open question card as it is (cards are kept per Discord thread id)
  openCards: (ref: string) => (ref.startsWith("discord:") ? openCardIds(new QuestionStore(cardDir()), discordThreadId(ref)) : []),
  answeredCards: () => new QuestionStore(cardDir()).all().filter((q) => q.status === "answered"),
  answerHistory: () => readAnswerHistory(new QuestionStore(cardDir()).answersFile),
  retargetCards: (from: string, to: string, session: string) => {
    const store = new QuestionStore(cardDir());
    return { moved: store.retarget({ tmux: from, session }, { tmux: to, session }, true), left: store.all().filter((q) => q.tmux === from && (q.status === "open" || q.status === "answered")) };
  },
  ...(discordToken
    ? {
        markThreadDone: async (ref: string) => {
          // a rename left pending (429) is applied later by the listener; the close still says it did not happen yet
          const outcome = await threadStatuses(ownDiscord(discordToken)).request(discordThreadId(ref), "done");
          if (outcome === "pending" || outcome === "dropped") throw new Error(`thread rename ${outcome}, see the THREAD_STATUS line`);
          if (outcome === "kept") throw new Error("thread left open: another writer's card waits there (its 🔔, THREAD_STATUS_KEPT)");
        },
        postInThread: async (ref: string, text: string) => postInThread(ownDiscord(discordToken), ref, text),
        requestThreadStatus: async (ref: string, status: "working" | "waiting") => String(await threadStatuses(ownDiscord(discordToken)).request(discordThreadId(ref), status)),
        standingThread: (ref: string) => threads(cardDir())[discordThreadId(ref)]?.standing === true,
        reopenThread: async (ref: string, title: string) => {
          const id = discordThreadId(ref);
          const outcome = String(await threadStatuses(ownDiscord(discordToken)).request(id, "working"));
          // a done mark dropped its record (thread-status-queue.ts); a lane works in it again, mapped like --thread new
          if (outcome !== "dropped" && !threads(cardDir())[id]) mapThread(cardDir(), id, null, title);
          return outcome;
        },
        postLeadAlert: leadAlertPoster((channel, text) => ownDiscord(discordToken).send(channel, text), {
          pair: process.env["DORI_DISCORD_PAIR_CHANNEL"]?.trim() ?? "",
          owner: process.env["DORI_DISCORD_CHANNEL"]?.trim() ?? "",
        }),
        ...(process.env["DORI_DISCORD_CHANNEL"]?.trim()
          ? {
              // dori launch --thread new: a working thread in this Dori's own channel, mapped like dori thread open
              openThread: async (title: string) => {
                const id = await ownDiscord(discordToken).startThread(env("DORI_DISCORD_CHANNEL"), undefined, threadName("working", title, config.discord));
                mapThread(cardDir(), id, null, title);
                return `discord:${id}`;
              },
            }
          : {}),
      }
    : {}),
  channels: [process.env["DORI_DISCORD_CHANNEL"], process.env["DORI_DISCORD_PAIR_CHANNEL"], process.env["DORI_DISCORD_WATCH_CHANNELS"]].flatMap((v) => (v ?? "").split(/[\s,]+/)).filter(Boolean),
};
const [command = "", ...rest] = process.argv.slice(2);
const options = {
  title: { type: "string" }, brief: { type: "string" }, done: { type: "string" }, thread: { type: "string" },
  model: { type: "string" }, cwd: { type: "string" }, pane: { type: "string" }, evidence: { type: "string", multiple: true },
  reason: { type: "string", multiple: true }, note: { type: "string" }, write: { type: "boolean" }, loop: { type: "string" },
  to: { type: "string" }, text: { type: "string" }, edit: { type: "string" }, status: { type: "string" }, "no-typing": { type: "boolean" }, ping: { type: "string" },
  option: { type: "string", multiple: true }, meaning: { type: "string", multiple: true }, "release-ask": { type: "boolean" }, "not-release": { type: "boolean" }, session: { type: "string" }, tmux: { type: "string" }, open: { type: "boolean" },
  from: { type: "string" }, first: { type: "string" }, "open-card": { type: "boolean" },
  "done-weak-ok": { type: "boolean" }, tag: { type: "string", multiple: true }, lane: { type: "string" }, date: { type: "string" }, post: { type: "boolean" },
  pull: { type: "boolean" }, push: { type: "boolean" }, "dry-run": { type: "boolean" }, help: { type: "boolean" }, "use-gpu": { type: "boolean" },
  template: { type: "boolean" },
  goal: { type: "string" }, kind: { type: "string" }, result: { type: "string" },
  minutes: { type: "string" },
  summary: { type: "string" }, file: { type: "string", multiple: true }, all: { type: "boolean" }, send: { type: "boolean" },
  state: { type: "string" }, "text-file": { type: "string" },
  force: { type: "boolean" }, thinking: { type: "string" },
  answer: { type: "string" }, repo: { type: "string", multiple: true }, until: { type: "string" },
  static: { type: "boolean" }, dir: { type: "string", multiple: true }, "no-thread": { type: "string" }, "why-new": { type: "string" },
  remote: { type: "string" }, url: { type: "string" }, by: { type: "string" }, "history-ok": { type: "string", multiple: true }, clock: { type: "string" },
  rule: { type: "string" }, outcome: { type: "string" }, lesson: { type: "string", multiple: true }, global: { type: "boolean" },
  job: { type: "string" }, in: { type: "string", multiple: true }, out: { type: "string" }, rl: { type: "boolean" }, mem: { type: "string" }, "mem-per-worker": { type: "string" }, items: { type: "string" }, want: { type: "string" }, sync: { type: "string", multiple: true }, env: { type: "string", multiple: true }, tools: { type: "string", multiple: true }, back: { type: "string", multiple: true }, caller: { type: "string" }, "helpers-only": { type: "boolean" }, local: { type: "boolean" }, on: { type: "string" }, "not-on": { type: "string" }, except: { type: "string", multiple: true },
  reply: { type: "string" }, again: { type: "boolean" }, "stale-again": { type: "boolean" }, channel: { type: "string" }, "reply-to": { type: "string" }, posted: { type: "string" }, "post-summary": { type: "boolean" }, "rollover-outcome": { type: "string" }, "rollover-unresolved": { type: "boolean" },
  step: { type: "string" }, "remote-effect": { type: "string", multiple: true }, size: { type: "string" },
  "wall-minutes": { type: "string" }, "token-limit": { type: "string" }, "cost-limit": { type: "string" }, "activity-path": { type: "string", multiple: true },
  "delete-branch": { type: "boolean" }, "no-test": { type: "string" }, "install-task": { type: "boolean" }, only: { type: "string", multiple: true }, log: { type: "string" }, priority: { type: "string" }, ask: { type: "string" }, "read-only": { type: "boolean" }, "owner-link": { type: "string" }, hash: { type: "string" }, question: { type: "string" },
  source: { type: "string" }, days: { type: "string" }, json: { type: "boolean" }, "no-send": { type: "boolean" }, fixed: { type: "boolean" }, "ack-promise": { type: "boolean" }, "if-changed": { type: "string" },
  changes: { type: "string" }, revision: { type: "string" }, draft: { type: "string" },
  account: { type: "string" }, via: { type: "string" },
} as const;
const flags = parseArgs({ args: rest, allowPositionals: true, strict: false, options });
if (command === "--help" || flags.values.help) {
  console.log(command === "--help" ? USAGE : helpFor(command));
  process.exit(0);
}
// strict:false gives a value flag left without its value the boolean true (a repeatable one holds true among its
// values): refused here, before any command runs and so before any request or file write (reviews of #439). A flag is let
// through only for the commands that check it bare themselves before any side effect: telegram's --thread/--edit id
// check, send's --ping and --file and thread reply/wait/done's --file refusals, the loop commands' --loop, and the
// launch, adopt, backlog add and ask flags whose bare value is the empty value their own validation refuses (backlog
// add has no empty --why-new check, so a bare one is refused here).
const sub = flags.positionals[0];
const checksBare: Readonly<Record<string, readonly string[]>> = {
  send: sub === "telegram" ? ["thread", "edit", "ping", "file"] : ["ping", "file"],
  thread: sub === "reply" || sub === "wait" || sub === "done" ? ["file"] : [],
  launch: ["thread", "no-thread", "why-new"],
  adopt: ["thread"],
  backlog: sub === "add" ? ["thread", "no-thread", "ask"] : [],
  ask: ["thread", "channel", "reply-to"],
  inbound: ["loop"],
  freshness: ["loop"],
  guard: ["loop"],
  "dead-panes": ["loop"],
  heavy: rest.length === 1 && rest[0] === "--status" ? ["status"] : [], // https://github.com/sisyphuslabs/dori-superagent/pull/264
};
const ownCheck = new Set(Object.hasOwn(checksBare, command) ? checksBare[command] : []);
for (const [name, spec] of Object.entries(options)) {
  const value = flags.values[name];
  const bare = value === true || (Array.isArray(value) && value.includes(true));
  if (spec.type === "string" && bare && !ownCheck.has(name)) die(`--${name} needs a value`);
  // a switch given a value (--force=false) comes back as that string, which is truthy: the switch would be on
  // (upstream sisyphuslabs/dori-superagent#242)
  if (spec.type === "boolean" && typeof value === "string") die(`--${name} takes no value`);
}
const cli = makeCli(command, rest, flags, config, deps, discordToken, import.meta.path, import.meta.url, makeSignal());
const { cardDir, threadStatuses, ownDiscord, env } = makeDiscordDeps(cli);

const commands: Readonly<Record<string, Command>> = {
  ...lanesCommands,
  ...laneStateCommands,
  ...reviewCommands,
  ...opsCommands,
  ...freshnessCommands,
  ...heavyCommands,
  ...stateGitCommands,
  ...backlogCommands,
  ...messengerCommands,
  ...inboundCommands,
  ...cardsCommands,
  ...threadCommands,
  ...journalCommands,
  ...memoryCommands,
  ...imageCommands,
};
const handler = Object.hasOwn(commands, command) ? commands[command] : undefined;

try {
  // the command names (the core's ones too), or one command's usage blocks: helpFor as --help, a core command's from
  // the core (upstream https://github.com/sisyphuslabs/dori-superagent/pull/354)
  if (command === "catalog") {
    const name = flags.positionals[0];
    if (!name) console.log([...new Set([...Object.keys(commands), "catalog", ...CORE_COMMANDS])].sort().join("\n"));
    else if (CORE_COMMANDS.has(name)) {
      const core = coreCli(process.env, import.meta.path);
      process.exit(core ? await toCore(core, [name, "--help"]) : die(`CORE_MISSING dori ${name} is a core command; set DORI_CORE_CLI to the core's src/cli.ts`, 2));
    } else console.log(Object.hasOwn(commands, name) || name === "catalog" ? helpFor(name) : die("unknown command"));
  } else if (handler) await handler(cli);
  else {
    console.log(USAGE);
    process.exit(command ? 1 : 0);
  }
} catch (e) {
  if (e instanceof HeavyAdmissionError) die(e.message); // https://github.com/sisyphuslabs/dori-superagent/pull/264
  if (e instanceof LeadError || e instanceof LaunchError || e instanceof UnsafeMessageError || e instanceof MessengerError || e instanceof TranscriptionError || e instanceof QuestionError || e instanceof ThreadRefError || e instanceof LaneStateError || e instanceof ModelCheckError || e instanceof ModelTemplateError || e instanceof GateRefusal || e instanceof HeavyJobError || e instanceof CheckpointError || e instanceof LessonError || e instanceof WorklogError || e instanceof ReportError || e instanceof TokenFileError) die(e.message);
  throw e;
}
