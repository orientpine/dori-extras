import { parseArgs } from "node:util";
import { isShadow } from "../inbox/contract.ts";
import { discordRequest } from "./rest.ts";
import { refold } from "./refold.ts";
import { CardError, prepareCardStore, saveCard } from "./store.ts";

const usage = "bun src/cards/main.ts ask --channel <id> --question <text> --option <label> ... [--recommended <n>]\n" +
  "bun src/cards/main.ts refold --since <ISO time> [--id <card>]... [--apply]";

function guildId(value: unknown): string | undefined {
  if (value && typeof value === "object" && "guild_id" in value &&
      typeof value.guild_id === "string" && /^\d+$/.test(value.guild_id)) return value.guild_id;
}

export async function runCards(args: readonly string[]): Promise<string> {
  if (args.length === 1 && args[0] === "--help") return usage;
  if (args[0] === "refold") {
    const { values } = parseArgs({ args: args.slice(1), options: {
      since: { type: "string" }, id: { type: "string", multiple: true }, apply: { type: "boolean", default: false },
    } });
    const since = new Date(values.since ?? "");
    if (Number.isNaN(since.getTime())) throw new CardError(usage);
    if (values.apply && isShadow()) throw new CardError("refold refuses to edit in shadow mode");
    return refold(since, values.apply, values.id);
  }
  if (args[0] !== "ask") throw new CardError(usage);
  if (isShadow()) throw new CardError("ask refuses to post in shadow mode");
  const { values } = parseArgs({
    args: args.slice(1),
    options: {
      channel: { type: "string" },
      question: { type: "string" },
      option: { type: "string", multiple: true },
      recommended: { type: "string" },
    },
  });
  const channel = values.channel;
  const question = values.question?.trim();
  const options = values.option?.map((option) => option.trim()) ?? [];
  const recommended = Number(values.recommended ?? "1");
  if (!channel || !/^\d+$/.test(channel) || !question) throw new CardError(usage);
  if (!options.length || options.length > 9 || options.some((option) => !option)) {
    throw new CardError("provide 1 to 9 nonempty --option values");
  }
  if (!/^[1-9]\d*$/.test(values.recommended ?? "1") || recommended > options.length) {
    throw new CardError("--recommended must be a 1-based option number");
  }

  const id = `Q-${crypto.randomUUID().replaceAll("-", "")}`;
  const content = [`**${id}** ${question}`, ...options.map((option, i) =>
    `${i + 1}. ${option}${i + 1 === recommended ? " (Recommended)" : ""}`)].join("\n");
  if (content.length > 2000) throw new CardError("the question and options are too long to show on one card");
  const buttons = options.map((_, i) => ({
    type: 2, style: i + 1 === recommended ? 1 : 2,
    label: i + 1 === recommended ? `${i + 1} (Recommended)` : `${i + 1}`,
    custom_id: `dori-card:${id}:${i + 1}`,
  }));
  const components = [];
  for (let i = 0; i < buttons.length; i += 5) {
    components.push({ type: 1, components: buttons.slice(i, i + 5) });
  }
  prepareCardStore();
  const response = await discordRequest(`/channels/${channel}/messages`, {
    body: { content, components, allowed_mentions: { parse: [] } }, authenticated: true,
  });
  const message: unknown = await response.json().catch(() => {
    throw new CardError("Discord returned an invalid message response");
  });
  if (!message || typeof message !== "object" || !("id" in message) ||
      typeof message.id !== "string" || !/^\d+$/.test(message.id)) {
    throw new CardError("Discord response did not include a message ID");
  }
  saveCard({ id, question, options, channel, messageId: message.id });
  // The REST message object can omit guild_id; the channel distinguishes guilds from DMs.
  const guild = guildId(message) ?? await discordRequest(`/channels/${channel}`, { authenticated: true })
    .then(async (response) => guildId(await response.json()))
    .catch(() => undefined);
  const link = `https://discord.com/channels/${guild ?? "@me"}/${channel}/${message.id}`;
  return `ASKED ${id} ${link}`;
}

if (import.meta.main) {
  try {
    console.log(await runCards(Bun.argv.slice(2)));
  } catch (error) {
    console.error(error instanceof CardError ? error.message : "cards: ask failed (check arguments and state directory)");
    process.exitCode = 1;
  }
}
