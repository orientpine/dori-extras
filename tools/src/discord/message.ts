import { appendFileSync, chmodSync } from "node:fs";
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
  readonly author: { readonly id: string; readonly bot?: boolean; readonly username?: string; readonly global_name?: string | null };
  readonly member?: { readonly nick?: string | null };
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
  readonly owner_id?: string | null;
  readonly name?: string;
};

export const isThread = (channel: Channel): boolean => [10, 11, 12].includes(channel.type);

/** A call name at the start of a word ("짱돌아" counts, "내짱돌" and "xZzangDori" do not). */
const calledByName = (text: string, name: string): boolean => {
  const word = name.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return Boolean(word) && new RegExp(`(?:^|[^\\p{L}\\p{N}])${word}`, "iu").test(text);
};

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
  /** Other servers whose calls reach the lead; empty or unset ignores every other server (the bot may be public). */
  readonly guestGuilds?: readonly string[];
  /** Calls handed over per guest server per rolling minute; 0 ignores them. */
  readonly guestPerMinute?: number;
  readonly laneFile?: string;
  /** Bots (besides this one) whose posts in a configured-guild thread make the owner's posts there addressed to us. */
  readonly threadBots?: readonly string[];
  /** Optional 0600 JSONL file: one `{id, ts, channel_id, author_id, content}` row per owner message handed off. */
  readonly ownerLog?: string;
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
  private readonly roles = new Map<string, Promise<readonly string[]>>();
  private readonly guilds = new Map<string, string>();
  private readonly guestCalls = new Map<string, number[]>();
  private readonly channels = new Map<string, Channel>();
  private readonly botThreads = new Set<string>();
  private readonly pending = new Map<string, Promise<void>>();

  constructor(private readonly deps: IntakeDeps) {}

  ready(self: string): void {
    this.self = self;
    this.roles.clear();
    this.guilds.clear();
    this.channels.clear();
  }

  remember(channel: Channel): void {
    if (isId(channel.id)) this.channels.set(channel.id, channel);
  }

  /**
   * True if this bot or a listed thread bot opened the thread, wrote the message it hangs off (e.g. a card), or posted
   * among its latest 100 messages. Only matches are cached, so a bot that posts later is still found.
   * A lookup the bot may not make (400 on a forum parent, 403, 404) counts as no match; other failures (rate limit,
   * auth, 5xx, network) reject for the caller to log, leaving the post unseen.
   */
  private async botThread(thread: Channel, self: string): Promise<boolean> {
    if (this.botThreads.has(thread.id)) return true;
    const bots = new Set([self, ...this.deps.config.threadBots ?? []]);
    const unseen = (error: unknown) => {
      if (error instanceof DiscordHttpError && [400, 403, 404].includes(error.status)) return undefined;
      throw error;
    };
    const { rest } = this.deps;
    const found = Boolean((thread.owner_id && bots.has(thread.owner_id)) ||
      (thread.parent_id && bots.has((await rest.get<DiscordMessage>(
        `/channels/${thread.parent_id}/messages/${thread.id}`).catch(unseen))?.author.id ?? "")) ||
      (await rest.get<DiscordMessage[]>(`/channels/${thread.id}/messages?limit=100`).catch(unseen))
        ?.some(post => bots.has(post.author.id)));
    if (found) this.botThreads.add(thread.id);
    return found;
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

  private memberRoles(bot: string, guild = this.deps.config.guild): Promise<readonly string[]> {
    let roles = this.roles.get(guild);
    if (!roles) {
      roles = this.deps.rest.get<{ roles?: string[] }>(`/guilds/${guild}/members/${bot}`)
        .then(member => member.roles ?? []).catch(error => {
          this.roles.delete(guild);
          this.deps.warn("Discord bot member roles unavailable");
          throw error;
        });
      this.roles.set(guild, roles);
    }
    return roles;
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
    if (state.hasSeen(message.id)) return;
    if (message.guild_id && message.guild_id !== config.guild) return this.guest(message, message.guild_id);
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
              if (!(Date.parse(message.timestamp) >= openedAt)) {
                this.deps.warn(`owner message ${message.id} in lane thread ${channelId} not handed over (older than the lane)`);
                return;
              }
            } else {
              const bot = await this.identity();
              const roles = message.mention_roles?.length ? await this.memberRoles(bot).catch(() => []) : [];
              if (this.addressed(message, roles)) routed = "mention";
              // A reply to the bot or a post in a bot's thread (cards included) is a plain owner message.
              else if (message.referenced_message?.author?.id !== bot && !(info && thread && await this.botThread(info, bot))) {
                this.deps.warn(`owner message ${message.id} in channel ${channelId} not handed over (no lane or bot thread, mention or reply to the bot)`);
                return;
              }
            }
          }
        }
      }
    }
    if (!routed && !owner && !webhook) routed = thread ? "thread" : scope;

    // Discover this channel before attempting delivery so reconnect can recover a failed handoff.
    state.watch(channelId);
    // The eyes say "received" at once, as the fork listener did: before media, transcription and the handoff, which
    // can wait (a slow transcript, a lead that is restarting). A failed handoff keeps them; the retry scan delivers it.
    if (routed !== "pair-bot" && routed !== "watch") await this.react(channelId, message.id, "PUT");
    // Fork rows already carry attachment URLs; only fetch scoped media if we can transcribe it.
    const media = !routed || (config.transcribe && message.attachments?.some(isAudio))
      ? await readMedia(message, this.deps) : { paths: [] };
    const reference = message.message_reference;
    const replyTo = (message.type === undefined || message.type === 19) && reference?.type !== 1 &&
      isId(reference?.message_id) ? reference.message_id : undefined;
    const called = routed === "pair" ? await this.pairCalled(message, media.transcript) : undefined;
    const text = media.transcript ?? message.content ?? "";
    await handoff(routed ? scopedLine(message, routed, { guild: config.guild, transcript: media.transcript, called }) : formatOwnerMessage({
      source: "discord", channel, thread, id: message.id, text,
      via: media.transcript ? "voice" : webhook ? "owner-webhook" : undefined,
      attachments: media.paths, replyTo,
    }), "discord");
    if (owner && !routed && config.ownerLog) this.logOwner(config.ownerLog, message, text);
    if (called === false) state.recordPairUncalled(message.id);
    if (routed === "pair-bot") {
      const reply = message.message_reference?.message_id;
      state.recordPairAnswers([
        ...(isId(reply) ? [reply] : []),
        ...messageLinks(message.content ?? "").filter(([ch]) => ch === channelId).map(([, id]) => id),
      ]);
    }
    state.markSeen(message.id);
    if (routed === "pair-bot" || called === false) await this.reconcilePairEyes();
  }

  /** A person in another server the bot was invited to called it: the lead may answer there; never an owner request. */
  private async guest(message: DiscordMessage, guild: string): Promise<void> {
    const { config, state, handoff, warn } = this.deps;
    const limit = config.guestPerMinute ?? 0;
    if (!limit || !config.guestGuilds?.includes(guild) || message.webhook_id || message.author.bot) return;
    const bot = await this.identity();
    const roles = message.mention_roles?.length ? await this.memberRoles(bot, guild).catch(() => []) : [];
    const text = message.content ?? "";
    if (!this.addressed(message, roles) && message.referenced_message?.author?.id !== bot &&
        !config.callNames?.some(name => calledByName(text, name))) return;
    // Calls in different channels run concurrently: check and reserve the slot in the shared array before any await.
    const now = Date.now();
    let recent = this.guestCalls.get(guild);
    if (!recent) this.guestCalls.set(guild, recent = []);
    while (recent.length && now - (recent[0] ?? now) >= 60_000) recent.shift();
    if (recent.length >= limit) {
      state.markSeen(message.id);
      warn(`guest call limit (${limit}/min) reached; message ${message.id} in guild ${guild} not handed over`);
      return;
    }
    recent.push(now);
    try {
      await handoff(scopedLine(message, "guest-call", { guild, ...await this.guestNames(guild, message.channel_id) }), "discord");
    } catch {
      // Guest channels are never backfilled, so a retry cannot happen: free the slot and report the loss once.
      const slot = recent.indexOf(now);
      if (slot >= 0) recent.splice(slot, 1);
      warn(`guest call ${message.id} in guild ${guild} could not be handed over and is not retried`);
      return;
    }
    state.markSeen(message.id);
    await this.react(message.channel_id, message.id, "PUT");
  }

  private async guestNames(guild: string, channel: string): Promise<{ guildName?: string; channelName?: string }> {
    const { rest, warn } = this.deps;
    const guildName = this.guilds.get(guild) ?? await rest.get<{ name?: string }>(`/guilds/${guild}`).then(info => {
      this.guilds.set(guild, info.name ?? "");
      return info.name;
    }, () => warn(`guest server name unavailable for guild ${guild}`));
    const channelName = await this.channel(channel).then(info => info.name,
      () => warn(`guest channel name unavailable for channel ${channel}`));
    return { guildName: guildName || undefined, channelName: channelName ?? undefined };
  }

  /** Best effort after the handoff: a failed append must not block or repeat the owner's delivery. */
  private logOwner(file: string, message: DiscordMessage, content: string): void {
    const row = { id: message.id, ts: message.timestamp, channel_id: message.channel_id, author_id: message.author.id, content };
    try {
      appendFileSync(file, `${JSON.stringify(row)}\n`, { mode: 0o600 });
      chmodSync(file, 0o600); // the create mode does not tighten a file that already existed
    } catch (error) {
      const code = error instanceof Error && "code" in error ? ` (${String(error.code)})` : "";
      this.deps.warn(`owner log append failed for message ${message.id}${code}`);
    }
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
