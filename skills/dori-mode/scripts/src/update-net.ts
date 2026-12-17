import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { UpdateDeps } from "./update.ts";

// git's words for a network it could not reach. 0a83's router drops for 1-2 minutes a few times a day (dns-fallback-0a83:
// 12-14 19:25Z, 12-16 19:16Z, 12-17 05:13Z), and each drop made the 10-minute pull alert the lead.
export const NET_DOWN = /Could not resolve (?:host|proxy)|Temporary failure in name resolution|Failed to connect to|Could not connect to server|Connection timed out|Operation timed out|Network is unreachable|Connection reset by peer/i;
// a failed pull is tried once more this long after, before it is left to the next timer run
export const NET_RETRY_MS = 90_000;

export type NetRun = { readonly runs: number; readonly since: string };

// One file per counted thing (<stateDir>/update-net-pull.json, update-net-follow-<repo>-<hash>.json), each written only by
// the run holding that thing's lock (update.lock for the pull, the clone's dori-follow.lock for a follow), so two runs
// never write the same file. A file that cannot be read is started over (logged), never a reason to fail the update.
const ledgerPath = (deps: UpdateDeps, what: string): string => {
  const slug = what.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(-40);
  return join(deps.config.stateDir, what === "pull" ? "update-net-pull.json" : `update-net-${slug}-${Bun.hash(what).toString(16).slice(0, 8)}.json`);
};
const read = (deps: UpdateDeps, path: string): NetRun | undefined => {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const value: unknown = JSON.parse(text);
    if (value !== null && typeof value === "object" && "runs" in value && "since" in value && typeof value.since === "string" &&
        typeof value.runs === "number" && Number.isSafeInteger(value.runs) && value.runs >= 1) return { runs: value.runs, since: value.since };
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  deps.print(`UPDATE_NET_LEDGER ${path} unreadable: counting from 0`);
  return undefined;
};

/** One more run in a row whose `what` (the pull, a followed clone) found the network down. */
export const netDownRun = (deps: UpdateDeps, what: string): NetRun => {
  const path = ledgerPath(deps, what);
  const before = read(deps, path);
  const run = { runs: (before?.runs ?? 0) + 1, since: before?.since ?? new Date(deps.clock.now()).toISOString() };
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(run)}\n`);
  renameSync(tmp, path);
  return run;
};

/** `what` reached the network (or failed for another reason): the run count it had, 0 when it had none. */
export const netUp = (deps: UpdateDeps, what: string): number => {
  const path = ledgerPath(deps, what);
  const runs = read(deps, path)?.runs ?? 0;
  rmSync(path, { force: true });
  return runs;
};

/** The lead hears of a network that stays down from the 2nd run in a row, then once an hour of 10-minute runs. */
export const netAlertDue = (runs: number): boolean => runs >= 2 && (runs - 2) % 6 === 0;

/**
 * A followed clone's fetch that failed, `subject` its repo and error, counted like the pull: the FOLLOW_FAIL line to
 * alert, or whether the run still counts as ok when it is left to the next one (FOLLOW_NET_DEFER on the first run in a
 * row, the uncounted FOLLOW_FAIL line between hourly alerts, both emitted). The run count goes into the line, so the
 * hourly repeat is a new line and not one `once` already sent. Any other failure starts the count over.
 */
export const deferNetDown = (deps: UpdateDeps, emit: (line: string) => void, what: string, message: string, subject: string): string | boolean => {
  if (!NET_DOWN.test(message)) {
    netUp(deps, what);
    return `FOLLOW_FAIL ${subject}`;
  }
  const { runs, since } = netDownRun(deps, what);
  const line = `FOLLOW_FAIL ${subject} (network down, run ${runs} in a row since ${since})`;
  if (netAlertDue(runs)) return line;
  emit(runs < 2 ? `FOLLOW_NET_DEFER ${subject}: left to the next run, the lead hears from the 2nd run in a row` : line);
  return runs < 2;
};
