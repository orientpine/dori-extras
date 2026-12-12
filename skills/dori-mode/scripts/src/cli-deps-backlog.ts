import { readFileSync } from "node:fs";
import { omoDefaultModel, resolveLeadModel } from "./lane-model.ts";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import { type FeedTodo, feedIntake, inboxReader, instanceOf, orderIntake, pairIntake, type TickDeps } from "./backlog.ts";
import { pairHandled } from "./backlog-pair.ts";
import { poolFree } from "./lead-limit.ts";
import { repliedTo } from "./send-dedupe.ts";
import { sampleHost } from "./host-guard.ts";
import { asStartFailure, laneStartText, launchLane } from "./launch.ts";
import { realClock, run } from "./run.ts";
import { canLaunch } from "./routing.ts";
import { postLaneStart } from "./messenger/discord-thread.ts";
import type { Cli } from "./cli-context.ts";
import { makeDiscordDeps } from "./cli-deps-discord.ts";
import { appendInboxRow, leadInboxPath } from "./inbox-append.ts";

export const makeBacklogDeps = (cli: Pick<Cli, "config" | "deps" | "discordToken">) => {
  const { config, deps, discordToken } = cli;
  // dori backlog: a pass starts an item through the same launch as dori launch and tells the lead in its inbox
  const { ownDiscord, idList } = makeDiscordDeps(cli);
  // one row for the lead in that inbox, its kind telling what it is (backlog-start, backlog-ask, ...)
  const backlogInbox = (kind: string, id: string, content: string): void => {
    appendInboxRow(leadInboxPath(config), { ts: new Date().toISOString(), id, kind, content });
  };
  // why a Discord message link is not the owner's word (his account or his registered webhook), or undefined when it is
  const ownerLinkProblem = async (url: string, maxAgeMs?: number): Promise<string | undefined> => {
    const m = /^https:\/\/(?:ptb\.|canary\.)?discord(?:app)?\.com\/channels\/\d+\/(\d+)\/(\d+)$/.exec(url.trim());
    if (!m) return `${url} is not a Discord message link`;
    if (!discordToken) return "DORI_DISCORD_TOKEN is not set, so the link cannot be read";
    const msg = await ownDiscord(discordToken).call<{ author?: { id?: string }; webhook_id?: string; timestamp?: string }>("GET", `/channels/${m[1]}/messages/${m[2]}`).catch((e: unknown) => (e instanceof Error ? e.message : String(e)));
    if (typeof msg === "string") return `the message could not be read (${msg.slice(0, 120)})`;
    const owner = process.env["DORI_DISCORD_OWNER"]?.trim() ?? "";
    const hook = process.env["DORI_DISCORD_OWNER_WEBHOOK"]?.trim() ?? "";
    if (!(owner && msg.author?.id === owner) && !(hook && msg.webhook_id === hook)) return "the message is not the owner's";
    if (maxAgeMs !== undefined && Date.now() - Date.parse(msg.timestamp ?? "") > maxAgeMs) return `the owner's message is older than ${Math.round(maxAgeMs / 3_600_000)} hours`;
    return undefined;
  };
  const backlogDeps = (): TickDeps => ({
    stateDir: config.stateDir,
    settings: config.backlog,
    now: realClock.now,
    lanes: () => deps.registry.list(),
    busy: async () => {
      const host = await sampleHost(run, config);
      return [...canLaunch(host, config.guard).reasons, ...(host.load1 > config.guard.loadOk ? [`load ${host.load1.toFixed(1)} > ${config.guard.loadOk}`] : [])];
    },
    launch: async (item, brief, key) => {
      const leadBrief = readFileSync(brief, "utf8");
      const input = { key, backlog: true, title: item.title, brief, done: item.done, thread: item.thread, noThread: item.noThread, whyNew: item.whyNew, cwd: item.cwd, tags: [...(item.tags ?? []), "backlog"], goal: item.goal };
      const r = await launchLane(deps, input, (line) => console.log(line)).catch((e: unknown) => {
        throw asStartFailure(e);
      });
      if (r.lane.thread.startsWith("discord:") && discordToken) {
        console.log(await Promise.resolve().then(() => postLaneStart(ownDiscord(discordToken), r.lane.thread, laneStartText(config.discord.laneStartText, r.lane, leadBrief))).catch((e: unknown) => `THREAD_START_FAILED ${r.lane.thread}: ${e instanceof Error ? e.message : String(e)}`));
      }
      return { pane: r.lane.pane ?? "?", startup: r.startup };
    },
    limited: async () => {
      // the provider a backlog lane will run on: a configured defaultModel's, else omo's settings.json default, else the
      // lead's (an approximation of omo's pick: a /model in the lead moves it); none known (an aoe lead records no model):
      // no quota to check, and launch needs no model, so the start goes on
      const chosen = config.defaultModel || omoDefaultModel(config) || (await resolveLeadModel(deps.run, config).catch(() => undefined));
      const provider = chosen?.split("/")[0] ?? "";
      return !provider || poolFree(config.sessionsDir, provider, Date.now()) ? undefined : `usage limit: no ${provider} account is free in omo's credential pool`;
    },
    host: { dir: config.backlog.hostDir, user: userInfo().username, instance: instanceOf(config.stateDir), max: config.backlog.hostMaxLanes },
    intake: async (sweep) => {
      // the #dori-pair posts and the owner's orders every tick, from where the last pass stopped reading the inbox (kept once
      // both took them)
      const inbox = inboxReader(config.stateDir, leadInboxPath(config));
      const orders = [
        ...pairIntake({ stateDir: config.stateDir, settings: config.backlog, rows: inbox.rows, now: realClock.now, pairBots: idList(process.env["DORI_DISCORD_PAIR_BOT"]), guild: process.env["DORI_DISCORD_GUILD"]?.trim() ?? "" }),
        ...orderIntake({ stateDir: config.stateDir, settings: config.backlog, rows: inbox.rows, now: realClock.now }),
      ];
      inbox.commit();
      if (!sweep || !config.backlog.feedCommand.length) return orders;
      const feed = async (): Promise<{ readonly todos: readonly FeedTodo[] } | { readonly why: string }> => {
        const r = await run(config.backlog.feedCommand.map((p) => p.replace(/^~(?=\/)/, homedir())), { timeoutMs: 120_000 });
        if (r.code !== 0) return { why: (r.err || r.out).trim().split("\n")[0]?.slice(0, 200) || `exit ${r.code}` };
        try {
          const v = JSON.parse(r.out) as unknown;
          const list = Array.isArray(v) ? v : (v as { todos?: unknown }).todos;
          return Array.isArray(list) ? { todos: list as FeedTodo[] } : { why: "the output is not a JSON list" };
        } catch {
          return { why: "the output is not JSON" };
        }
      };
      return [...orders, ...(await feedIntake({ stateDir: config.stateDir, settings: config.backlog, feed, now: realClock.now }))];
    },
    inbox: backlogInbox,
    handled: (item, lanes) => pairHandled(item, lanes, (message) => repliedTo(join(config.stateDir, "sent"), message)),
  });
  return { backlogInbox, backlogDeps, ownerLinkProblem };
};
