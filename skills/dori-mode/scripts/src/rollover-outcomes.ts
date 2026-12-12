import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

type Rollover = { readonly kind: "rollover"; readonly who: "lead" | "lane"; readonly at: string; readonly key: string; readonly result: string; readonly signals: { readonly stuck?: { readonly metric: string; readonly n: number; readonly rung: number } } };
type Outcome = { readonly kind: "outcome"; readonly at: string; readonly key: string; readonly rolloverAt: string; readonly resolved?: boolean; readonly line: string; readonly by: "claim-done" | "close" };
type RolloverEntry = Rollover | Outcome;

// A lane rollover that committed while the lane stood at rung 4 of the stuck ladder (whoever decided it).
const stuckMove = (e: RolloverEntry): e is Rollover => e.kind === "rollover" && e.who === "lane" && e.result.startsWith("done") && (e.signals.stuck?.rung ?? 0) >= 4;

// The move that started the lane's current session, when it was a stuck one with no outcome yet: what its done claim or
export const pendingStuck = (entries: readonly RolloverEntry[], key: string): Rollover | undefined => {
  const last = entries.findLast((e): e is Rollover => e.kind === "rollover" && e.who === "lane" && e.key === key && e.result.startsWith("done"));
  if (!last || !stuckMove(last)) return undefined;
  return entries.some((e) => e.kind === "outcome" && e.key === key && e.rolloverAt === last.at) ? undefined : last;
};

// The one line a lane gives at its done claim (or the lead's close note): one line, at most 300 characters.
export const outcomeLine = (text: string): string => text.replace(/\s+/g, " ").trim().slice(0, 300);

// The ask when a stuck-moved lane claims done without its line (asked only then, never while it works).
export const outcomeMissing = (key: string, r: Rollover): string =>
  `ROLLOVER_OUTCOME_MISSING ${key}: this lane moved to a new session at ${r.at} while stuck on ${JSON.stringify(r.signals.stuck?.metric ?? "?")} (${r.signals.stuck?.n ?? "?"} attempts); claim again with --rollover-outcome "<one line: what this session did differently after the move, and whether that solved it>"`;
const rolloverLog = (stateDir: string): string => join(stateDir, "rollover-log.jsonl");

export const appendRollover = (stateDir: string, entry: Outcome): void => {
  const file = rolloverLog(stateDir);
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${JSON.stringify(entry)}\n`);
};

export const readRollovers = (stateDir: string): RolloverEntry[] => {
  const file = rolloverLog(stateDir);
  return existsSync(file) ? parseRollovers(readFileSync(file, "utf8")) : [];
};

const parseRollovers = (text: string): RolloverEntry[] =>
  text.split("\n").flatMap((l) => {
    try {
      return l.trim() ? [JSON.parse(l) as RolloverEntry] : [];
    } catch {
      return [];
    }
  });
