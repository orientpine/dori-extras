import { readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { readJson } from "./read-json.ts";

// a handover that reached HANDOVER_COMMITTED (the new session is the lane or the lead now)
const COMMITTED_RESULTS = new Set(["done", "done-kept-old", "done-frozen", "kept-new-old-gone"]);

type LaneResult = { readonly at: string; readonly key: string; readonly to: string; readonly note: string; readonly result: string };
type LeadResult = { readonly at: string; readonly to: { readonly pane: string; readonly session?: string }; readonly note: string; readonly result: string };

export type Committed = {
  readonly who: "lead" | "lane";
  readonly key: string;
  // <key>-<YYYYMMDD-HHMMSS> for a lane, <YYYYMMDD-HHMMSS> for the lead: the note's name without .md
  readonly stamp: string;
  readonly note: string;
  readonly at: string;
  readonly result: string;
  readonly to: string;
  readonly session?: string;
};

export const committedHandovers = (stateDir: string): Committed[] => {
  const out: Committed[] = [];
  const lanes = join(stateDir, "handover", "lanes");
  const files = (dir: string): string[] => {
    try {
      return readdirSync(dir).filter((n) => n.endsWith(".result.json"));
    } catch {
      return [];
    }
  };
  for (const n of files(lanes)) {
    const r = readJson<LaneResult>(join(lanes, n));
    if (r?.note && r.key && COMMITTED_RESULTS.has(r.result)) out.push({ who: "lane", key: r.key, stamp: basename(r.note, ".md"), note: r.note, at: r.at, result: r.result, to: r.to });
  }
  const top = join(stateDir, "handover");
  for (const n of files(top)) {
    const r = readJson<LeadResult>(join(top, n));
    if (r?.note && r.to?.pane && COMMITTED_RESULTS.has(r.result)) out.push({ who: "lead", key: "lead", stamp: basename(r.note, ".md"), note: r.note, at: r.at, result: r.result, to: r.to.pane, ...(r.to.session ? { session: r.to.session } : {}) });
  }
  return out.sort((a, b) => a.at.localeCompare(b.at));
};
