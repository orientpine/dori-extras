import { closeSync, openSync, readSync, realpathSync, statSync, watch } from "node:fs";
import { dirname, resolve } from "node:path";
import { captureTmux, paneLife } from "./aoe.ts";
import type { FlowDeps } from "./done-flow-state.ts";
import { isHerdrPane, paneRef, paneRuntime } from "./herdr.ts";
import { paneGoneForSure } from "./lane-revive.ts";
import { omoPane } from "./panes.ts";
import { CHILD_ROW } from "./runtime/herdr/probe.ts";
import type { Lane } from "./registry.ts";
import { sessionFile } from "./session-transcript.ts";
import { sessionDirFor } from "./session-id.ts";
import { questionOpen, turnRunning } from "./submit.ts";
import { watchLog } from "./watch-log.ts";

// dori close of a lane that is still talking (dori-superagent #298, read only): a lane claims done and then writes its
// last answer; a close in that moment closed its session mid-turn and the answer ended "aborted" (44 of 68 claimed closes
// on our accounts, 2026-11-23..30). A close now waits until the lane's turn ended, up to CLOSE_WAIT_MS.
export const CLOSE_WAIT_MS = 120_000;
// A turn that ended is often followed at once by one senpi starts itself: its stop hook injects a follow-up (a todo owed,
// a goal continuation) within half a second in 430 of 2262 follow-ups read in our lanes' logs, 481 within 3 s. So the
// lane counts as at rest only once its log has been quiet this long since the turn ended.
export const CLOSE_QUIET_MS = 3_000;
// Bun's fs.watch folds a write that lands within about a millisecond of a change it already delivered into that change
// (3 appends 1 ms apart gave 2 events, 2 ms apart 3; bun 1.4.2), and omo writes several entries in a burst as a turn
// ends: each change is read at once and once more this long after the last change of a burst.
const TRAIL_MS = 100;

// screen: the log shows the turn ended while the screen shows a running one (another conversation in the pane)
export type LaneRest = { readonly atRest: boolean; readonly why: string; readonly log?: string; readonly quietMs?: number; readonly screen?: boolean };

type Tail = { readonly last?: { readonly type: string; readonly customType?: string; readonly role?: string; readonly stopReason?: string }; readonly at?: number };

const CHUNK = 256 * 1024;

