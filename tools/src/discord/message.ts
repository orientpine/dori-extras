import { formatOwnerMessage } from "../inbox/contract.ts";
import type { Handoff } from "../inbox/contract.ts";
import { DiscordHttpError, ShadowWrite } from "./rest.ts";
import type { DiscordRest } from "./rest.ts";
import { isId, newer, readLaneThreads } from "./state.ts";
import type { DiscordState } from "./state.ts";
import { isAudio, readMedia } from "./media.ts";
import { messageLinks, scopedLine, WATCH_MATCH } from "./scoped.ts";

export type DiscordMessage = {
  readonly id: string;
  readonly channel_id: string;
  readonly guild_id?: string;
  readonly author: { readonly id: string; readonly bot?: boolean };
  readonly webhook_id?: string;
  readonly timestamp: string;
  readonly content?: string;
  readonly type?: number;
  readonly flags?: number;
  readonly attachments?: readonly Attachment[];
  readonly mentions?: readonly { readonly id: string }[];
  readonly mention_roles?: readonly string[];
  readonly message_reference?: { readonly message_id?: string; readonly channel_id?: string; readonly type?: number };
  readonly referenced_message?: { readonly author?: { readonly id: string } } | null;
};

export type Attachment = {
  readonly filename: string;
  readonly url: string;
  readonly content_type?: string;
};

export type Channel = {
  readonly id: string;
  readonly type: number;
  readonly guild_id?: string;
  readonly parent_id?: string | null;
};

export const isThread = (channel: Channel): boolean => [10, 11, 12].includes(channel.type);

export type IntakeConfig = {
  readonly guild: string;
  readonly channel: string;
  readonly owner: string;
  readonly ownerWebhook?: string;
  readonly ownerWebhookChannels?: readonly string[];
  readonly pairChannel?: string;
  readonly pairBots?: readonly string[];
  readonly watchChannels?: readonly string[];
  readonly watchBots?: readonly string[];
  readonly watchMatch?: RegExp;
  readonly mentionRoleIds?: readonly string[];
  readonly callNames?: readonly string[];
  readonly laneFile?: string;
  readonly stateDir: string;
  readonly downloads: boolean;
  readonly transcribe?: readonly string[];
  readonly autoUnEye: boolean;
};

type IntakeDeps = {
  readonly config: IntakeConfig;
  readonly rest: DiscordRest;
  readonly state: DiscordState;
  readonly handoff: Handoff;
  readonly warn: (event: string) => void;
};

export class DiscordIntake {
  private self: string | undefined;
  private roles: Promise<readonly string[]> | undefined;
  private readonly channels = new Map<string, Channel>();
  private readonly pending = new Map<string, Promise<void>>();

  constructor(private readonly deps: IntakeDeps) {}

  ready(self: string): void {
    this.self = self;
    this.roles = undefined;
    this.channels.clear();
  }

  remember(channel: Channel): void {
    if (isId(channel.id)) this.channels.set(channel.id, channel);
  }

  async channel(id: string): Promise<Channel> {
    const known = this.channels.get(id);
    if (known) return known;
    const info = await this.deps.rest.get<Channel>(`/channels/${id}`);
    this.remember(info);
    return info;
  }

  private async identity(): Promise<string> {
    if (!this.self) {
      const user = await this.deps.rest.get<{ id: string }>("/users/@me");
      if (!isId(user.id)) throw new Error("Invalid Discord bot identity");
      this.self = user.id;
    }
    return this.self;
  }

  private memberRoles(bot: string): Promise<readonly string[]> {
    const { config, warn } = this.deps;
    this.roles ??= this.deps.rest.get<{ roles?: string[] }>(`/guilds/${config.guild}/members/${bot}`)
      .then(member => member.roles ?? []).catch(error => {
        this.roles = undefined;
        warn("Discord bot member roles unavailable");
        throw error;
      });
    return this.roles;
  }

