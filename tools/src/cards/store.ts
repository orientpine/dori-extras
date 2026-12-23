import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export class CardError extends Error {}

export type Card = {
  readonly id: string;
  readonly question: string;
  readonly options: readonly string[];
  readonly channel: string;
  readonly messageId: string;
  readonly answer?: string;
  readonly answeredAt?: string;
};

export const cardIdPattern = "Q-[0-9a-f]{32}";
const validId = new RegExp(`^${cardIdPattern}$`);
export const forkIdPattern = "[A-Za-z0-9_-]+";
const validForkId = new RegExp(`^${forkIdPattern}$`);

function directory(store = "cards"): string {
  const root = process.env.DORI_TOOLS_STATE?.trim();
  if (!root) throw new CardError("set DORI_TOOLS_STATE");
  return resolve(root, store);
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

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readForkCards(): readonly unknown[] {
  const dir = process.env.DORI_TOOLS_FORK_CARDS?.trim();
  if (!dir) return [];
  let root: unknown;
  try {
    root = JSON.parse(readFileSync(join(dir, "questions.json"), "utf8"));
  } catch (error) {
    if (missing(error) || (error instanceof Error && "code" in error && error.code === "ENOTDIR")) return [];
    if (error instanceof SyntaxError) throw new CardError("fork questions.json contains invalid JSON");
    throw error;
  }
  const records = object(root) && "questions" in root ? root.questions : root;
  return Array.isArray(records) ? records : object(records) ? Object.values(records) : [];
}

function parseForkCard(value: unknown): (Card & { readonly thread?: string }) | undefined {
  if (!object(value)) return;
  const { id, text, options, channel, thread, message, status, answer } = value;
  if (typeof id !== "string" || !validForkId.test(id) || typeof text !== "string" ||
      typeof channel !== "string" || typeof message !== "string" || !message ||
      !Array.isArray(options) || !options.every((option): option is string => typeof option === "string")) return;
  return {
    id, question: text, options, channel, messageId: message,
    thread: typeof thread === "string" ? thread : undefined,
    answer: status === "open" && (answer == null || answer === "") ? undefined : "answered in fork",
  };
}

export function readForkCard(id: string): ReturnType<typeof readCard> {
  if (!validForkId.test(id)) return;
  const card = readForkCards().map(parseForkCard).find((entry) => entry?.id === id);
  if (!card) return;
  // Reuse the native answer recorder, but its only destination is tool state.
  const path = join(directory("fork-answers"), `${id}.json`);
  return { path, card: existsSync(path) ? { ...card, answer: "answered in tool" } : card };
}

function findNativeCardIdByMessage(channel: string, messageId: string): string | undefined {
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

export function findCardIdByMessage(channel: string, messageId: string): string | undefined {
  return findNativeCardIdByMessage(channel, messageId) ??
    readForkCards().map(parseForkCard).find((card) =>
      card?.messageId === messageId && (card.channel === channel || card.thread === channel))?.id;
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

/** Every card with a recorded answer. Fork receipts of the egress gate's own cards (QG…) are another bot's messages. */
export function answeredCards(): readonly { readonly card: Card; readonly at: Date; readonly fork: boolean }[] {
  return [{ store: "cards", id: validId, fork: false }, { store: "fork-answers", id: /^Q\d+$/, fork: true }].flatMap(({ store, id, fork }) => {
    const dir = directory(store);
    if (!existsSync(dir)) return [];
    return readdirSync(dir).filter((file) => file.endsWith(".json") && id.test(file.slice(0, -5))).flatMap((file) => {
      const card: Card = JSON.parse(readFileSync(join(dir, file), "utf8"));
      // Receipts written before answeredAt existed were written once, at the answer.
      return card.answer === undefined ? [] : [{ card, at: new Date(card.answeredAt ?? statSync(join(dir, file)).mtime), fork }];
    });
  }).sort((a, b) => a.at.getTime() - b.at.getTime());
}

// Check storage configuration before posting anything.
export function prepareCardStore(): void {
  mkdirSync(directory(), { recursive: true, mode: 0o700 });
}
