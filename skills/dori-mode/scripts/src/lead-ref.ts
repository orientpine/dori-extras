import type { RuntimeKind } from "./runtime/types.ts";
import { parseRef } from "./runtime/types.ts";

// https://github.com/sisyphuslabs/dori-superagent/pull/284: use the fork's native address spelling in dori type.
export const normalizeLeadPane = (pane: string, kind: RuntimeKind): string => {
  const ref = parseRef(pane) ?? (kind === "hc" ? parseRef(`hc:${pane}`) : undefined);
  return ref?.runtime === kind ? (kind === "herdr" ? ref.id : `hc:${ref.id}`) : pane;
};
