import { DiscordHttpError, ShadowWrite } from "./rest.ts";
import type { DiscordRest } from "./rest.ts";
import { isThread } from "./message.ts";
import type { Channel, DiscordIntake, DiscordMessage, IntakeConfig } from "./message.ts";
import { isId, newer, openedSnowflake, readLaneThreads } from "./state.ts";
import type { DiscordState } from "./state.ts";

type HistoryDeps = {
  readonly config: IntakeConfig;
  readonly rest: DiscordRest;
  readonly state: DiscordState;
  readonly intake: DiscordIntake;
  readonly warn: (event: string) => void;
};

/** Scans every known channel from its cursor; false when a channel's scan failed (cursor kept) or the scan stopped. */
export async function backfill(deps: HistoryDeps): Promise<boolean> {
  const { config, rest, state, intake, warn } = deps;
  let complete = true;
  const lanes = readLaneThreads(config.laneFile);
  const cursors = new Map(state.channels().map(row => [row.channel, row.cursor]));
  cursors.set(config.channel, cursors.get(config.channel) ?? null);
  try {
    const active = await rest.get<{ threads: Channel[] }>(`/guilds/${config.guild}/threads/active`);
    for (const thread of active.threads) {
      intake.remember({ ...thread, guild_id: config.guild });
      if (isId(thread.id) && thread.parent_id === config.channel && !cursors.has(thread.id)) cursors.set(thread.id, null);
    }
  } catch {
    warn("active thread discovery failed");
  }
  try {
    const dm = await rest.request("POST", "/users/@me/channels", { recipient_id: config.owner });
    const channel: Channel = await dm.json();
    intake.remember(channel);
    if (isId(channel.id) && !cursors.has(channel.id)) cursors.set(channel.id, null);
  } catch (error) {
    if (!(error instanceof ShadowWrite)) warn("owner DM discovery failed");
  }
  for (const id of lanes.keys()) if (!cursors.has(id)) cursors.set(id, null);
  const additionalChannels = new Set([
    ...(config.ownerWebhook ? config.ownerWebhookChannels ?? [] : []),
    ...(config.pairChannel ? [config.pairChannel] : []),
    ...(config.watchBots?.length ? config.watchChannels ?? [] : []),
  ]);
  for (const id of additionalChannels) if (!cursors.has(id)) cursors.set(id, null);

  for (const [id, saved] of cursors) {
    if (rest.aborted) return false;
    try {
      const info = id === config.channel ? undefined : await intake.channel(id);
      if (info && info.type !== 1 && info.guild_id !== config.guild) continue;
      if (saved === null && additionalChannels.has(id) && id !== config.channel) {
        const [latest] = await rest.get<DiscordMessage[]>(`/channels/${id}/messages?limit=1`);
        if (latest && (latest.channel_id !== id || !isId(latest.id))) throw new Error("Invalid Discord history baseline");
        state.checkpoint(id, latest?.id ?? "0");
        continue;
      }
      const openedAt = info && isThread(info) && info.parent_id !== config.channel ? lanes.get(id) : undefined;
      const floor = openedAt === undefined ? "0" : openedSnowflake(openedAt);
      const after = saved && newer(saved, floor) ? saved : floor;
      const messages = await historySince(rest, id, after);
      for (const message of messages) {
        if (message.channel_id !== id || !isId(message.id)) throw new Error("Invalid Discord history page");
        await intake.receive(message, "rest");
      }
      state.checkpoint(id, messages.at(-1)?.id ?? after);
    } catch (error) {
      if (rest.aborted) return false;
      if (error instanceof DiscordHttpError && [403, 404].includes(error.status)) continue;
      warn(`history scan failed for channel ${id}; cursor retained`);
      complete = false;
    }
  }
  return complete;
}

async function historySince(rest: DiscordRest, channel: string, after: string): Promise<DiscordMessage[]> {
  const path = `/channels/${channel}/messages` as const;
  const initial = await rest.get<DiscordMessage[]>(`${path}?after=${after}&limit=100`);
  let messages = initial;
  if (initial.length === 100) {
    // Traverse backwards from the newest page so even an `after` response containing
    // the newest 100 cannot jump the cursor over an older gap.
    messages = [];
    let before: string | undefined;
    for (;;) {
      if (rest.aborted) throw new Error("stopping");
      const page: DiscordMessage[] = await rest.get<DiscordMessage[]>(
        `${path}?limit=100${before === undefined ? "" : `&before=${before}`}`,
      );
      const fresh = page.filter(message => newer(message.id, after));
      messages.push(...fresh);
      if (page.length < 100 || fresh.length < page.length) break;
      const oldest = page.reduce((min, message) => newer(min.id, message.id) ? message : min);
      if (before && !newer(before, oldest.id)) throw new Error("Discord history pagination did not advance");
      before = oldest.id;
    }
  }
  return messages.filter(message => newer(message.id, after))
    .sort((a, b) => newer(a.id, b.id) ? 1 : newer(b.id, a.id) ? -1 : 0);
}
