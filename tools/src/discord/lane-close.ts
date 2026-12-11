import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { object } from "../bridge/config.ts";
import { DiscordHttpError, type DiscordRest } from "./rest.ts";
import { isId } from "./state.ts";

// The close the upstream `done` used to run (dori-mode postCloseThread, ledger done-thread-archive): a lane thread whose
// lanes are all done is renamed ✅ and archived, with no post, unless an open lane, an open card, an unanswered owner
// message or a standing thread holds it. Upstream's `done` no longer touches Discord, so the lane-thread timer does it.

/** Done lanes rest this long first, so a lead message right after `done` still finds the thread open. */
export const CLOSE_AFTER_MS = 30 * 60_000;
/** Discord allows two renames per thread per ten minutes; one close per thread, two per run keeps the pace slow. */
export const CLOSES_PER_RUN = 2;
/** After a rate limit the pass rests this long instead of retrying every minute. */
export const RATE_REST_MS = 10 * 60_000;

type Ledger = { closed: Record<string, number>; restUntil?: number };
export type CloseConfig = {
  readonly home: string; readonly channel: string; readonly guild: string;
  readonly owner: string; readonly questions: string; readonly keep: ReadonlySet<string>;
};

/** Leading status marks give way to ✅; other marks (✉️) stay. */
export const doneName = (name: string): string => {
  const rest = name.replace(/^(?:[\s\u{1F504}\u{1F514}\u23F3\u2705\u2757\u26A0]\uFE0F?)+/u, "").trim();
  return rest ? [...`✅ ${rest}`].slice(0, 100).join("") : "✅";
};

function readJson(file: string): unknown {
  try { return JSON.parse(readFileSync(file, "utf8")); }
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

/** When the lane was marked done, or undefined while it is not done (or its record is gone: unknown holds). */
function doneAt(home: string, key: string): number | undefined {
  const lane = object(readJson(join(home, "lanes", `${key}.json`)));
  if (lane?.status !== "done") return undefined;
  const log = Array.isArray(lane.log) ? lane.log : [];
  const at = log.map(entry => object(entry)).filter(entry => entry?.kind === "done").map(entry => entry?.at).at(-1);
  if (typeof at === "number") return at;
  return typeof lane.lastActivityAt === "number" ? lane.lastActivityAt : undefined;
}

/** Thread ids with an open owner card; undefined when the card file cannot be read, so nothing closes blind. */
function carded(file: string): Set<string> | undefined {
  let list: unknown;
  try { list = object(JSON.parse(readFileSync(file, "utf8")))?.questions; }
  catch { return undefined; }
  if (!Array.isArray(list)) return undefined;
  const held = new Set<string>();
  for (const entry of list.map(item => object(item))) {
    if (entry?.status !== "open") continue;
    for (const ref of [entry.thread, entry.channel]) if (isId(ref)) held.add(ref);
  }
  return held;
}

/** One pass: closes at most CLOSES_PER_RUN finished lane threads of the lane channel, oldest finish first. */
export async function closeDone(config: CloseConfig, rest: DiscordRest, now = Date.now()): Promise<void> {
  const map = object(readJson(join(config.home, "lane-thread-map.json"))) ?? {};
  const ledgerFile = join(config.home, "lane-thread-closed.json");
  const stored = object(readJson(ledgerFile));
  const ledger: Ledger = { closed: { ...(object(stored?.closed) ?? {}) } as Record<string, number>,
    restUntil: typeof stored?.restUntil === "number" ? stored.restUntil : undefined };
  if (ledger.restUntil && ledger.restUntil > now) return;

  const lanes = new Map<string, string[]>();
  for (const [key, value] of Object.entries(map)) {
    const threadId = object(value)?.threadId;
    if (isId(threadId)) lanes.set(threadId, [...lanes.get(threadId) ?? [], key]);
  }
  const finished = new Map<string, number>();
  for (const [threadId, keys] of lanes) {
    if (config.keep.has(threadId)) continue;
    const times = keys.map(key => doneAt(config.home, key));
    if (times.some(at => at === undefined)) continue;
    const last = Math.max(...times as number[]);
    if (now - last < CLOSE_AFTER_MS || (ledger.closed[threadId] ?? -1) >= last) continue;
    finished.set(threadId, last);
  }
  if (!finished.size) return;

  const cards = carded(config.questions);
  if (!cards) {
    console.log("LANE_THREAD_CLOSE_SKIPPED card file unreadable");
    return;
  }
  /** A rate limit rests the pass; a refusal of this thread is final for it; anything else ends the pass for a later run. */
  const failed = (error: unknown, id?: string): "stop" | "skip" => {
    if (!(error instanceof DiscordHttpError)) throw error;
    console.log(`LANE_THREAD_CLOSE_FAILED ${id ?? "-"} Discord HTTP ${error.status}`);
    if (error.status === 429) ledger.restUntil = now + RATE_REST_MS;
    else if (id && [400, 403, 404].includes(error.status)) ledger.closed[id] = finished.get(id) ?? now;
    else return "stop";
    save(ledgerFile, ledger);
    return error.status === 429 ? "stop" : "skip";
  };
  let active: unknown;
  try { active = object(await rest.get(`/guilds/${config.guild}/threads/active`))?.threads; }
  catch (error) {
    failed(error);
    return;
  }
  if (!Array.isArray(active)) return;
  // A finished thread already archived (or gone) counts as closed, so the owner reopening it later is not undone.
  const listed = new Set(active.map(raw => object(raw)?.id));
  const gone = [...finished].filter(([id]) => !listed.has(id));
  if (gone.length) {
    for (const [id, last] of gone) ledger.closed[id] = last;
    save(ledgerFile, ledger);
  }
  const open = active.map(raw => object(raw)).filter(thread =>
    thread && isId(thread.id) && finished.has(thread.id) && thread.parent_id === config.channel &&
    typeof thread.name === "string" && !thread.name.startsWith("📌") && !cards.has(thread.id) &&
    object(thread.thread_metadata)?.locked !== true)
    .sort((a, b) => (finished.get(String(a?.id)) ?? 0) - (finished.get(String(b?.id)) ?? 0));

  let closes = 0;
  for (const thread of open) {
    if (closes >= CLOSES_PER_RUN) break;
    const id = String(thread?.id);
    const name = String(thread?.name);
    try {
      const latest = await rest.get<unknown[]>(`/channels/${id}/messages?limit=1`);
      if (object(object(latest[0])?.author)?.id === config.owner) {
        console.log(`LANE_THREAD_HELD ${id} owner message unanswered`);
        continue;
      }
      // Renames are the scarce budget: a thread already named ✅ is only archived.
      const next = doneName(name);
      await rest.request("PATCH", `/channels/${id}`, { archived: true, ...(next === name ? {} : { name: next }) });
    } catch (error) {
      if (failed(error, id) === "stop") return;
      continue;
    }
    ledger.closed[id] = finished.get(id) ?? now;
    save(ledgerFile, ledger);
    closes++;
    console.log(`LANE_THREAD_CLOSED ${id} lanes=${(lanes.get(id) ?? []).join(",")}`);
  }
}
