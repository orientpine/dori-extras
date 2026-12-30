import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync } from "node:fs";
import { dirname, join } from "node:path";
import { record } from "./runtime.ts";

/** Failed turns in a row before the lead counts as unable to answer. */
const STREAK = 3;
const TAIL_BYTES = 4_000_000; // session files grow to hundreds of MB

export type Turns = {
  /** Assistant turns that ended in an error since the last good answer, and when the first of them ended (ms). */
  readonly failed: number;
  readonly since?: number;
  /** When the newest good answer ended (ms). */
  readonly good?: number;
};

/**
 * The file of the session process `pid` has open now. omo keeps `session-holders/<session>/<pid>.json` next to the
 * session file while it holds it; the launch arguments go stale when a new conversation starts inside the terminal.
 */
export function liveSession(root: string, pid: number): string | undefined {
  if (!existsSync(root)) return undefined; // a lead that is not omo, or omo keeps its sessions elsewhere
  let ticks: string | undefined;
  try {
    ticks = readFileSync(`/proc/${pid}/stat`, "utf8").split(")").at(-1)?.trim().split(" ")[19];
  } catch {
    return undefined; // the process ended, or this system has no /proc
  }
  const held = [...new Bun.Glob(`*/session-holders/*/${pid}.json`).scanSync({ cwd: root })].filter((path) => {
    try {
      const start = record(JSON.parse(readFileSync(join(root, path), "utf8")))?.["exactStart"];
      return typeof start === "string" && start.endsWith(`:${ticks}`); // else a holder left by an older process
    } catch {
      return false; // omo is just writing it, or removed it on the way to another session
    }
  });
  if (held.length !== 1) return undefined;
  const holder = dirname(held[0]);
  const project = join(root, dirname(dirname(holder)));
  const files = [...new Bun.Glob(`*_${holder.split("/").at(-1)}.jsonl`).scanSync({ cwd: project })];
  return files.length === 1 ? join(project, files[0]) : undefined;
}

/** How the newest assistant turns ended, from the end of the session file; no message text leaves this function. */
export function lastTurns(path: string): Turns {
  const fd = openSync(path, "r");
  let lines: string[];
  try {
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - TAIL_BYTES);
    const tail = Buffer.alloc(size - start);
    lines = tail.toString("utf8", 0, readSync(fd, tail, 0, tail.length, start)).split("\n").slice(start ? 1 : 0);
  } finally {
    closeSync(fd);
  }
  let failed = 0;
  let since: number | undefined;
  for (const line of lines.reverse()) {
    if (!line.includes('"role":"assistant"')) continue;
    let entry: Record<string, unknown> | undefined;
    try {
      entry = record(JSON.parse(line));
    } catch {
      continue; // the line omo is still writing
    }
    const message = record(entry?.["message"]);
    const at = Date.parse(String(entry?.["timestamp"]));
    if (message?.["role"] !== "assistant" || Number.isNaN(at) || message["stopReason"] === "aborted") continue;
    if (message["stopReason"] !== "error") return { failed, since, good: at };
    failed += 1;
    since = at;
  }
  return { failed, since };
}

const clock = new Intl.DateTimeFormat("ko-KR", {
  timeZone: "Asia/Seoul", month: "long", day: "numeric", hour: "numeric", minute: "2-digit",
});

/** What the owner is told now, given the episode he was already told about: at most one line for each change. */
export function stallNews(turns: Turns, told: number | undefined): { readonly episode?: number; readonly text?: string } {
  if (told !== undefined && !(turns.good !== undefined && turns.good > told)) return { episode: told };
  if (turns.since !== undefined && turns.failed >= STREAK) {
    return { episode: turns.since, text: `리드가 ${clock.format(turns.since)}부터 답을 못 하고 있어. 그 뒤에 보낸 글은 아직 답이 안 간 거야.` };
  }
  return told === undefined ? {} : { text: `리드가 이제 다시 답해. ${clock.format(told)}부터 답을 못 하던 건 풀렸어.` };
}
