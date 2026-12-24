import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { object } from "../bridge/config.ts";
import { handoffFromEnv, isShadow } from "../inbox/contract.ts";
import type { Handoff } from "../inbox/contract.ts";
import { closeDone } from "./lane-close.ts";
import { fromBrief, laneKey, openStatus, parseOpeners, placeholder, threadless } from "./lane-opener.ts";
import type { Opener } from "./lane-opener.ts";
import { DiscordHttpError, DiscordRest } from "./rest.ts";
import { isId, newer } from "./state.ts";
import { overlap, RELATED, terms } from "./thread-match.ts";

type Binding = { readonly threadId: string; readonly name: string; readonly createdAt: number };
type Destination = { readonly home: string; readonly channel: string; readonly guild: string };
type Thread = { readonly id: string; readonly name: string; readonly latest: string; readonly archived: boolean };
type Route = {
  readonly id: string; readonly name?: string; readonly via: "thread-line" | "matched" | "new";
  readonly archived?: boolean; readonly parent?: string;
};
type Starters = { readonly text: Map<string, string>; fetches: number };

const ARCHIVED_DAYS = 7;
const STARTER_FETCHES = 30;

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

function discover(home: string, channel: string, known: ReadonlyMap<string, Binding>,
  untitled: Readonly<Record<string, unknown>>): Opener[] {
  const dir = join(home, "lanes");
  const result: Opener[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    const key = entry.name.slice(0, -5);
    if (!laneKey(key) || known.has(key)) continue;
    const lane = object(optional(join(dir, entry.name)));
    if (!lane || lane.key !== key || !openStatus(lane.status)) continue;
    // Only upstream's generated brief, never a path supplied by a lane record.
    const brief = readFileSync(join(home, "briefs", `${key}.md`), "utf8");
    const digest = Bun.hash(brief).toString(36);
    if (!threadless(brief, channel) && untitled[key] !== digest) result.push({ ...fromBrief(key, brief), digest });
  }
  return result;
}

function rejected(error: unknown): boolean {
  return error instanceof DiscordHttpError && error.status >= 400 && error.status < 500 && error.status !== 408;
}

/** A named thread the bot may read but not reopen or post in (or that just vanished). */
const barred = (error: unknown): boolean => error instanceof DiscordHttpError && [403, 404].includes(error.status);

function ownThread(raw: unknown, dest: Destination): Thread | undefined {
  const thread = object(raw);
  const meta = object(thread?.thread_metadata);
  if (!thread || !isId(thread.id) || thread.parent_id !== dest.channel || thread.type !== 11 || meta?.locked === true ||
    typeof thread.name !== "string") return undefined;
  return { id: thread.id, name: thread.name, latest: isId(thread.last_message_id) ? thread.last_message_id : thread.id,
    archived: meta?.archived === true };
}

/** A brief's `Thread:` line names any public, unlocked thread of the guild, under whichever channel it lives. */
async function explicit(id: string, dest: Destination, rest: DiscordRest): Promise<Route | string> {
  let raw: unknown;
  try { raw = await rest.get(`/channels/${id}`); }
  catch (error) {
    if (rejected(error)) return "not found";
    throw error;
  }
  const thread = object(raw);
  if (thread?.guild_id !== dest.guild) return "outside guild";
  if (thread.id !== id || ![10, 11].includes(Number(thread.type)) || typeof thread.name !== "string") return "not a public thread";
  const meta = object(thread.thread_metadata);
  if (meta?.locked === true) return "locked";
  return { id, name: thread.name, via: "thread-line", archived: meta?.archived === true,
    parent: isId(thread.parent_id) ? thread.parent_id : undefined };
}

/** Open threads plus public threads archived in the last week, newest activity first; a placeholder name says nothing about its work. */
async function recent(dest: Destination, rest: DiscordRest): Promise<Thread[]> {
  const active = object(await rest.get(`/guilds/${dest.guild}/threads/active`))?.threads;
  const archived = object(await rest.get(`/channels/${dest.channel}/threads/archived/public?limit=100`))?.threads;
  const since = Date.now() - ARCHIVED_DAYS * 86_400_000;
  const fresh = (Array.isArray(archived) ? archived : []).filter(raw => {
    const at = object(object(raw)?.thread_metadata)?.archive_timestamp;
    return typeof at === "string" && Date.parse(at) >= since;
  });
  const seen = new Set<string>();
  return [...(Array.isArray(active) ? active : []), ...fresh]
    .map(raw => ownThread(raw, dest))
    .filter((thread): thread is Thread =>
      !!thread && !placeholder(thread.name) && !seen.has(thread.id) && !!seen.add(thread.id))
    .sort((a, b) => newer(a.latest, b.latest) ? -1 : newer(b.latest, a.latest) ? 1 : 0);
}

