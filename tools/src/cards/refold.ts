import { answeredCard, choiceOf, editCard } from "./answered.ts";
import { discordRequest } from "./rest.ts";
import { answeredCards } from "./store.ts";

type Part = { readonly type?: number; readonly disabled?: boolean; readonly accessory?: Part; readonly components?: readonly Part[] };

const buttons = (parts: readonly Part[] = []): readonly Part[] =>
  parts.flatMap((part) => [...(part.type === 2 ? [part] : []), ...buttons(part.components), ...(part.accessory ? buttons([part.accessory]) : [])]);

/** Redraw cards answered since a time with their choice; without apply it only lists them. Recorded answers stay as they are. */
export async function refold(since: Date, apply: boolean, only: readonly string[] = []): Promise<string> {
  const lines: string[] = [];
  for (const { card, at, fork } of answeredCards()) {
    if (at < since || (only.length && !only.includes(card.id))) continue;
    const where = `${card.id} ${card.channel}/${card.messageId}`;
    const choice = choiceOf(card);
    if (!choice) {
      lines.push(`SKIP ${where} unreadable answer line`);
      continue;
    }
    try {
      const message = await (await discordRequest(`/channels/${card.channel}/messages/${card.messageId}`, { authenticated: true })).json() as Part;
      const shown = buttons(message.components);
      const state = !shown.length ? "text-only" : shown.every((button) => button.disabled) ? "shown" : "still-open";
      const answer = "pick" in choice ? `pick=${choice.pick} ${card.options[choice.pick - 1]}` : `text=${choice.text}`;
      if (state !== "shown" && apply) await editCard(card, answeredCard(card, choice, at, fork), { rearchive: true });
      lines.push(`${state === "shown" ? "SKIP" : apply ? "REFOLDED" : "WOULD"} ${where} ${state} ${answer.replaceAll("\n", " ")}`);
    } catch (error) {
      lines.push(`FAILED ${where} ${error instanceof Error ? error.message : "unknown"}`);
    }
  }
  return lines.join("\n") || "no answered cards in range";
}
