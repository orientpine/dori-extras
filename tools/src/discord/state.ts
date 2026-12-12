import { Database } from "bun:sqlite";
import { closeSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const DISCORD_EPOCH = 1_420_070_400_000;
export const isId = (id: unknown): id is string => typeof id === "string" && /^\d{1,20}$/.test(id);
export const newer = (a: string, b: string): boolean => BigInt(a) > BigInt(b);
export const openedSnowflake = (ms: number): string =>
  (BigInt(Math.max(0, ms - DISCORD_EPOCH)) << 22n).toString();

export function readLaneThreads(file: string | undefined): ReadonlyMap<string, number> {
  if (!file) return new Map();
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return new Map();
    throw error;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Invalid lane threads map");
  const lanes = new Map<string, number>();
  for (const [id, ms] of Object.entries(raw)) {
    if (!isId(id) || !Number.isSafeInteger(ms) || ms < 0) throw new Error("Invalid lane thread or openedAt");
    lanes.set(id, ms);
  }
  return lanes;
}

export class DiscordState {
  private readonly db: Database;

  constructor(dir: string, shadow: boolean) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, shadow ? "discord-shadow.sqlite" : "discord.sqlite");
    closeSync(openSync(file, "a", 0o600));
    this.db = new Database(file);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS seen (id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS history (channel TEXT PRIMARY KEY, cursor TEXT);
      CREATE TABLE IF NOT EXISTS eyes (channel TEXT, id TEXT, PRIMARY KEY(channel, id));
      CREATE TABLE IF NOT EXISTS pair_uncalled (id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS pair_answered (id TEXT PRIMARY KEY);
    `);
  }

  [Symbol.dispose](): void { this.db.close(); }

  hasSeen(id: string): boolean {
    return this.db.query("SELECT 1 FROM seen WHERE id = ?").get(id) !== null;
  }

  markSeen(id: string): void {
    this.db.run("INSERT OR IGNORE INTO seen VALUES (?)", [id]);
  }

  /** Starts scanning a channel; with no cursor a new channel is scanned from its first message. */
  watch(channel: string, cursor?: string): void {
    this.db.run("INSERT OR IGNORE INTO history VALUES (?, ?)", [channel, cursor ?? null]);
  }

  channels(): { channel: string; cursor: string | null }[] {
    return this.db.query<{ channel: string; cursor: string | null }, []>("SELECT * FROM history").all();
  }

  checkpoint(channel: string, cursor: string): void {
    this.db.run("INSERT OR REPLACE INTO history VALUES (?, ?)", [channel, cursor]);
  }

  eyes(channel: string): string[] {
    return this.db.query<{ id: string }, [string]>("SELECT id FROM eyes WHERE channel = ?").all(channel).map(row => row.id);
  }

  trackEyes(channel: string, id: string): void {
    this.db.run("INSERT OR IGNORE INTO eyes VALUES (?, ?)", [channel, id]);
  }

  clearEyes(channel: string, id: string): void {
    this.db.run("DELETE FROM eyes WHERE channel = ? AND id = ?", [channel, id]);
  }

  recordPairUncalled(id: string): void {
    this.db.run("INSERT OR IGNORE INTO pair_uncalled VALUES (?)", [id]);
  }

  recordPairAnswers(ids: readonly string[]): void {
    for (const id of ids) this.db.run("INSERT OR IGNORE INTO pair_answered VALUES (?)", [id]);
  }

  answeredEyes(channel: string): string[] {
    return this.db.query<{ id: string }, [string]>(
      "SELECT eyes.id FROM eyes JOIN pair_uncalled USING (id) JOIN pair_answered USING (id) WHERE channel = ?",
    ).all(channel).map(row => row.id);
  }

  eyeChannel(id: string): string | undefined {
    return this.db.query<{ channel: string }, [string]>("SELECT channel FROM eyes WHERE id = ?").get(id)?.channel;
  }
}
