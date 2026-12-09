import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { object } from "../bridge/config.ts";
import { isShadow } from "../inbox/contract.ts";
import { fromBrief, laneKey, openStatus, parseOpeners } from "./lane-opener.ts";
import type { Opener } from "./lane-opener.ts";
import { DiscordHttpError, DiscordRest } from "./rest.ts";
import { isId } from "./state.ts";

type Binding = { readonly threadId: string; readonly name: string; readonly createdAt: number };
type Destination = { readonly home: string; readonly channel: string; readonly guild: string };

function load(file: string): unknown {
  return JSON.parse(readFileSync(file, "utf8"));
}

function optional(file: string): unknown {
  try { return load(file); }
  catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}

function save(file: string, value: unknown): void {
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { flag: "wx", mode: 0o600, flush: true });
    renameSync(tmp, file);
  } finally {
    rmSync(tmp, { force: true });
  }
}

function bindings(file: string): Map<string, Binding> {
  const raw = optional(file);
  const rows = raw === undefined ? {} : object(raw);
  if (!rows) throw new Error("invalid lane-thread map");
  const result = new Map<string, Binding>();
  for (const [key, value] of Object.entries(rows)) {
    const { threadId, name, createdAt } = object(value) ?? {};
    if (!laneKey(key) || !isId(threadId) || typeof name !== "string" || !name ||
      typeof createdAt !== "number" || !Number.isSafeInteger(createdAt) || createdAt < 0) {
      throw new Error("invalid lane-thread binding");
    }
    result.set(key, { threadId, name, createdAt });
  }
  return result;
}

function discover(home: string, known: ReadonlyMap<string, Binding>): Opener[] {
  const dir = join(home, "lanes");
  const result: Opener[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    const key = entry.name.slice(0, -5);
    if (!laneKey(key) || known.has(key)) continue;
    const lane = object(optional(join(dir, entry.name)));
    if (!lane || lane.key !== key || !openStatus(lane.status)) continue;
    // Only upstream's generated brief, never a path supplied by a lane record.
    result.push(fromBrief(key, readFileSync(join(home, "briefs", `${key}.md`), "utf8")));
  }
  return result;
}

function rejected(error: unknown): boolean {
  return error instanceof DiscordHttpError && error.status >= 400 && error.status < 500 && error.status !== 408;
}

/** The systemd service and manual importer share one external flock. */
export async function provision(dest: Destination, rest: DiscordRest, reviewed?: readonly Opener[]): Promise<void> {
  const file = join(dest.home, "lane-thread-map.json");
  const pending = `${file}.pending`;
  const known = bindings(file);
  const interrupted = optional(pending);
  if (interrupted !== undefined) {
    const entry = object(interrupted);
    const keys = entry?.keys;
    if (Array.isArray(keys) && keys.length && keys.every(key =>
      typeof key === "string" && known.get(key)?.threadId === entry?.threadId && isId(entry?.threadId))) {
      rmSync(pending);
    } else {
      throw new Error("pending Discord write; reconcile before retrying");
    }
  }
  const jobs = reviewed ?? discover(dest.home, known);
  if (!jobs.some(job => job.keys.some(key => !known.has(key)))) return;

  const parent = object(await rest.get(`/channels/${dest.channel}`));
  if (parent?.id !== dest.channel || parent.guild_id !== dest.guild || parent.type !== 0)
    throw new Error("lane destination is not the configured guild text channel");

  for (const job of jobs) {
    const existing = job.keys.map(key => known.get(key));
    if (existing.every(Boolean)) continue;
    if (existing.some(Boolean)) throw new Error("reviewed group is partly bound; reconcile before retrying");

    save(pending, { keys: job.keys, name: job.name, parent: dest.channel });
    let created: unknown;
    try {
      created = await (await rest.request("POST", `/channels/${dest.channel}/threads`, { name: job.name, type: 11 })).json();
    } catch (error) {
      if (rejected(error)) rmSync(pending);
      throw error;
    }
    const thread = object(created);
    if (!isId(thread?.id) || thread.parent_id !== dest.channel || thread.type !== 11)
      throw new Error("unexpected Discord thread receipt");
    const binding = { threadId: thread.id, name: job.name, createdAt: Date.now() };
    save(pending, { keys: job.keys, parent: dest.channel, ...binding });
    await rest.request("POST", `/channels/${binding.threadId}/messages`, {
      content: job.link ? `${job.line} <${job.link}>` : job.line,
      allowed_mentions: { parse: [] },
      flags: 4,
    });
    for (const key of job.keys) known.set(key, binding);
    save(file, Object.fromEntries(known));
    rmSync(pending);
    console.log(`LANE_THREAD_BOUND ${job.keys.join(",")} ${binding.threadId}`);
  }
}

if (import.meta.main) {
  try {
    const [mode, manifest, extra] = process.argv.slice(2);
    if (extra || !(mode === "check" && !manifest || mode === "import" && manifest))
      throw new Error("usage: check | import <reviewed-openers.json>");
    const { DORI_HOME, DORI_DISCORD_TOKEN, DORI_DISCORD_CHANNEL, DORI_DISCORD_GUILD } = process.env;
    if (!DORI_HOME || !DORI_DISCORD_TOKEN || !isId(DORI_DISCORD_CHANNEL) || !isId(DORI_DISCORD_GUILD) || isShadow())
      throw new Error("lane-thread service configuration is missing or shadowed");
    const reviewed = manifest ? parseOpeners(load(resolve(manifest))) : undefined;
    await provision({ home: DORI_HOME, channel: DORI_DISCORD_CHANNEL, guild: DORI_DISCORD_GUILD },
      new DiscordRest({ token: DORI_DISCORD_TOKEN, shadow: false }), reviewed);
  } catch (error) {
    console.error(error instanceof DiscordHttpError ? `LANE_THREAD_ERROR Discord HTTP ${error.status}` :
      "LANE_THREAD_ERROR check configuration, brief/map files, and any pending write before retrying");
    process.exitCode = 1;
  }
}
