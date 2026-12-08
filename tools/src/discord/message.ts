import { formatOwnerMessage } from "../inbox/contract.ts";
import type { Handoff } from "../inbox/contract.ts";
import { DiscordHttpError, ShadowWrite } from "./rest.ts";
import type { DiscordRest } from "./rest.ts";
import { isId, newer, readLaneThreads } from "./state.ts";
import type { DiscordState } from "./state.ts";
import { readMedia } from "./media.ts";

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
  readonly message_reference?: { readonly message_id?: string; readonly type?: number };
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

  private async called(message: DiscordMessage): Promise<boolean> {
    if (!message.mentions?.length && !message.mention_roles?.length && !message.referenced_message?.author &&
        !/<@!?\d+>/.test(message.content ?? "")) return false;
    const bot = await this.identity();
    if (message.mentions?.some(user => user.id === bot) || message.referenced_message?.author?.id === bot ||
        message.content?.includes(`<@${bot}>`) || message.content?.includes(`<@!${bot}>`)) return true;
    if (!message.mention_roles?.length) return false;
    const { guild } = this.deps.config;
    this.roles ??= this.deps.rest.get<{ roles?: string[] }>(`/guilds/${guild}/members/${bot}`)
      .then(member => member.roles ?? []).catch(error => { this.roles = undefined; throw error; });
    const roles = await this.roles;
    return message.mention_roles.some(role => roles.includes(role));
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
    if (!message.webhook_id && message.author.id === this.self) {
      if (config.autoUnEye) {
        for (const id of state.eyes(channelId)) {
          if (newer(message.id, id)) await this.react(channelId, id, "DELETE");
        }
      }
      return;
    }
    const webhook = Boolean(message.webhook_id);
    if (webhook ? message.webhook_id !== config.ownerWebhook || channelId !== config.channel :
        message.author.bot || message.author.id !== config.owner) return;
    if (state.hasSeen(message.id) || (message.guild_id && message.guild_id !== config.guild)) return;

    let channel = channelId;
    let thread: string | undefined;
    if (channelId !== config.channel && (source === "rest" || message.guild_id)) {
      // REST messages omit guild_id, including messages from guild channels.
      const info = await this.channel(channelId);
      if (info.guild_id !== config.guild && info.type !== 1) return;
      if (isThread(info)) {
        thread = channelId;
        channel = info.parent_id ?? channelId;
      }
      if (info.type !== 1 && !(thread && channel === config.channel)) {
        const openedAt = thread ? readLaneThreads(config.laneFile).get(thread) : undefined;
        if (openedAt !== undefined) {
          if (!(Date.parse(message.timestamp) >= openedAt)) return;
        } else if (!(await this.called(message))) return;
      }
    }

    // Discover this channel before attempting delivery so reconnect can recover a failed handoff.
    state.watch(channelId);
    const media = await readMedia(message, this.deps);
    const reference = message.message_reference;
    const replyTo = (message.type === undefined || message.type === 19) && reference?.type !== 1 &&
      isId(reference?.message_id) ? reference.message_id : undefined;
    await handoff(formatOwnerMessage({
      source: "discord", channel, thread, id: message.id,
      text: media.transcript ?? message.content ?? "",
      via: media.transcript ? "voice" : webhook ? "owner-webhook" : undefined,
      attachments: media.paths, replyTo,
    }), "discord");
    state.markSeen(message.id);
    await this.react(channelId, message.id, "PUT");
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
