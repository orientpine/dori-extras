import { handoffFromEnv, type Handoff } from "../inbox/contract.ts";
import { discordRequest } from "./rest.ts";
import { cardIdPattern, readCard, saveCard } from "./store.ts";

export { findCardIdByMessage } from "./store.ts";

/** A Discord gateway INTERACTION_CREATE payload (the fields cards read). */
export type Interaction = { readonly id: string; readonly token: string; readonly type: number; readonly data?: { readonly custom_id?: string }; readonly member?: { readonly user?: { readonly id: string } }; readonly user?: { readonly id: string }; readonly message?: { readonly id: string; readonly channel_id: string } };

export type CardDeps = { readonly handoff: Handoff; readonly shadow: boolean; readonly owner: string };

const button = new RegExp(`^dori-card:(${cardIdPattern}):([1-9])$`);

// One intake process owns a state directory; text replies and button events can overlap in that process.
const answering = new Set<string>();

function respond(ev: Interaction, body: object): Promise<Response> {
  return discordRequest(`/interactions/${encodeURIComponent(ev.id)}/${encodeURIComponent(ev.token)}/callback`, {
    body, authenticated: false,
  });
}

async function accept(
  record: NonNullable<ReturnType<typeof readCard>>,
  answer: { readonly line: string; readonly handoff: Handoff; readonly update?: () => Promise<Response> },
): Promise<boolean> {
  if (record.card.answer !== undefined || answering.has(record.path)) return false;
  answering.add(record.path);
  try {
    await answer.update?.();
    saveCard({ ...record.card, answer: answer.line }, record.path);
    await answer.handoff(answer.line, "discord");
    return true;
  } finally {
    answering.delete(record.path);
  }
}

/** Called by src/discord for every INTERACTION_CREATE; returns true when it was a card button this tool owns. */
export async function handleInteraction(ev: Interaction, deps: CardDeps): Promise<boolean> {
  if (ev.type !== 3 || !ev.message) return false;
  const match = button.exec(ev.data?.custom_id ?? "");
  if (!match) return false;
  const [, id, pick] = match;
  const record = readCard(id);
  if (!record) return false;
  const { card } = record;
  if (card.messageId !== ev.message.id || card.channel !== ev.message.channel_id) return false;
  const label = card.options[Number(pick) - 1];
  if (label === undefined) return false;

  if ((ev.member?.user?.id ?? ev.user?.id) !== deps.owner) {
    if (!deps.shadow) {
      await respond(ev, { type: 4, data: { content: "Only the owner can answer this card.", flags: 64 } });
    }
    return true;
  }

  const question = [...card.question].slice(0, 80).join("");
  const line = `[ANSWER card=${id} q=${question} pick=${pick} ${label} by=owner msg=${card.messageId}]`;
  await accept(record, {
    line, handoff: deps.handoff,
    update: deps.shadow ? undefined : () => respond(ev, {
      type: 7,
      data: {
        content: `✅ **${id}** ${card.question}\n→ **${pick}. ${label}**`,
        components: [], allowed_mentions: { parse: [] },
      },
    }),
  });
  return true;
}

/** Intake must verify the owner and resolve the replied-to message before calling this. */
export async function answerFromText(cardId: string, text: string): Promise<boolean> {
  const value = text.trim();
  const record = value ? readCard(cardId) : undefined;
  if (!record) return false;
  return accept(record, {
    line: `[ANSWER card=${cardId} text=${value}]`, handoff: (line, from) => handoffFromEnv()(line, from),
  });
}
