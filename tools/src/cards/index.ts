import type { Handoff } from "../inbox/contract.ts";

/** A Discord gateway INTERACTION_CREATE payload (the fields cards read). */
export type Interaction = { readonly id: string; readonly token: string; readonly type: number; readonly data?: { readonly custom_id?: string }; readonly member?: { readonly user?: { readonly id: string } }; readonly user?: { readonly id: string }; readonly message?: { readonly id: string; readonly channel_id: string } };

export type CardDeps = { readonly handoff: Handoff; readonly shadow: boolean; readonly owner: string };

/** Called by src/discord for every INTERACTION_CREATE; returns true when it was a card button this tool owns. */
export async function handleInteraction(_ev: Interaction, _deps: CardDeps): Promise<boolean> {
  return false;
}
