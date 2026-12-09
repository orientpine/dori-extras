import { handoffFromEnv, type Handoff } from "../inbox/contract.ts";
import { discordRequest } from "./rest.ts";
import { cardIdPattern, forkIdPattern, readCard, readForkCard, saveCard, type Card } from "./store.ts";

export { findCardIdByMessage } from "./store.ts";

/** A Discord gateway INTERACTION_CREATE payload (the fields cards read). */
export type Interaction = { readonly id: string; readonly token: string; readonly type: number; readonly data?: { readonly custom_id?: string; readonly components?: readonly unknown[] }; readonly member?: { readonly user?: { readonly id: string } }; readonly user?: { readonly id: string }; readonly message?: { readonly id: string; readonly channel_id: string } };

export type CardDeps = {
  readonly handoff: Handoff;
  readonly shadow: boolean;
  readonly owner: string;
  readonly callbackStatus?: (status: number) => void;
};

const button = new RegExp(`^dori-card:(${cardIdPattern}):([1-9]|other)$`);
const nativeModal = new RegExp(`^dori-card:(${cardIdPattern})$`);
const forkButton = new RegExp(`^q:(${forkIdPattern}):([0-8]|other)$`);
const forkModal = new RegExp(`^m:(${forkIdPattern})$`);
const IS_COMPONENTS_V2 = 1 << 15;

// One intake process owns a state directory; text replies and button events can overlap in that process.
const answering = new Set<string>();

async function respond(ev: Interaction, body: object, deps: CardDeps): Promise<void> {
  if (!deps.shadow) {
    await discordRequest(`/interactions/${encodeURIComponent(ev.id)}/${encodeURIComponent(ev.token)}/callback`, {
      body, authenticated: false, onStatus: deps.callbackStatus,
    });
  }
}

async function accept(
  record: NonNullable<ReturnType<typeof readCard>>,
  answer: { readonly line: string; readonly handoff: Handoff; readonly update?: () => Promise<void> },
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

function notice(content: string): object {
  return { type: 4, data: { content, flags: 64 } };
}

function fold(card: Card, answer: string, fork: boolean): object {
  const limit = fork ? 3000 : 2000;
  const head = `✅ **${card.id}** `;
  const tail = `\n→ **${answer}**`;
  const text = `${head}${card.question.slice(0, Math.max(0, limit - head.length - tail.length))}${tail}`.slice(0, limit);
  return { type: 7, data: {
    ...(fork ? {
      flags: IS_COMPONENTS_V2,
      components: [{ type: 17, components: [{ type: 10, content: text }] }],
    } : { content: text, components: [] }),
    allowed_mentions: { parse: [] },
  } };
}

/** Called for each INTERACTION_CREATE; unrelated IDs and copied components are not ours. */
export async function handleInteraction(ev: Interaction, deps: CardDeps): Promise<boolean> {
  if (ev.type !== 3 && ev.type !== 5) return false;
  const customId = ev.data?.custom_id ?? "";
  const native = (ev.type === 3 ? button : nativeModal).exec(customId);
  const fork = !native && Boolean(process.env.DORI_TOOLS_FORK_CARDS?.trim());
  const match = native ?? (fork ? (ev.type === 3 ? forkButton : forkModal).exec(customId) : null);
  if (!match) return false;
  const [, id, choice] = match;
  const record = fork ? readForkCard(id) : readCard(id);
  if (record && ev.message && (ev.message.id !== record.card.messageId ||
      (!fork && ev.message.channel_id !== record.card.channel))) return false;
  if ((ev.member?.user?.id ?? ev.user?.id) !== deps.owner) {
    await respond(ev, notice("Only the owner can answer this card."), deps);
    return true;
  }
  if (!record || record.card.answer !== undefined || answering.has(record.path)) {
    await respond(ev, notice("This card has already been answered or is no longer available."), deps);
    return true;
  }
  const { card } = record;
  if (ev.type === 3 && !ev.message) {
    await respond(ev, notice("This card is no longer available."), deps);
    return true;
  }
  if (choice === "other") {
    await respond(ev, { type: 9, data: {
      custom_id: fork ? `m:${id}` : `dori-card:${id}`, title: "Other answer",
      components: [{ type: 1, components: [
        { type: 4, custom_id: "answer", style: 2, label: "Answer", required: true, max_length: 1000 },
      ] }],
    } }, deps);
    return true;
  }
  if (ev.type === 5) {
    const value = modalAnswer(ev.data?.components);
    if (!value) {
      await respond(ev, notice("No answer was entered."), deps);
      return true;
    }
    await accept(record, {
      line: `[ANSWER card=${id} text=${value}]`, handoff: deps.handoff,
      // A modal submitted without a source message has nothing for a type 6/7 callback to update.
      update: () => respond(ev, ev.message ? fold(card, value, fork) : notice("Answer received."), deps),
    });
    return true;
  }
  const pick = Number(choice) + (fork ? 1 : 0);
  const label = card.options[pick - 1];
  if (label === undefined) {
    await respond(ev, notice("This option is no longer available."), deps);
    return true;
  }
  await accept(record, {
    line: pickAnswer(card, pick, label), handoff: deps.handoff,
    update: () => respond(ev, fold(card, `${pick}. ${label}`, fork), deps),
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
