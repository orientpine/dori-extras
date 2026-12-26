import { handoffFromEnv, isShadow, type Handoff } from "../inbox/contract.ts";
import { answeredCard, editCard, pickLine, textLine, type Choice } from "./answered.ts";
import { discordRequest } from "./rest.ts";
import type { Settle } from "./settle.ts";
import { CardError, cardIdPattern, forkIdPattern, readCard, readForkCard, saveCard } from "./store.ts";

export { findCardIdByMessage } from "./store.ts";

/** A Discord gateway INTERACTION_CREATE payload (the fields cards read). */
export type Interaction = { readonly id: string; readonly application_id?: string; readonly token: string; readonly type: number; readonly data?: { readonly custom_id?: string; readonly components?: readonly unknown[] }; readonly member?: { readonly user?: { readonly id: string } }; readonly user?: { readonly id: string }; readonly message?: { readonly id: string; readonly channel_id: string }; readonly channel?: { readonly id: string; readonly type: number } };

export type CardDeps = {
  readonly handoff: Handoff;
  readonly shadow: boolean;
  readonly owner: string;
  readonly callbackStatus?: (status: number) => void;
  readonly settle?: Settle;
  /** Waits between tries of the answered card's edit, and the signal that ends them. */
  readonly editRetryMs?: readonly number[];
  readonly signal?: AbortSignal;
};

const button = new RegExp(`^dori-card:(${cardIdPattern}):([1-9]|other)$`);
const nativeModal = new RegExp(`^dori-card:(${cardIdPattern})$`);
const forkButton = new RegExp(`^q:(${forkIdPattern}):([0-8]|other)$`);
const forkModal = new RegExp(`^m:(${forkIdPattern})$`);
// One intake process owns a state directory; text replies and button events can overlap in that process.
const answering = new Set<string>();

class AnswerError extends Error {
  constructor(stage: string, cause: unknown) {
    super(`${stage}: ${cardFailure(cause)}`, { cause });
  }
}

async function respond(ev: Interaction, body: object, deps: CardDeps): Promise<void> {
  if (!deps.shadow) {
    await discordRequest(`/interactions/${encodeURIComponent(ev.id)}/${encodeURIComponent(ev.token)}/callback`, {
      body, authenticated: false, onStatus: deps.callbackStatus,
    });
  }
}

async function accept(
  record: NonNullable<ReturnType<typeof readCard>>,
  answer: {
    readonly line: string;
    readonly at: Date;
    readonly handoff: Handoff;
    readonly ack?: () => Promise<void>;
    readonly update?: () => Promise<void>;
    readonly settle?: () => Promise<void>;
  },
): Promise<boolean> {
  if (record.card.answer !== undefined || answering.has(record.path)) return false;
  answering.add(record.path);
  try {
    const ackFailure = await answer.ack?.().then(() => undefined, (cause: unknown) =>
      new AnswerError("interaction ACK failed", cause));
    try {
      saveCard({ ...record.card, answer: answer.line, answeredAt: answer.at.toISOString() }, record.path);
    } catch (cause) {
      throw new AnswerError("answer receipt write failed", cause);
    }
    // Keep the receipt if send fails: the upstream inbox may already contain the
    // answer, so retrying automatically could deliver it twice.
    let status: string;
    try {
      status = await answer.handoff(answer.line, "discord");
    } catch (cause) {
      throw new AnswerError("answer handoff failed", cause);
    }
    if (status === "HELD") throw new CardError("answer handoff held for review");
    // A refused callback leaves the card open on screen, so the edit is due all the more.
    try {
      await answer.update?.();
    } catch (cause) {
      throw new AnswerError("Discord answer edit failed", cause);
    }
    // After the edit: dori reads from the card on Discord that the owner answered it.
    try {
      await answer.settle?.();
    } catch (cause) {
      throw new AnswerError("answered card stays open in dori", cause);
    }
    if (ackFailure) throw ackFailure;
    return true;
  } finally {
    answering.delete(record.path);
  }
}

/** Only forward diagnostic text from known, content-free error forms. */
export function cardFailure(error: unknown): string {
  if (!(error instanceof Error)) return "NonError: unknown card failure";
  if (error instanceof AnswerError) return `AnswerError: ${error.message}`;
  const name = error instanceof CardError ? "CardError" :
    error instanceof SyntaxError ? "SyntaxError" : error instanceof TypeError ? "TypeError" : "Error";
  const code = "code" in error && typeof error.code === "string" &&
    /^(EACCES|EPERM|ENOSPC|ENOENT|ENOTDIR|EISDIR|EROFS|EIO|EEXIST|EMFILE|ENFILE)$/.test(error.code) ? error.code : undefined;
  const safe = /^(?:Discord request failed(?: \(HTTP \d{3}\))?|fork questions\.json contains invalid JSON|set DORI_TOOLS_STATE|missing interaction application ID|dori resolve exited \d+|answer handoff held for review)$/;
  // Upstream send errors include stderr; retain only the exit code.
  const exit = /^send lead exited \d+(?=:)/.exec(error.message)?.[0];
  return `${name}: ${code ?? exit ?? (safe.test(error.message) ? error.message : "unknown card failure")}`;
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

function interactionAnswer(ev: Interaction, deps: CardDeps, record: NonNullable<ReturnType<typeof readCard>>, choice: Choice, fork: boolean) {
  const at = new Date();
  return {
    at,
    handoff: deps.handoff,
    settle: async () => {
      if (fork && !deps.shadow) await deps.settle?.(record.card.id, "pick" in choice ? record.card.options[choice.pick - 1]! : choice.text);
    },
    ack: () => respond(ev, ev.message ? { type: 6 } : { type: 5, data: { flags: 64 } }, deps),
    update: async () => {
      if (deps.shadow) return;
      await editCard(record.card, answeredCard(record.card, choice, at, fork), { retryMs: deps.editRetryMs, signal: deps.signal });
      if (ev.message) return;
      if (!ev.application_id) throw new CardError("missing interaction application ID");
      await discordRequest(
        `/webhooks/${encodeURIComponent(ev.application_id)}/${encodeURIComponent(ev.token)}/messages/@original`,
        { body: { content: "Answer received." }, method: "PATCH", authenticated: false },
      );
    },
  };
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
    await respond(ev, notice("An answer has already been recorded or this card is no longer available."), deps);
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
      line: textLine(id, value), ...interactionAnswer(ev, deps, record, { text: value }, fork),
    });
    return true;
  }
  const pick = Number(choice) + (fork ? 1 : 0);
  if (card.options[pick - 1] === undefined) {
    await respond(ev, notice("This option is no longer available."), deps);
    return true;
  }
  await accept(record, {
    line: pickLine(card, pick), ...interactionAnswer(ev, deps, record, { pick }, fork),
  });
  return true;
}

/** Intake must verify the owner and resolve the replied-to message before calling this. */
export async function answerFromText(cardId: string, text: string): Promise<boolean> {
  const value = text.trim();
  if (!value) return false;
  const native = readCard(cardId);
  const record = native ?? readForkCard(cardId);
  if (!record) return false;
  const at = new Date();
  return accept(record, {
    line: textLine(cardId, value), at, handoff: (line, from) => handoffFromEnv()(line, from),
    update: async () => {
      if (!isShadow()) await editCard(record.card, answeredCard(record.card, { text: value }, at, !native));
    },
  });
}