// The end of an omo session log, read backwards a chunk at a time (a log runs to many MB and one entry may be larger than
// a chunk): the last message or injected follow-up (custom_message: in our logs all but one of 2262 such follow-ups
// after an answer led into the next turn), and the time of the last entry of any kind. Empty when there is none or the file cannot be read.
const readTail = (file: string): Tail => {
  let fd: number | undefined;
  let at: number | undefined;
  try {
    fd = openSync(file, "r");
    let end = statSync(file).size;
    let tail = "";
    while (end > 0) {
      const start = Math.max(0, end - CHUNK);
      const buf = Buffer.alloc(end - start);
      readSync(fd, buf, 0, buf.length, start);
      tail = buf.toString("utf8") + tail;
      end = start;
      const lines = tail.split("\n");
      // the first line may be cut by the chunk edge: read it only once the start of the file is in
      const whole = end > 0 ? lines.slice(1) : lines;
      for (let i = whole.length - 1; i >= 0; i--) {
        const line = whole[i]!;
        if (!line.startsWith("{")) continue;
        try {
          const e = JSON.parse(line) as { type?: string; customType?: string; timestamp?: string; message?: { role?: string; stopReason?: string } };
          if (at === undefined && e.timestamp) at = Date.parse(e.timestamp);
          if (e.type === "message" && e.message) return { last: { type: "message", ...e.message }, ...(at !== undefined ? { at } : {}) };
          if (e.type === "custom_message") return { last: { type: "custom_message", ...(e.customType ? { customType: e.customType } : {}) }, ...(at !== undefined ? { at } : {}) };
        } catch {}
      }
      tail = end > 0 ? (lines[0] ?? "") : "";
    }
    return at !== undefined ? { at } : {};
  } catch {
    return {};
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
};

const ended = (t: Tail): boolean => !t.last || (t.last.type === "message" && t.last.role === "assistant" && t.last.stopReason !== "toolUse");

const laneLog = (deps: FlowDeps, lane: Lane): string | undefined => {
  if (!lane.session) return undefined;
  const at = resolve(lane.cwd ?? deps.config.defaultCwd);
  let real = at;
  try {
    real = realpathSync(at);
  } catch {}
  for (const dir of new Set([sessionDirFor(deps.config.sessionsDir, at), sessionDirFor(deps.config.sessionsDir, real)])) {
    const file = sessionFile(dir, lane.session);
    if (file) return file;
  }
  return undefined;
};

// Only proof counts as gone (reviews 8 and 9 of #542): a herdr pane herdr says it does not have, an hc terminal hc says
// is gone (lane-revive.ts paneGoneForSure), a tmux pane tmux says has no session or whose program exited. A failed lookup
// is none (review 10 of #542: paneLife reads any failed has-session as gone).
const goneForSure = async (deps: FlowDeps, pane: string): Promise<boolean> => {
  if (isHerdrPane(pane)) return paneGoneForSure(deps.run, pane);
  const has = await deps.run(["tmux", "has-session", "-t", `=${pane}`]);
  if (has.code !== 0) return /can't find session|no server running/.test(has.err);
  const life = await paneLife(deps.run, pane);
  return !life.live && life.how === "dead" && life.status >= 0;
};

// At rest on screen takes proof too (review 11 of #542): omo's ❯ input line at the bottom (a few status lines may follow,
// as in hc-pane.ts idleInputBox; a running child task's spinner row is not one, runtime/herdr/probe.ts CHILD_ROW, review
// 12), no running-turn mark and no open question. A permission dialog replaces that line
// (senpi's selector has none) and an unreadable screen shows nothing: either counts as busy unless the pane is gone for sure.
const restingScreen = (screen: string): boolean => {
  const lines = screen.replace(/\n+$/, "").split("\n");
  const box = lines.findLastIndex((l) => l.trimStart().startsWith("❯"));
  return box >= 0 && lines.slice(box + 1).filter((l) => !CHILD_ROW.test(l)).length <= 4 && !turnRunning(screen) && !questionOpen(screen);
};
// why the screen shows the lane busy, else undefined. Another agent (panes.ts omoPane) draws no omo input box: the
// status the pane's own runtime reports (herdr pane get, hc get; herdr.ts paneRuntime) says whether it rests, idle or
// done; anything else, or no answer, is busy unless the pane is gone for sure (reviews 13 and 14 of #542).
const screenBusy = async (deps: FlowDeps, pane: string): Promise<string | undefined> => {
  if (!omoPane(deps.config, pane)) {
    const status = await paneRuntime(deps.run, pane).probe(paneRef(pane)).then((p) => p.status, () => "unreadable");
    return status === "idle" || status === "done" || (await goneForSure(deps, pane)) ? undefined : `its runtime reports its agent ${status}`;
  }
  const screen = await captureTmux(deps.run, pane).catch(() => "");
  if (restingScreen(screen) || (await goneForSure(deps, pane))) return undefined;
  return turnRunning(screen) ? "its screen shows a running turn" : "its screen shows no idle input box (a question or dialog open, or nothing readable)";
};

// At rest: the lane's turn ended, read from its session log (the last message is an assistant answer that asks for no
// tool, and no follow-up was injected after it), so nothing it is writing or running is cut; quietMs is how long the log
// has been still since. An ended log is taken only when the pane's screen agrees (omo's busy mark, submit.ts
// turnRunning): after an in-process /new or /resume the agent answers in another conversation, which nothing names until
// a child of it runs, while the recorded log stays quiet (real hc lane, review 3 of #542). A lane with no log found is
// read from its screen alone; a lane whose pane is gone for sure has nothing left to cut.
export const laneRest = async (deps: FlowDeps, lane: Lane): Promise<LaneRest> => {
  const log = laneLog(deps, lane);
  if (log) {
    const tail = readTail(log);
    const { last, at } = tail;
    const quietMs = at === undefined ? Number.POSITIVE_INFINITY : Math.max(0, Date.now() - at);
    if (!last || ended(tail)) {
      if (lane.pane && (await screenBusy(deps, lane.pane))) return { atRest: false, why: "its log shows the turn ended but its screen shows a running turn (another conversation in its pane?)", log, screen: true };
      return { atRest: true, why: "its turn ended", log, quietMs };
    }
    if (lane.pane && (await goneForSure(deps, lane.pane))) return { atRest: true, why: "its pane is gone", log, quietMs: Number.POSITIVE_INFINITY };
    const why = last.type === "custom_message" ? `a follow-up was injected (${last.customType ?? "custom"})` : last.role === "assistant" ? "its last tool call has not been answered yet" : "it is writing its answer";
    return { atRest: false, why, log };
  }
  if (!lane.pane) return { atRest: true, why: "it has no pane" };
  const busy = await screenBusy(deps, lane.pane);
  return busy ? { atRest: false, why: busy } : { atRest: true, why: "its screen shows omo's idle input box" };
};

// Waits up to ms for the lane to be at rest and its log quiet for quietMs: woken by every write to a session log in its
// log's folder (no polling; the folder, since a conversation begun in its pane by /new writes its own log there) and by
// the end of the quiet time, and read once more at the bound, where a turn that ended counts even if the log was not
// quiet yet. While the screen alone shows the turn, the pane is read again quietMs after the last read: its busy mark
// can clear after the last write. Once the screen showed a turn the log did not, the log's quiet says nothing about that
// conversation: the lane counts as at rest only after its screen was seen idle for quietMs, read again at its end (review 5
// of #542). A lane with no log cannot be watched, so it is read once.
export const waitLaneRest = async (deps: FlowDeps, lane: Lane, ms: number, quietMs = CLOSE_QUIET_MS): Promise<LaneRest & { readonly waited: boolean; readonly waitedMs: number }> => {
  const first = await laneRest(deps, lane);
  const log = first.log;
  const settledNow = (r: LaneRest): boolean => r.atRest && (r.quietMs ?? Number.POSITIVE_INFINITY) >= quietMs;
  if (settledNow(first) || ms <= 0 || !log) return { ...first, waited: false, waitedMs: 0 };
  const start = Date.now();
  const say = (line: string): void => watchLog(deps.config.watchLog, deps.clock, { source: "close", line });
  say(`CLOSE_WAIT_LANE ${lane.key}: ${first.atRest ? `its turn ended ${Math.round((first.quietMs ?? 0) / 1000)} s ago, a follow-up may still come` : first.why}; the close waits up to ${Math.round(ms / 1000)} s for its turn to end`);
  const rest = await new Promise<LaneRest>((done) => {
    let settled = false;
    let reading = false;
    let again = false;
    let busy = !first.atRest;
    let diverged = Boolean(first.screen);
    let idleSince: number | undefined;
    let quiet: ReturnType<typeof setTimeout> | undefined;
    let trail: ReturnType<typeof setTimeout> | undefined;
    const finish = (r: LaneRest): void => {
      if (settled) return;
      settled = true;
      watcher.close();
      clearTimeout(timer);
      clearTimeout(quiet);
      clearTimeout(trail);
      done(r);
    };
    const read = async (): Promise<void> => {
      if (reading) {
        again = true;
        return;
      }
      reading = true;
      do {
        again = false;
        const r = await laneRest(deps, lane);
        if (settled) return;
        if (r.screen) diverged = true;
        idleSince = r.atRest ? (idleSince ?? Date.now()) : undefined;
        const idleMs = idleSince === undefined ? 0 : Date.now() - idleSince;
        if (diverged ? r.atRest && idleMs >= quietMs : settledNow(r)) return finish(r);
        clearTimeout(quiet);
        if (diverged && r.atRest) {
          if (idleMs === 0) say(`CLOSE_WAIT_QUIET ${lane.key}: its screen shows no running turn; the close waits ${Math.round(quietMs / 1000)} s of quiet on it`);
          quiet = setTimeout(() => void read(), quietMs - idleMs);
        } else if (r.atRest) quiet = setTimeout(() => void read(), quietMs - (r.quietMs ?? 0));
        else if (r.quietMs === undefined && ended(readTail(log))) quiet = setTimeout(() => void read(), quietMs);
        if (!r.atRest && !busy) say(`CLOSE_WAIT_BUSY ${lane.key}: ${r.why}`);
        busy = !r.atRest;
      } while (again && !settled);
      reading = false;
    };
    const watcher = watch(dirname(log), (_event, name) => {
      if (name && !String(name).endsWith(".jsonl")) return;
      void read();
      clearTimeout(trail);
      trail = setTimeout(() => void read(), TRAIL_MS);
    });
    // at the bound too, a conversation the screen alone showed counts only once its screen was seen idle for quietMs (review 6)
    const timer = setTimeout(() => void laneRest(deps, lane).then((r) => {
      const idleMs = idleSince === undefined ? 0 : Date.now() - idleSince;
      finish(diverged && r.atRest && idleMs < quietMs ? { atRest: false, why: `its screen has shown no running turn for only ${Math.round(idleMs / 1000)} s`, log } : r);
    }), ms);
    // a turn that ended between the first read and the watch, or the quiet time of one that ended just before
    void read();
  });
  return { ...rest, waited: true, waitedMs: Date.now() - start };
};
