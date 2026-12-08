import { handoffFromEnv, type Handoff } from "../inbox/contract.ts";
import { discordRequest } from "./rest.ts";
import { cardIdPattern, forkIdPattern, readCard, readForkCard, saveCard } from "./store.ts";

export { findCardIdByMessage } from "./store.ts";

/** A Discord gateway INTERACTION_CREATE payload (the fields cards read). */
export type Interaction = { readonly id: string; readonly token: string; readonly type: number; readonly data?: { readonly custom_id?: string; readonly components?: readonly unknown[] }; readonly member?: { readonly user?: { readonly id: string } }; readonly user?: { readonly id: string }; readonly message?: { readonly id: string; readonly channel_id: string } };

export type CardDeps = { readonly handoff: Handoff; readonly shadow: boolean; readonly owner: string };

const button = new RegExp(`^dori-card:(${cardIdPattern}):([1-9])$`);
const forkButton = new RegExp(`^q:(${forkIdPattern}):([0-8]|other)$`);
const forkModal = new RegExp(`^m:(${forkIdPattern})$`);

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

function pickAnswer(card: NonNullable<ReturnType<typeof readCard>>["card"], pick: number, label: string): string {
  const question = [...card.question].slice(0, 80).join("");
  return `[ANSWER card=${card.id} q=${question} pick=${pick} ${label} by=owner msg=${card.messageId}]`;
}

function modalAnswer(components: readonly unknown[] = []): string {
  for (const input of components) {
    if (!input || typeof input !== "object") continue;
    if ("custom_id" in input && input.custom_id === "answer" && "value" in input &&
        typeof input.value === "string") return input.value.trim();
    const nested = "components" in input && Array.isArray(input.components) ? input.components :
      "component" in input ? [input.component] : [];
    const value = modalAnswer(nested);
    if (value) return value;
  }
  return "";
}

async function handleForkInteraction(ev: Interaction, deps: CardDeps): Promise<boolean> {
  const customId = ev.data?.custom_id ?? "";
  const match = ev.type === 3 ? forkButton.exec(customId) : ev.type === 5 ? forkModal.exec(customId) : null;
  if (!match || (ev.member?.user?.id ?? ev.user?.id) !== deps.owner) return false;
  const [, id, choice] = match;
  const record = readForkCard(id);
  if (!record || (ev.type === 3 && !ev.message) ||
      (ev.message && ev.message.id !== record.card.messageId)) return false;
  if (record.card.answer !== undefined || answering.has(record.path)) return true;

  const { card } = record;
  if (choice === "other") {
    if (!deps.shadow) {
      await respond(ev, { type: 9, data: {
        custom_id: `m:${id}`, title: "Other answer", components: [{ type: 1, components: [
          { type: 4, custom_id: "answer", style: 2, label: "Answer", required: true, max_length: 1000 },
        ] }],
      } });
    }
    return true;
  }
  if (ev.type === 5) {
    const value = modalAnswer(ev.data?.components);
    if (!value) return false;
    return accept(record, {
      line: `[ANSWER card=${id} text=${value}]`, handoff: deps.handoff,
      update: deps.shadow ? undefined : () => respond(ev, { type: 6 }),
    });
  }

  const index = Number(choice);
  const label = card.options[index];
  if (label === undefined) return false;
  const pick = index + 1;
  return accept(record, {
    line: pickAnswer(card, pick, label), handoff: deps.handoff,
    update: deps.shadow ? undefined : () => respond(ev, {
      type: 7,
      // Fork cards already use Components V2, so the replacement cannot use top-level content.
      data: { components: [{ type: 17, components: [{ type: 10,
        content: `✅ **${id}** ${card.question.slice(0, 2500)}\n→ **${pick}. ${label}**`,
      }] }], allowed_mentions: { parse: [] } },
    }),
  });
}

/** Called by src/discord for every INTERACTION_CREATE; returns true when a recorded card owns the event. */
export async function handleInteraction(ev: Interaction, deps: CardDeps): Promise<boolean> {
  const match = button.exec(ev.data?.custom_id ?? "");
  if (!match) return handleForkInteraction(ev, deps);
  if (ev.type !== 3 || !ev.message) return false;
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

  await accept(record, {
    line: pickAnswer(card, Number(pick), label), handoff: deps.handoff,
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
  const record = value ? readCard(cardId) ?? readForkCard(cardId) : undefined;
  if (!record) return false;
  return accept(record, {
    line: `[ANSWER card=${cardId} text=${value}]`, handoff: (line, from) => handoffFromEnv()(line, from),
  });
}
