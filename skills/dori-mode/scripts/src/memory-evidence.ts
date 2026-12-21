// Upstream src/memory-evidence.ts from https://github.com/sisyphuslabs/dori-superagent/pull/354 (commit 6fe0eca), unchanged.
import { createHash } from "node:crypto";
import { WorklogError, type WorklogItem, type WorklogRead } from "./worklog.ts";

export const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
type Source = { id: string; revision: string } | { query: string; revision: string };
type Input = { key: string; revision: number };
export type Change = { key: string; base: number; note: string | null; inputs?: Input[]; sources?: Source[] };
export type Page = Change & { revision: number };

const text = (s: unknown, limit: number): s is string =>
  typeof s === "string" && s.trim() !== "" && s.length <= limit && !s.includes("\0");
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const version = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v < Number.MAX_SAFE_INTEGER;
const link = (v: unknown) =>
  record(v) && Object.keys(v).length === 2 && text(v["key"], 80) && version(v["revision"]) && v["revision"] > 0;
const source = (v: unknown) =>
  record(v) &&
  Object.keys(v).length === 2 &&
  typeof v["revision"] === "string" &&
  /^[a-f0-9]{64}$/.test(v["revision"]) &&
  ((typeof v["id"] === "string" && /^[0-9a-f]{8}$/.test(v["id"])) || text(v["query"], 120));
function valid(v: unknown): v is Change {
  if (
    !record(v) ||
    !text(v["key"], 80) ||
    !version(v["base"]) ||
    Object.keys(v).some((k) => !["key", "base", "note", "inputs", "sources"].includes(k))
  )
    return false;
  if (v["note"] === null) return v["base"] > 0 && v["inputs"] === undefined && v["sources"] === undefined;
  if (!text(v["note"], 1200)) return false;
  if (v["inputs"] === null || v["sources"] === null) return false;
  const inputs = v["inputs"] ?? [],
    sources = v["sources"] ?? [];
  return (
    Array.isArray(inputs) &&
    inputs.length <= 8 &&
    inputs.every(link) &&
    Array.isArray(sources) &&
    sources.length <= 8 &&
    sources.every(source)
  );
}
export function parseChanges(raw: string): Change[] {
  let value: unknown;
  try {
    if (raw.length <= 65536) value = JSON.parse(raw);
  } catch {
    throw new WorklogError("invalid change JSON");
  }
  if (
    !Array.isArray(value) ||
    !value.length ||
    value.length > 8 ||
    !value.every(valid) ||
    new Set(value.map((v) => v.key)).size !== value.length
  )
    throw new WorklogError("expected 1 to 8 distinct memory changes");
  return value;
}

export function search(items: readonly WorklogItem[], query: string) {
  if (!text(query, 120)) throw new WorklogError("query must be 1 to 120 characters");
  const term = query.toLowerCase();
  const matches = items.filter((i) =>
    [i.title, i.next, i.result, i.source, ...i.notes.map((n) => n.text)].some((s) => s?.toLowerCase().includes(term)),
  );
  const evidence = { query, revision: digest(matches) };
  return { evidence, count: matches.length, matches: matches.slice(0, 32).map(({ id, title }) => ({ id, title })) };
}

export function inspect(pages: ReadonlyMap<string, Page>, key: string, log: WorklogRead) {
  const changed = new Set<string>(),
    missing = new Set<string>(),
    seen = new Set<string>(),
    active = new Set<string>();
  function visit(name: string) {
    if (active.has(name)) {
      changed.add(name);
      return;
    }
    if (seen.has(name)) return;
    seen.add(name);
    const page = pages.get(name);
    if (!page || page.note === null) {
      missing.add(name);
      return;
    }
    active.add(name);
    for (const input of page.inputs ?? []) {
      if (pages.get(input.key)?.revision !== input.revision) changed.add(input.key);
      visit(input.key);
    }
    for (const ref of page.sources ?? []) {
      if (log.problems.length) {
        missing.add("worklog");
        continue;
      }
      if ("query" in ref) {
        if (search(log.items, ref.query).evidence.revision !== ref.revision) changed.add("query:" + ref.query);
      } else {
        const item = log.items.find((i) => i.id === ref.id);
        if (!item) missing.add("worklog:" + ref.id);
        else if (digest(item) !== ref.revision) changed.add("worklog:" + ref.id);
      }
    }
    active.delete(name);
  }
  visit(key);
  return {
    status: missing.size ? "incomplete" : changed.size ? "changed" : "aligned",
    missing: [...missing],
    changed: [...changed],
  };
}

export function affected(pages: ReadonlyMap<string, Page>, key: string) {
  const keys = new Set([key]);
  for (const k of keys) for (const p of pages.values()) if (p.inputs?.some((i) => i.key === k)) keys.add(p.key);
  keys.delete(key);
  return [...keys];
}

export function project(pages: Map<string, Page>, batch: Change[], log: WorklogRead) {
  for (const change of batch) {
    const prior = pages.get(change.key);
    if ((prior?.revision ?? 0) !== change.base || (change.note === null && !prior?.note)) return "write_revision";
    const next: Page = { ...change, revision: change.base + 1 };
    if (change.note !== null) {
      if (change.inputs === undefined && prior?.inputs) next.inputs = prior.inputs;
      if (change.sources === undefined && prior?.sources) next.sources = prior.sources;
    }
    pages.set(change.key, next);
  }
  if (pages.size > 128) return "title_limit";
  for (const change of batch)
    if (change.note !== null) {
      const state = inspect(pages, change.key, log);
      if (state.status !== "aligned") return state.status;
    }
  return null;
}
