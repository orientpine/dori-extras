// When a Discord gateway client connects again: dori inbound discord (discord-listener.ts) and dori-tools' intake
// (tools/src/discord/gateway.ts) both ask here. A dropped connection comes back as fast as before, 1 s doubled up to
// 10 s. Two things are slowed, because more tries cannot help and Discord counts them:
// - a refusal (REFUSED: bad token, an intent that is off). The process used to end and its unit started it again 5 s
//   later, 17,280 times a day. Now it stays up and tries again after 5 min, doubled up to 1 h, so it comes back by
//   itself when the refusal was Discord's own trouble or the setting was put right.
// - connections that keep failing after they identified. Discord allows 1,000 identifies a day and then resets the
//   token; past IDENTIFIES_PER_HOUR in the last hour the next one waits IDENTIFY_WAIT_MS.

// Discord's close codes marked "Reconnect: false": 4004 bad token, 4010-4012 shard and API version, 4013/4014 intents
const REFUSED = new Set([4004, 4010, 4011, 4012, 4013, 4014]);
// Short cap: a dead network fails each try at once, so a long wait only delays READY after the link is back.
const MAX_BACKOFF_MS = 10_000;
const REFUSED_WAIT_MS = 5 * 60_000;
const REFUSED_WAIT_MAX_MS = 60 * 60_000;
const HOUR_MS = 60 * 60_000;
const IDENTIFIES_PER_HOUR = 20;
const IDENTIFY_WAIT_MS = 5 * 60_000;

// note: set on the first refusal only, for the lead: what happened and what makes it work again
export type Reconnect = { readonly waitMs: number; readonly refused: boolean; readonly note?: string };

const refusedNote = (code: number): string => {
  const [why, fix] = code === 4004
    ? ["it does not accept the bot token", "Put a working token in DORI_DISCORD_TOKEN and restart the listener"]
    : code === 4013 || code === 4014
      ? ["an intent this bot asks for is off", "Turn on Message Content Intent for the bot in Discord's Developer Portal; no restart is needed"]
      : ["it does not accept how this listener connects", "Update the listener"];
  return `Discord refuses this bot's connection (close ${code}): ${why}. No Discord message or button press arrives until it is fixed. ${fix}. It also tries again by itself, in 5 minutes and then less often, at least once an hour.`;
};

export class DiscordReconnect {
  private backoff = 1_000;
  private refusals = 0;
  private identifies: number[] = [];
  constructor(private readonly now: () => number) {}

  identified(): void {
    this.identifies.push(this.now());
  }

  ready(): void {
    this.backoff = 1_000;
    this.refusals = 0;
  }

  closed(code: number): Reconnect {
    if (REFUSED.has(code)) {
      const waitMs = Math.min(REFUSED_WAIT_MS * 2 ** this.refusals++, REFUSED_WAIT_MAX_MS);
      return { waitMs, refused: true, ...(this.refusals === 1 ? { note: refusedNote(code) } : {}) };
    }
    const since = this.now() - HOUR_MS;
    this.identifies = this.identifies.filter((at) => at > since);
    const waitMs = this.identifies.length >= IDENTIFIES_PER_HOUR ? IDENTIFY_WAIT_MS : this.backoff;
    this.backoff = Math.min(this.backoff * 2, MAX_BACKOFF_MS);
    return { waitMs, refused: false };
  }
}
