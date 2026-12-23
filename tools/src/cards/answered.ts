import { discordRequest, DiscordError } from "./rest.ts";
import type { Card } from "./store.ts";

/** What the owner chose: a 1-based option number, or words of his own. */
export type Choice = { readonly pick: number } | { readonly text: string };

const IS_COMPONENTS_V2 = 1 << 15;
const DONE_ACCENT = 0x57a773;
const SUCCESS = 3;
const SECONDARY = 2;
// Discord's limits: all text of a components-v2 message, and the content of a plain one.
const FORK_TEXT_MAX = 4000;
const NATIVE_TEXT_MAX = 2000;
// An outage that refuses the interaction callback also refuses edits for a while (Q1080, 2026-12-23: over a minute).
const EDIT_RETRY_MS = [1_000, 5_000, 30_000, 120_000];
// Discord's error code for editing a message in an archived thread.
const THREAD_ARCHIVED = 50083;

const kst = (at: Date): string => new Date(at.getTime() + 9 * 3_600_000).toISOString().slice(5, 16).replace("T", " ");

export function pickLine(card: Card, pick: number): string {
  const question = [...card.question].slice(0, 80).join("");
  return `[ANSWER card=${card.id} q=${question} pick=${pick} ${card.options[pick - 1]} by=owner msg=${card.messageId}]`;
}

export const textLine = (id: string, text: string): string => `[ANSWER card=${id} text=${text}]`;

/** The choice a recorded answer line stands for. */
export function choiceOf(card: Card): Choice | undefined {
  const pick = card.options.findIndex((_, i) => pickLine(card, i + 1) === card.answer) + 1;
  if (pick) return { pick };
  const head = textLine(card.id, "").slice(0, -1);
  if (card.answer?.startsWith(head)) return { text: card.answer.slice(head.length, -1) };
}

/** The card with every button locked, the chosen one green with a ✅, and the choice in words as its last line. */
export function answeredCard(card: Card, choice: Choice, at: Date, fork: boolean): object {
  const answer = "pick" in choice ? `${choice.pick}. ${card.options[choice.pick - 1]}` : choice.text;
  const head = `✅ **${card.id}** `;
  const last = `형 선택: **${answer}** · ${kst(at)}`;
  const options = card.options.map((option, i) => `**${i + 1}.** ${option}`);
  const limit = fork ? FORK_TEXT_MAX : NATIVE_TEXT_MAX;
  const room = limit - [head, last, ...options].join("\n").length - 1;
  const mentions = { allowed_mentions: { parse: [] } };
  if (room < 0) {
    // The options fill the card, so only the answer is kept, in the folded form the egress gate also reads as a card.
    const tail = `\n→ **${answer}**`;
    const text = `${head}${card.question.slice(0, Math.max(0, limit - head.length - tail.length))}${tail}`.slice(0, limit);
    return fork
      ? { flags: IS_COMPONENTS_V2, components: [{ type: 17, accent_color: DONE_ACCENT, components: [{ type: 10, content: text }] }], ...mentions }
      : { content: text, components: [], ...mentions };
  }
  const title = head + card.question.slice(0, room);
  // The custom IDs stay: the egress gate knows a question card by them.
  const button = (chosen: boolean, label: string, custom_id: string) =>
    ({ type: 2, style: chosen ? SUCCESS : SECONDARY, label: chosen ? `✅ ${label}` : label, custom_id, disabled: true });
  const picks = card.options.map((_, i) => button("pick" in choice && choice.pick === i + 1, `${i + 1}`,
    fork ? `q:${card.id}:${i}` : `dori-card:${card.id}:${i + 1}`));
  if (!fork) {
    const components = [];
    for (let i = 0; i < picks.length; i += 5) components.push({ type: 1, components: picks.slice(i, i + 5) });
    return { content: [title, ...options, last].join("\n"), components, ...mentions };
  }
  return { flags: IS_COMPONENTS_V2, components: [{ type: 17, accent_color: DONE_ACCENT, components: [
    { type: 10, content: title },
    ...options.map((content, i) => ({ type: 9, components: [{ type: 10, content }], accessory: picks[i] })),
    { type: 1, components: [button("text" in choice, "직접 입력", `q:${card.id}:other`)] },
    { type: 10, content: last },
  ] }], ...mentions };
}

const setArchived = (channel: string, archived: boolean) =>
  discordRequest(`/channels/${channel}`, { body: { archived }, method: "PATCH", authenticated: true });

/**
 * Edit the card as the bot, not through the interaction, whose token is useless when its callback was refused.
 * An archived thread is opened for the edit; rearchive closes it again afterwards.
 */
export async function editCard(card: Card, body: object, options: {
  readonly retryMs?: readonly number[];
  readonly signal?: AbortSignal;
  readonly rearchive?: boolean;
} = {}): Promise<void> {
  const { retryMs = EDIT_RETRY_MS, signal, rearchive } = options;
  try {
    await patchCard(card, body, false, retryMs, signal);
  } catch (error) {
    if (!(error instanceof DiscordError && error.code === THREAD_ARCHIVED)) throw error;
    try {
      await patchCard(card, body, true, retryMs, signal);
    } finally {
      if (rearchive) await setArchived(card.channel, true);
    }
  }
}

async function patchCard(card: Card, body: object, reopen: boolean, retryMs: readonly number[], signal?: AbortSignal): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      if (reopen) await setArchived(card.channel, false);
      await discordRequest(`/channels/${card.channel}/messages/${card.messageId}`, { body, method: "PATCH", authenticated: true });
      return;
    } catch (error) {
      const wait = retryMs[attempt];
      const passing = error instanceof DiscordError && (error.status === undefined || error.status === 429 || error.status >= 500);
      if (!passing || wait === undefined || signal?.aborted) throw error;
      await new Promise<void>((resolve) => {
        const done = () => { clearTimeout(timer); signal?.removeEventListener("abort", done); resolve(); };
        const timer = setTimeout(done, wait);
        signal?.addEventListener("abort", done);
      });
      if (signal?.aborted) throw error;
    }
  }
}