async function firstMessage(id: string, rest: DiscordRest): Promise<string> {
  let rows: unknown;
  try { rows = await rest.get(`/channels/${id}/messages?after=${id}&limit=1`); }
  catch (error) {
    if (rejected(error)) return "";
    throw error;
  }
  const content = Array.isArray(rows) ? object(rows[0])?.content : undefined;
  return typeof content === "string" ? content : "";
}

/** Best related thread by name, then by first message; ties go to the most recently active. */
async function related(job: Opener, threads: readonly Thread[], starters: Starters,
  rest: DiscordRest): Promise<Thread | undefined> {
  const lane = terms(`${job.keys.join(" ")}\n${job.name ?? ""}\n${job.topic ?? ""}`);
  let best: Thread | undefined;
  let top = 0;
  for (const thread of threads) {
    let score = overlap(lane, terms(thread.name));
    if (score < RELATED) {
      if (!starters.text.has(thread.id) && starters.fetches < STARTER_FETCHES) {
        starters.fetches++;
        starters.text.set(thread.id, await firstMessage(thread.id, rest));
      }
      score = Math.max(score, overlap(lane, terms(starters.text.get(thread.id) ?? "")));
    }
    if (score >= RELATED && score > top) [best, top] = [thread, score];
  }
  return best;
}

async function open(job: Opener & { readonly name: string }, dest: Destination, rest: DiscordRest, pending: string): Promise<Route> {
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
  return { id: thread.id, via: "new" };
}

/** The systemd service and manual importer share one external flock. */
export async function provision(dest: Destination, rest: DiscordRest, reviewed?: readonly Opener[],
  notify?: Handoff): Promise<void> {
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
  const untitledFile = join(dest.home, "lane-thread-untitled.json");
  const untitled = { ...object(optional(untitledFile)) };
  const jobs = reviewed ?? discover(dest.home, dest.channel, known, untitled);
  if (!jobs.some(job => job.keys.some(key => !known.has(key)))) return;

  const parent = object(await rest.get(`/channels/${dest.channel}`));
  if (parent?.id !== dest.channel || parent.guild_id !== dest.guild || parent.type !== 0)
    throw new Error("lane destination is not the configured guild text channel");

  let threads: Thread[] | undefined;
  /** Reopen outcomes of this run: later lanes neither retry a barred thread nor reopen one a second time. */
  const reopens = new Map<string, boolean>();
  const starters: Starters = { text: new Map(), fetches: 0 };
  const candidates = (list: readonly Thread[]): Thread[] => list
    .filter(thread => reopens.get(thread.id) !== false)
    .map(thread => reopens.get(thread.id) ? { ...thread, archived: false } : thread);

  /** An archived thread is reopened before any pending record (idempotent); false when the thread bars it. */
  const reopened = async (route: Route): Promise<boolean> => {
    if (!route.archived) return true;
    const known = reopens.get(route.id);
    if (known !== undefined) return known;
    try { await rest.request("PATCH", `/channels/${route.id}`, { archived: false }); }
    catch (error) {
      if (!barred(error)) throw error;
      reopens.set(route.id, false);
      threads = threads && candidates(threads);
      return false;
    }
    reopens.set(route.id, true);
    threads = threads && candidates(threads);
    return true;
  };

  for (const job of jobs) {
    const existing = job.keys.map(key => known.get(key));
    if (existing.every(Boolean)) continue;
    if (existing.some(Boolean)) throw new Error("reviewed group is partly bound; reconcile before retrying");

    let refused = "";
    const refuse = (why: string) => {
      refused = `Thread: ${job.thread} was refused (${why}) and `;
      console.log(`LANE_THREAD_LINE_REJECTED ${job.keys.join(",")} ${job.thread} ${why}`);
    };
    /** Binds the lane. Only a reviewed import has an opener to post. The log is the record. */
    const deliver = async (route: Route): Promise<void> => {
      const binding = { threadId: route.id, name: route.name || job.name || route.id, createdAt: Date.now() };
      if (route.via === "new" && job.line) {
        save(pending, { keys: job.keys, parent: route.parent ?? dest.channel, ...binding });
        await rest.request("POST", `/channels/${binding.threadId}/messages`, {
          content: job.link ? `${job.line} <${job.link}>` : job.line,
          allowed_mentions: { parse: [] },
          flags: 4,
        });
      }
      for (const key of job.keys) known.set(key, binding);
      save(file, Object.fromEntries(known));
      rmSync(pending, { force: true });
      console.log(`LANE_THREAD_BOUND ${job.keys.join(",")} ${binding.threadId} via=${route.via}`);
      if (route.via === "new" && notify) {
        try {
          await notify(`[REPORT] lane-threads: new lane thread ${binding.threadId} for ${job.keys.join(",")} (no related thread found)`,
            "lane-threads");
        } catch (error) {
          console.error(`LANE_THREAD_NOTIFY_ERROR ${job.keys.join(",")} ${binding.threadId} ${error instanceof Error ? error.message : ""}`);
        }
      }
    };

    let named: Route | undefined;
    if (job.thread) {
      const checked = await explicit(job.thread, dest, rest);
      if (typeof checked === "string") refuse(checked);
      else named = checked;
    }
    if (named && !await reopened(named)) {
      refuse("cannot reopen");
      named = undefined;
    }
    if (named) {
      await deliver(named);
      continue;
    }

    let route: Route | undefined;
    // Reviewed imports keep their own grouping.
    if (!reviewed) {
      threads ??= candidates(await recent(dest, rest));
      const match = await related(job, threads, starters, rest);
      const matched: Route | undefined = match && { id: match.id, name: match.name, via: "matched", archived: match.archived };
      if (matched && await reopened(matched)) route = matched;
    }
    if (!route) {
      const { name, digest } = job;
      if (!name) {
        const keys = job.keys.join(",");
        console.log(`LANE_THREAD_UNTITLED ${keys}`);
        if (!notify) continue;
        try {
          await notify(`[REPORT] lane-threads: no thread opened for ${keys}: ${refused}its brief has no "Thread: new <title>" line. ` +
            `Write the title (or Thread: <id>, Thread: none) in ${join(dest.home, "briefs", `${keys}.md`)}`, "lane-threads");
          for (const key of job.keys) untitled[key] = digest;
          save(untitledFile, untitled);
        } catch (error) {
          console.error(`LANE_THREAD_NOTIFY_ERROR ${keys} - ${error instanceof Error ? error.message : ""}`);
        }
        continue;
      }
      route = await open({ ...job, name }, dest, rest, pending);
      if (threads) {
        // Later lanes in this run can join the thread just opened.
        threads.unshift({ id: route.id, name, latest: route.id, archived: false });
        starters.text.set(route.id, job.line ?? "");
      }
    }
    await deliver(route);
  }
}

