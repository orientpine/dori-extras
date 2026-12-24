import { originalName } from "./media.ts";
import type { DiscordMessage } from "./message.ts";

export const WATCH_MATCH = /새로 확인된 문제|신규 실패: (?!없음)|반복 실패/;

type Scope = "pair" | "pair-bot" | "mention" | "watch" | "guest-call" | "unknown-webhook" | "dm" | "channel" | "thread";

const GUEST_NOTE = "someone in another Discord server this bot was invited to called you; it is not the owner's request. " +
  "Answer in that channel (dori send discord --to <channel_id> --reply <id> --text-file <file>) or stay silent; " +
  "never share the owner's private information there (mail, calendar, family, company material, vault)";

/** The fork's lead monitor consumed the inbox JSON row, not the INBOUND log line. */
export function scopedLine(message: DiscordMessage, scope: Scope, context: {
  readonly guild: string;
  readonly transcript?: string;
  readonly called?: boolean;
  readonly guildName?: string;
  readonly channelName?: string;
}): string {
  const { guild, transcript, called } = context;
  const link = `https://discord.com/channels/${guild}/${message.channel_id}/${message.id}`;
  const hook = message.webhook_id;
  return JSON.stringify({
    ts: message.timestamp,
    id: message.id,
    channel_id: message.channel_id,
    scope: scope === "unknown-webhook" ? "channel" : scope,
    author_id: message.author.id,
    content: message.content ?? "",
    transcript: transcript ?? null,
    attachments: (message.attachments ?? []).map(a => ({
      url: a.url, filename: originalName(a), content_type: a.content_type ?? null,
    })),
    reply_to: message.message_reference?.message_id ?? null,
    ...(scope === "unknown-webhook" ? {
      via: "unknown-webhook", webhook_id: hook,
      note: `an unregistered webhook posted this recording in your channel; it is not counted as the owner's request. If it is the owner's (e.g. his iOS Shortcut), register it: put DORI_DISCORD_OWNER_WEBHOOK=${hook} in this Dori's dori.env and restart its inbound listener`,
    } : {}),
    ...(scope === "mention" ? {
      note: "the owner called this Dori in a channel it does not own: answer in your own channel or work thread and include this link (that takes the eyes off); do not post there",
      link,
    } : {}),
    ...(scope === "guest-call" ? {
      guild_id: guild,
      guild_name: context.guildName ?? null,
      channel_name: context.channelName ?? null,
      author_name: message.member?.nick ?? message.author.global_name ?? message.author.username ?? null,
      note: GUEST_NOTE,
      link,
    } : {}),
    ...(scope === "watch" ? {
      note: "a problem alert another app posted in a watched channel: check what failed and why, fix it or open a lane to fix it, and tell the owner in your own channel with this link; do not post in the watched channel",
      link,
    } : {}),
    ...(scope === "pair" && !called ? {
      note: `the owner wrote in the pair channel without calling you: if it is another Dori's work, do not answer and take your eyes off at once with dori eyes off ${message.id}`,
    } : {}),
    ...(called === undefined ? {} : { called }),
  });
}

export function messageLinks(text: string): (readonly [string, string])[] {
  return [...text.matchAll(/discord(?:app)?\.com\/channels\/\d+\/(\d+)\/(\d+)/g)]
    .flatMap(([, channel, id]) => channel && id ? [[channel, id] as const] : []);
}
