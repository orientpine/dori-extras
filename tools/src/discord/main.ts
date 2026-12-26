#!/usr/bin/env bun
import { createReadStream, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { resolveInDori } from "../cards/settle.ts";
import { handoffFromEnv, isShadow } from "../inbox/contract.ts";
import { listen } from "./listener.ts";
import { DiscordIntake } from "./message.ts";
import type { DiscordMessage, IntakeConfig } from "./message.ts";
import { DiscordRest } from "./rest.ts";
import { DiscordState, isId } from "./state.ts";

const warn = (event: string) => console.error(`discord: ${event}`);

function requiredId(name: string): string {
  const value = process.env[name]?.trim();
  if (!isId(value)) throw new Error(`set ${name} to a Discord ID`);
  return value;
}

function idList(name: string): string[] {
  const ids = (process.env[name] ?? "").split(/[\s,]+/).filter(Boolean);
  if (!ids.every(isId)) throw new Error(`invalid ${name}`);
  return ids;
}

function mentionSettings(): Pick<IntakeConfig, "callNames" | "mentionRoleIds"> {
  const file = process.env.DORI_CONFIG ?? join(homedir(), ".dori", "config.json");
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(file, "utf8")); }
  catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT" && !process.env.DORI_CONFIG) return {};
    throw new Error("invalid DORI_CONFIG (Discord settings unavailable)");
  }
  if (!raw || typeof raw !== "object" || !("discord" in raw) || !raw.discord || typeof raw.discord !== "object")
    return {};
  const words = raw.discord;
  const strings = (value: unknown): string[] => {
    if (value === undefined) return [];
    if (!Array.isArray(value) || !value.every(item => typeof item === "string"))
      throw new Error("invalid DORI_CONFIG (Discord settings must be string lists)");
    return value;
  };
  return {
    callNames: strings("callNames" in words ? words.callNames : undefined),
    mentionRoleIds: strings("mentionRoleIds" in words ? words.mentionRoleIds : undefined),
  };
}

function configuration(shadow: boolean): IntakeConfig {
  const ownerWebhook = process.env.DORI_DISCORD_OWNER_WEBHOOK?.trim() || undefined;
  if (ownerWebhook !== undefined && !isId(ownerWebhook)) throw new Error("invalid DORI_DISCORD_OWNER_WEBHOOK");
  const pairChannel = process.env.DORI_DISCORD_PAIR_CHANNEL?.trim() || undefined;
  if (pairChannel !== undefined && !isId(pairChannel)) throw new Error("invalid DORI_DISCORD_PAIR_CHANNEL");
  const pattern = process.env.DORI_DISCORD_WATCH_MATCH?.trim();
  let watchMatch: RegExp | undefined;
  try { if (pattern) watchMatch = new RegExp(pattern); }
  catch { throw new Error("invalid DORI_DISCORD_WATCH_MATCH"); }
  const state = process.env.DORI_TOOLS_STATE;
  if (!state) throw new Error("set DORI_TOOLS_STATE to a tool-owned directory");
  let transcribe: string[] | undefined;
  if (process.env.DORI_TRANSCRIBE_CMD) {
    let argv: unknown;
    try { argv = JSON.parse(process.env.DORI_TRANSCRIBE_CMD); }
    catch { throw new Error("DORI_TRANSCRIBE_CMD must be a JSON argv array"); }
    if (!Array.isArray(argv) || !argv.length || !argv[0] || !argv.every(arg => typeof arg === "string"))
      throw new Error("DORI_TRANSCRIBE_CMD must be a nonempty JSON argv array");
    transcribe = argv;
  }
  const guestPerMinute = Number(process.env.DORI_DISCORD_GUEST_PER_MIN?.trim() || "5");
  if (!Number.isSafeInteger(guestPerMinute) || guestPerMinute < 0) throw new Error("invalid DORI_DISCORD_GUEST_PER_MIN");
  return {
    guild: requiredId("DORI_DISCORD_GUILD"),
    channel: requiredId("DORI_DISCORD_CHANNEL"),
    owner: requiredId("DORI_DISCORD_OWNER"),
    ownerWebhook, stateDir: resolve(state), transcribe,
    ownerWebhookChannels: idList("DORI_DISCORD_OWNER_WEBHOOK_CHANNELS"),
    pairChannel, pairBots: idList("DORI_DISCORD_PAIR_BOT"),
    watchChannels: idList("DORI_DISCORD_WATCH_CHANNELS"),
    watchBots: idList("DORI_DISCORD_WATCH_BOTS"),
    watchMatch,
    ...mentionSettings(),
    guestGuilds: idList("DORI_DISCORD_GUEST_GUILDS"),
    guestPerMinute,
    laneFile: process.env.DORI_TOOLS_LANE_THREADS,
    ownerLog: shadow ? undefined : process.env.DORI_TOOLS_OWNER_LOG?.trim() || undefined,
    downloads: !shadow || process.env.DORI_TOOLS_SHADOW_DOWNLOADS === "1",
    autoUnEye: process.env.DORI_DISCORD_AUTO_UNEYE !== "0",
  };
}

async function replay(file: string, intake: DiscordIntake): Promise<void> {
  const stream = createReadStream(file, { encoding: "utf8" });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  let number = 0;
  try {
    for await (const line of lines) {
      number++;
      if (!line.trim()) continue;
      try {
        const message: DiscordMessage = JSON.parse(line);
        await intake.receive(message, "rest");
      } catch {
        throw new Error(`replay failed at line ${number} (check message, metadata access and handoff)`);
      }
    }
  } finally {
    lines.close();
    stream.destroy();
  }
}

async function main(args: readonly string[]): Promise<void> {
  const [command, file] = args;
  if (!(command === "run" && args.length === 1) && !(command === "replay" && file && args.length === 2))
    throw new Error("usage: bun src/discord/main.ts run | replay <file.jsonl>");
  const shadow = isShadow();
  if (command === "replay" && !shadow) throw new Error("replay requires DORI_TOOLS_SHADOW");
  const token = process.env.DORI_DISCORD_TOKEN ?? "";
  if (command === "run" && !token) throw new Error("set DORI_DISCORD_TOKEN");
  const config = configuration(shadow);
  const handoff = handoffFromEnv();
  const stop = new AbortController();
  const rest = new DiscordRest({ token, shadow, signal: stop.signal });
  using state = new DiscordState(config.stateDir, shadow);
  const deps = { config, rest, state, handoff, warn };
  const intake = new DiscordIntake(deps);
  if (command === "replay") {
    await replay(file, intake);
    return;
  }

  const abort = () => stop.abort();
  process.once("SIGINT", abort);
  process.once("SIGTERM", abort);
  try {
    await listen({ ...deps, intake, token, shadow, settle: resolveInDori(), signal: stop.signal });
  } finally {
    process.removeListener("SIGINT", abort);
    process.removeListener("SIGTERM", abort);
  }
}

if (import.meta.main) await main(process.argv.slice(2)).catch(error => {
  // Operational transport errors can contain URLs or credentials; don't dump their objects or stacks.
  if (error instanceof Error && (error.message.startsWith("set ") ||
      /^(usage:|replay |invalid DORI_|DORI_TRANSCRIBE_CMD |Discord gateway )/.test(error.message))) warn(error.message);
  else warn("receiver failed (check state directory, replay file and configuration)");
  process.exitCode = 1;
});