  private addressed(message: DiscordMessage, roles: readonly string[]): boolean {
    return Boolean(message.mentions?.some(user => user.id === this.self) ||
      message.mention_roles?.some(role => roles.includes(role) || this.deps.config.mentionRoleIds?.includes(role)));
  }

  private async pairCalled(message: DiscordMessage, transcript: string | undefined): Promise<boolean | undefined> {
    const { callNames } = this.deps.config;
    if (!callNames?.length) return;
    const bot = await this.identity();
    const roles = await this.memberRoles(bot).catch(() => undefined);
    const text = `${message.content ?? ""}\n${transcript ?? ""}`.toLowerCase();
    if (this.addressed(message, roles ?? []) || message.referenced_message?.author?.id === bot ||
        callNames.some(name => name.trim() && text.includes(name.trim().toLowerCase()))) return true;
    if (roles && !(message.attachments?.some(isAudio) && !transcript?.trim())) return false;
  }

  receive(message: DiscordMessage, source: "gateway" | "rest"): Promise<void> {
    if (!isId(message?.id) || !isId(message?.channel_id) || !isId(message?.author?.id))
      return Promise.reject(new Error("Invalid Discord message identifiers"));
    const key = message.channel_id;
    const next = (this.pending.get(key) ?? Promise.resolve()).catch(() => {
      // The failed caller owns reporting/retry; it must not poison the channel's queue.
    }).then(() => this.process(message, source)).finally(() => {
      if (this.pending.get(key) === next) this.pending.delete(key);
    });
    this.pending.set(key, next);
    return next;
  }

  private async process(message: DiscordMessage, source: "gateway" | "rest"): Promise<void> {
    const { config, state, handoff } = this.deps;
    const channelId = message.channel_id;
    if (message.author.id === this.self) {
      if (config.autoUnEye) await this.sweep(message);
      return;
    }
    if (state.hasSeen(message.id) || (message.guild_id && message.guild_id !== config.guild)) return;
    const fromPairBot = channelId === config.pairChannel && config.pairBots?.includes(message.author.id);
    const fromWatch = config.watchChannels?.includes(channelId) && config.watchBots?.includes(message.author.id) &&
      (config.watchMatch ?? WATCH_MATCH).test(message.content ?? "");
    const guildHook = message.webhook_id && (message.guild_id === config.guild || source === "rest");
    const webhook = guildHook && message.webhook_id === config.ownerWebhook &&
      (channelId === config.channel || config.ownerWebhookChannels?.includes(channelId));
    const unknownRecording = guildHook && channelId === config.channel &&
      !config.ownerWebhook && message.attachments?.some(isAudio);
    const owner = !message.webhook_id && !message.author.bot && message.author.id === config.owner;
    if (!webhook && !unknownRecording && !fromPairBot && !fromWatch && !owner) return;
    // Replays may lack READY; resolve identity before treating an allowlisted bot as a peer.
    if (!webhook && (fromPairBot || fromWatch) && message.author.id === await this.identity()) return;

    let channel = channelId;
    let thread: string | undefined;
    const scope = channelId === config.channel ? "channel" : "dm";
    let routed: Parameters<typeof scopedLine>[1] | undefined = unknownRecording ? "unknown-webhook" : undefined;
    if (channelId !== config.channel && (source === "rest" || (!webhook && message.guild_id))) {
      // REST messages omit guild_id, including messages from guild channels.
      const info = source === "rest" || (channelId !== config.pairChannel && !fromWatch)
        ? await this.channel(channelId) : undefined;
      if (info && info.guild_id !== config.guild && info.type !== 1) return;
      if (!webhook && info?.type !== 1) {
        if (channelId === config.pairChannel) routed = fromPairBot ? "pair-bot" : "pair";
        else if (fromWatch) routed = "watch";
        else {
          if (info && isThread(info)) {
            thread = channelId;
            channel = info.parent_id ?? channelId;
          }
          if (!(thread && channel === config.channel)) {
            const openedAt = thread ? readLaneThreads(config.laneFile).get(thread) : undefined;
            if (openedAt !== undefined) {
              if (!(Date.parse(message.timestamp) >= openedAt)) return;
            } else {
              const bot = await this.identity();
              const roles = message.mention_roles?.length ? await this.memberRoles(bot).catch(() => []) : [];
              if (this.addressed(message, roles)) routed = "mention";
              else if (message.referenced_message?.author?.id !== bot) return;
              // Preserve the replacement's existing owner reply-to-bot handoff.
            }
          }
        }
      }
    }
    if (!routed && !owner && !webhook) routed = thread ? "thread" : scope;

    // Discover this channel before attempting delivery so reconnect can recover a failed handoff.
    state.watch(channelId);
    // Fork rows already carry attachment URLs; only fetch scoped media if we can transcribe it.
    const media = !routed || (config.transcribe && message.attachments?.some(isAudio))
      ? await readMedia(message, this.deps) : { paths: [] };
    const reference = message.message_reference;
    const replyTo = (message.type === undefined || message.type === 19) && reference?.type !== 1 &&
      isId(reference?.message_id) ? reference.message_id : undefined;
    const called = routed === "pair" ? await this.pairCalled(message, media.transcript) : undefined;
    await handoff(routed ? scopedLine(message, routed, { guild: config.guild, transcript: media.transcript, called }) : formatOwnerMessage({
      source: "discord", channel, thread, id: message.id,
      text: media.transcript ?? message.content ?? "",
      via: media.transcript ? "voice" : webhook ? "owner-webhook" : undefined,
      attachments: media.paths, replyTo,
    }), "discord");
    if (called === false) state.recordPairUncalled(message.id);
    if (routed === "pair-bot") {
      const reply = message.message_reference?.message_id;
      state.recordPairAnswers([
        ...(isId(reply) ? [reply] : []),
        ...messageLinks(message.content ?? "").filter(([ch]) => ch === channelId).map(([, id]) => id),
      ]);
    }
    state.markSeen(message.id);
    if (routed !== "pair-bot" && routed !== "watch") await this.react(channelId, message.id, "PUT");
    if (routed === "pair-bot" || called === false) await this.reconcilePairEyes();
  }