/** `check` or `import <manifest>`. Missing lead-handoff configuration never blocks provisioning. */
export async function run(args: readonly string[], env = process.env, transport: typeof fetch = fetch): Promise<void> {
  const [mode, manifest, extra] = args;
  if (extra || !(mode === "check" && !manifest || mode === "import" && manifest))
    throw new Error("usage: check | import <reviewed-openers.json>");
  const { DORI_HOME, DORI_DISCORD_TOKEN, DORI_DISCORD_CHANNEL, DORI_DISCORD_GUILD } = env;
  if (!DORI_HOME || !DORI_DISCORD_TOKEN || !isId(DORI_DISCORD_CHANNEL) || !isId(DORI_DISCORD_GUILD) || isShadow(env))
    throw new Error("lane-thread service configuration is missing or shadowed");
  const reviewed = manifest ? parseOpeners(load(resolve(manifest))) : undefined;
  let notify: Handoff;
  try { notify = handoffFromEnv(env); }
  catch (error) { notify = async () => { throw error; }; }
  const rest = new DiscordRest({ token: DORI_DISCORD_TOKEN, shadow: false }, transport);
  await provision({ home: DORI_HOME, channel: DORI_DISCORD_CHANNEL, guild: DORI_DISCORD_GUILD }, rest, reviewed, notify);
  if (mode !== "check") return;
  const { DORI_DISCORD_OWNER, DORI_DISCORD_STATE_DIR, DORI_TOOLS_KEEP_THREADS } = env;
  const keep = (DORI_TOOLS_KEEP_THREADS ?? "").split(",").map(id => id.trim()).filter(Boolean);
  if (!isId(DORI_DISCORD_OWNER) || !DORI_DISCORD_STATE_DIR || !keep.every(isId)) {
    console.log("LANE_THREAD_CLOSE_SKIPPED owner, card state or keep list not configured");
    return;
  }
  await closeDone({ home: DORI_HOME, channel: DORI_DISCORD_CHANNEL, guild: DORI_DISCORD_GUILD, owner: DORI_DISCORD_OWNER,
    questions: join(DORI_DISCORD_STATE_DIR, "questions.json"), keep: new Set(keep) }, rest);
}

if (import.meta.main) {
  try {
    await run(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof DiscordHttpError ? `LANE_THREAD_ERROR Discord HTTP ${error.status}` :
      "LANE_THREAD_ERROR check configuration, brief/map files, and any pending write before retrying");
    process.exitCode = 1;
  }
}
