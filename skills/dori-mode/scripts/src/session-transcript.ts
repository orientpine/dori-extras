import { closeSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { join } from "node:path";

const COMPACTION = '"type":"compaction"';
// Session logs grow to tens of MB; a long-running sweep keeps where it stopped per file and reads only what was added.
// afterK: the context of the first assistant turn after the last compaction (input + cache read + cache write, in thousands),
// what the session really carries on; the compaction line's own tokenEstimate runs about three times higher (2026-10-16).
// summary: the text of the last compaction (the re-anchor checks whether it kept the brief path).
type Scan = { offset: number; count: number; afterK?: number; waiting: boolean; summary?: string };
const scanned = new Map<string, Scan>();

const turnContextK = (line: string): number | undefined => {
  try {
    const m = (JSON.parse(line) as { message?: { role?: string; usage?: { input?: number; cacheRead?: number; cacheWrite?: number } } }).message;
    if (m?.role !== "assistant" || !m.usage) return undefined;
    return Math.round(((m.usage.input ?? 0) + (m.usage.cacheRead ?? 0) + (m.usage.cacheWrite ?? 0)) / 1000);
  } catch {
    return undefined;
  }
};

const summaryOf = (line: string): string => {
  try {
    return String((JSON.parse(line) as { summary?: unknown }).summary ?? "");
  } catch {
    return "";
  }
};

export const compactionScan = (file: string): { readonly count: number; readonly afterK?: number; readonly summary?: string } => {
  const size = statSync(file).size;
  let { offset, count, afterK, waiting, summary } = scanned.get(file) ?? { offset: 0, count: 0, waiting: false };
  if (size < offset) ({ offset, count, afterK, waiting, summary } = { offset: 0, count: 0, afterK: undefined, waiting: false, summary: undefined });
  const fd = openSync(file, "r");
  try {
    const buf = Buffer.alloc(4 << 20);
    let rest = "";
    for (let read = 0; offset + read < size; ) {
      const n = readSync(fd, buf, 0, buf.length, offset + read);
      if (n <= 0) break;
      read += n;
      const text = rest + buf.toString("utf8", 0, n);
      const cut = text.lastIndexOf("\n");
      const whole = cut >= 0 ? text.slice(0, cut + 1) : "";
      rest = cut >= 0 ? text.slice(cut + 1) : text;
      for (const line of whole.split("\n")) {
        if (line.startsWith('{"type":"compaction"') || (line.includes(COMPACTION) && line.indexOf(COMPACTION) < 12)) {
          count++;
          afterK = undefined;
          waiting = true;
          summary = summaryOf(line);
        } else if (line.includes('"usage"')) {
          const k = turnContextK(line);
          if (waiting && k !== undefined) [afterK, waiting] = [k, false];
        }
      }
    }
    offset = size - Buffer.byteLength(rest);
  } finally {
    closeSync(fd);
  }
  scanned.set(file, { offset, count, ...(afterK !== undefined ? { afterK } : {}), waiting, ...(summary !== undefined ? { summary } : {}) });
  return { count, ...(afterK !== undefined ? { afterK } : {}), ...(summary !== undefined ? { summary } : {}) };
};

// The log of an omo session id in a session directory, or undefined when there is none.
export const sessionFile = (sessionDir: string, session: string): string | undefined => {
  if (!session) return undefined;
  try {
    const name = readdirSync(sessionDir).find((n) => n.endsWith(`_${session}.jsonl`));
    return name ? join(sessionDir, name) : undefined;
  } catch {
    return undefined;
  }
};
