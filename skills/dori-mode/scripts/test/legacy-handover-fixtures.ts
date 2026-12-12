import { appendFileSync } from "node:fs";
import { join } from "node:path";
import type { Lane, Registry } from "../src/registry.ts";

// Set up records written by older versions without running the retired CLI.
export const keepSessions = async (deps: { readonly registry: Registry }, key: string, found: string, next: string, model?: Pick<Lane, "model" | "modelPinned">): Promise<void> => {
  const now = await deps.registry.read(key);
  const outgoing = found || now?.session;
  await deps.registry.patch(key, { ...model,
    ...(next ? { session: next, sessionVia: "handover" } : { session: undefined, sessionVia: "handover-unresolved" }),
    ...(outgoing && outgoing !== next ? { priorSessions: [...(now?.priorSessions ?? []).filter((s) => s !== outgoing), outgoing] } : {}),
  });
};

export const recordLegacyRollover = (stateDir: string, record: object): void => {
  appendFileSync(join(stateDir, "rollover-log.jsonl"), JSON.stringify(record) + "\n");
};
