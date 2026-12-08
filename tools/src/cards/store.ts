import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export class CardError extends Error {}

export type Card = {
  readonly id: string;
  readonly question: string;
  readonly options: readonly string[];
  readonly channel: string;
  readonly messageId: string;
  readonly answer?: string;
};

export const cardIdPattern = "Q-[0-9a-f]{32}";
const validId = new RegExp(`^${cardIdPattern}$`);

function directory(): string {
  const root = process.env.DORI_TOOLS_STATE?.trim();
  if (!root) throw new CardError("set DORI_TOOLS_STATE");
  return resolve(root, "cards");
}

function missing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

export function readCard(id: string): { readonly path: string; readonly card: Card } | undefined {
  if (!validId.test(id)) return;
  const path = join(directory(), `${id}.json`);
  try {
    const value: Card = JSON.parse(readFileSync(path, "utf8"));
    return { path, card: value };
  } catch (error) {
    if (!missing(error)) throw error;
  }
}

export function findCardIdByMessage(channel: string, messageId: string): string | undefined {
  let files: string[];
  try {
    files = readdirSync(directory());
  } catch (error) {
    if (missing(error)) return;
    throw error;
  }
  return files.filter((file) => file.endsWith(".json")).map((file) => file.slice(0, -5)).find((id) => {
    const record = readCard(id);
    return record?.card.channel === channel && record.card.messageId === messageId;
  });
}

export function saveCard(card: Card, path = join(directory(), `${card.id}.json`)): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${crypto.randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(card)}\n`, { mode: 0o600, flag: "wx" });
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}

// Check storage configuration before posting anything.
export function prepareCardStore(): void {
  mkdirSync(directory(), { recursive: true, mode: 0o700 });
}
