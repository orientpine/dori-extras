import { handoffFromEnv, type Handoff } from "../inbox/contract.ts";
import { confirmForkPick, discordRequest } from "./rest.ts";
import { CardError, cardIdPattern, forkIdPattern, readCard, readForkCard, saveCard, type Card } from "./store.ts";

export { findCardIdByMessage } from "./store.ts";

/** A Discord gateway INTERACTION_CREATE payload (the fields cards read). */
export type Interaction = { readonly id: string; readonly application_id?: string; readonly token: string; readonly type: number; readonly data?: { readonly custom_id?: string; readonly components?: readonly unknown[] }; readonly member?: { readonly user?: { readonly id: string } }; readonly user?: { readonly id: string }; readonly message?: { readonly id: string; readonly channel_id: string } };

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
    readonly handoff: Handoff;
    readonly confirm?: () => Promise<void>;
    readonly ack?: () => Promise<void>;
    readonly update?: () => Promise<void>;
  },
): Promise<boolean> {
  if (record.card.answer !== undefined || answering.has(record.path)) return false;
  answering.add(record.path);
  try {
    // Gate confirmation is a prerequisite, unlike intake's best-effort Discord ACK.
    if (answer.confirm) {
      try {
        await answer.confirm();
      } catch (cause) {
        throw new AnswerError("fork pick gate confirmation failed", cause);
      }
    }
    const ackFailure = await answer.ack?.().then(() => undefined, (cause: unknown) =>
      new AnswerError("interaction ACK failed", cause));
    try {
      saveCard({ ...record.card, answer: answer.line }, record.path);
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
    if (ackFailure) throw ackFailure;
    try {
      await answer.update?.();
    } catch (cause) {
      throw new AnswerError("Discord answer edit failed", cause);
    }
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
  const safe = /^(?:Discord request failed(?: \(HTTP \d{3}\))?|Gate pick failed \(HTTP \d{3}\)|Gate pick unavailable|Invalid interaction id|fork questions\.json contains invalid JSON|set DORI_TOOLS_STATE|missing interaction application ID|answer handoff held for review)$/;
  // Upstream send errors include stderr; retain only the exit code.
  const exit = /^send lead exited \d+(?=:)/.exec(error.message)?.[0];
  return `${name}: ${code ?? exit ?? (safe.test(error.message) ? error.message : "unknown card failure")}`;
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
  return {
    ...(fork ? {
      flags: IS_COMPONENTS_V2,
      components: [{ type: 17, components: [{ type: 10, content: text }] }],
    } : { content: text, components: [] }),
    allowed_mentions: { parse: [] },
  };
}

function interactionAnswer(ev: Interaction, deps: CardDeps, body: object) {
  return {
    handoff: deps.handoff,
    ack: () => respond(ev, ev.message ? { type: 6 } : { type: 5, data: { flags: 64 } }, deps),
    update: async () => {
      if (deps.shadow) return;
      if (!ev.application_id) throw new CardError("missing interaction application ID");
      await discordRequest(
        `/webhooks/${encodeURIComponent(ev.application_id)}/${encodeURIComponent(ev.token)}/messages/@original`,
        { body, method: "PATCH", authenticated: false },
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
  // Even stale or duplicate numbered picks must not race the gate's callback.
  const gatePick = fork && ev.type === 3 && choice !== "other";
  const record = fork ? readForkCard(id) : readCard(id);
  if (record && ev.message && (ev.message.id !== record.card.messageId ||
      (!fork && ev.message.channel_id !== record.card.channel))) return false;
  if ((ev.member?.user?.id ?? ev.user?.id) !== deps.owner) {
    if (!gatePick) await respond(ev, notice("Only the owner can answer this card."), deps);
    return true;
  }
  if (!record || record.card.answer !== undefined || answering.has(record.path)) {
    if (!gatePick) await respond(ev, notice("An answer has already been recorded or this card is no longer available."), deps);
    return true;
  }
  const { card } = record;
  if (ev.type === 3 && !ev.message) {
    if (!gatePick) await respond(ev, notice("This card is no longer available."), deps);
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
      line: `[ANSWER card=${id} text=${value}]`,
      ...interactionAnswer(ev, deps, ev.message ? fold(card, value, fork) : { content: "Answer received." }),
    });
    return true;
  }
  const pick = Number(choice) + (fork ? 1 : 0);
  const label = card.options[pick - 1];
  if (label === undefined) {
    if (!gatePick) await respond(ev, notice("This option is no longer available."), deps);
    return true;
  }
  await accept(record, {
    line: pickAnswer(card, pick, label),
    ...(gatePick
      ? { handoff: deps.handoff, ...(deps.shadow ? {} : { confirm: () => confirmForkPick(ev.id) }) }
      : interactionAnswer(ev, deps, fold(card, `${pick}. ${label}`, false))),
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
