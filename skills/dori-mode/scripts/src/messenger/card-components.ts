import type { Discord } from "./discord.ts";

// a modal submit nests the text input in action rows (type 1) or labels (type 18)
export const modalValue = (components: readonly unknown[] = []): string => {
  for (const c of components as { value?: unknown; components?: unknown[]; component?: unknown }[]) {
    if (typeof c.value === "string") return c.value;
    const inner = modalValue([...(c.components ?? []), ...(c.component ? [c.component] : [])]);
    if (inner) return inner;
  }
  return "";
};

const hasLiveButton = (parts: readonly unknown[]): boolean =>
  (parts as { type?: number; disabled?: boolean; accessory?: unknown; components?: unknown[] }[]).some((p) => (p.type === 2 && !p.disabled) || hasLiveButton([...(p.components ?? []), ...(p.accessory ? [p.accessory] : [])]));

// an open card has a button to press; an answered one has none, or only locked ones
export const answeredOnDiscord = async (dc: Discord, channel: string, message: string): Promise<boolean> => {
  const { components } = await dc.call<{ components?: unknown[] }>("GET", `/channels/${channel}/messages/${message}`);
  return !!components?.length && !hasLiveButton(components);
};