  async reconcilePairEyes(): Promise<void> {
    const { config, state } = this.deps;
    const channel = config.pairChannel;
    if (channel && config.autoUnEye && config.callNames?.length) {
      for (const id of state.answeredEyes(channel)) await this.react(channel, id, "DELETE");
    }
  }

  private async sweep(message: DiscordMessage): Promise<void> {
    const { state } = this.deps;
    const channel = message.channel_id;
    const targets = new Map(state.eyes(channel).filter(id => newer(message.id, id)).map(id => [id, channel]));
    const ref = message.message_reference;
    if (isId(ref?.message_id) && !targets.has(ref.message_id))
      targets.set(ref.message_id, state.eyeChannel(ref.message_id) ?? (isId(ref.channel_id) ? ref.channel_id : channel));
    for (const [ch, id] of messageLinks(message.content ?? "")) {
      if (!targets.has(id) && state.eyeChannel(id) === ch) targets.set(id, ch);
    }
    for (const [id, ch] of targets) await this.react(ch, id, "DELETE");
  }

  private async react(channel: string, id: string, method: "PUT" | "DELETE"): Promise<void> {
    const { rest, state, warn } = this.deps;
    try {
      await rest.request(method, `/channels/${channel}/messages/${id}/reactions/${encodeURIComponent("👀")}/@me`);
    } catch (error) {
      if (error instanceof ShadowWrite) return;
      if (!(method === "DELETE" && error instanceof DiscordHttpError && error.status === 404)) {
        warn(`eyes ${method} failed for message ${id}`);
        return;
      }
    }
    if (method === "PUT") state.trackEyes(channel, id);
    else state.clearEyes(channel, id);
  }
}
