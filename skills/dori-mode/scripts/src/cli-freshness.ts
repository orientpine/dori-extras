import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { backlogTick } from "./backlog.ts";
import { makeAlertBridge } from "./alert-bridge.ts";
import { paneTranscriptHas } from "./panes.ts";
import { retryLaneTells } from "./lane-tells.ts";
import { freshnessTick } from "./freshness.ts";
import { realClock, run } from "./run.ts";
import { watchLog } from "./watch-log.ts";
import { closeDueFrozen } from "./frozen.ts";
import { openCardIds, QuestionStore } from "./messenger/discord-cards.ts";
import { archiveDoneThreads } from "./messenger/thread-archive.ts";
import type { Command } from "./cli-context.ts";
import { every } from "./cli-context.ts";
import { makeFreezeDeps } from "./cli-deps-frozen.ts";
import { makeDiscordDeps } from "./cli-deps-discord.ts";
import { makeBacklogDeps } from "./cli-deps-backlog.ts";

const freshnessCommand: Command = async (context) => {
  const { loopMinutes, config, deps, discordToken, sendSignal } = context;
  const freezeDeps = makeFreezeDeps(sendSignal);
  const { cardDir, ownDiscord } = makeDiscordDeps(context);
  const { backlogDeps } = makeBacklogDeps(context);
  const alertBridge = makeAlertBridge(config, run, (line) => {
    watchLog(config.watchLog, realClock, { source: "alert-bridge", line });
    console.log(line);
  });
  const minutes = loopMinutes();
  await every(minutes, async () => {
    await alertBridge();
    for (const a of await freshnessTick(deps, homedir())) console.log(`${a.kind.toUpperCase()} ${a.lane} ${a.detail}`);
    // a done thread that a post after its close opened again goes back to the archive once quiet (discord.autoArchiveMin)
    if (discordToken) {
      const statusFile = join(cardDir(), "thread-status.json");
      const store = new QuestionStore(cardDir());
      const archived = await Promise.resolve()
        .then(() =>
          archiveDoneThreads({
            dc: ownDiscord(discordToken),
            guild: process.env["DORI_DISCORD_GUILD"]?.trim() ?? "",
            channel: process.env["DORI_DISCORD_CHANNEL"]?.trim() ?? "",
            words: config.discord,
            afterMin: config.discord.autoArchiveMin,
            now: realClock.now,
            laneThreads: async () => new Set((await deps.registry.open()).flatMap((l) => (l.thread?.startsWith("discord:") ? [l.thread.slice("discord:".length)] : []))),
            standingThread: (id) => deps.standingThread?.(`discord:${id}`) === true,
            openCards: (t) => openCardIds(store, t),
            pendingStatus: (t) => existsSync(statusFile) && t in (JSON.parse(readFileSync(statusFile, "utf8")) as Record<string, unknown>),
          }),
        )
        .catch((e: unknown) => [`THREAD_AUTO_ARCHIVE_WARN ${(e instanceof Error ? e.message : String(e)).replace(/\s+/g, " ").slice(0, 200)}`]);
      for (const line of archived) console.log(line);
    }
    // a lane a lead handover could not tell (told=no) is told once a turn runs there, or the lead hears of it
    for (const line of await retryLaneTells({ run, clock: realClock, config, registry: deps.registry, delivered: (pane, text, since) => paneTranscriptHas(run, config.sessionsDir, pane, text, since) })) {
      watchLog(config.watchLog, realClock, { source: "handover", line });
      console.log(line);
    }
    // a frozen old lead is closed handover.frozenCloseH hours after its handover
    for (const line of await closeDueFrozen(freezeDeps, config.stateDir, Date.now())) {
      watchLog(config.watchLog, realClock, { source: "handover", line });
      console.log(line);
    }
    // the backlog pass (dori backlog), on a Dori that turned it on: every tick, with a sweep every backlog.everyMin minutes
    if (config.backlog.enabled) {
      for (const line of await backlogTick(backlogDeps()).catch((e: unknown) => [`BACKLOG_WARN ${(e instanceof Error ? e.message : String(e)).replace(/\s+/g, " ").slice(0, 200)}`])) {
        watchLog(config.watchLog, realClock, { source: "backlog", line });
        console.log(line);
      }
    }
  });
  return;
};

export const freshnessCommands: Readonly<Record<string, Command>> = {
  "freshness": freshnessCommand,
};
