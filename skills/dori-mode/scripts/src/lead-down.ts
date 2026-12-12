import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import type { FlowDeps } from "./done-flow.ts";
import { paneLife } from "./aoe.ts";
import { holdAdmission } from "./checkpoint-lock.ts";
import { frozenPanes } from "./frozen.ts";
import { isHerdrPane } from "./herdr.ts";
import { hcStaleBlock, isHcPane } from "./hc-pane.ts";
import { herdrLeadSession, readHerdrSessions, reviveHerdr } from "./herdr-sessions.ts";
import { sendVerified } from "./panes.ts";
import { findLead, LeadError } from "./lead.ts";
import type { Runner } from "./run.ts";

// The lead died and nothing started it again (2026-10-22 18:23-18:50 KST): a lane's QA cleanup ran
// `TMUX_TMPDIR=<tmp> tmux kill-server` inside its own aoe pane, where $TMUX names the default socket, so tmux killed the
// default server and every session on it, the lead included. dori watch runs in its own systemd unit and kept running, but
// every lead check reads the lead's transcript through its live process and found nothing, so it said nothing for 27 minutes
// until the owner started the lead again from the aoe web dashboard.
// - LEAD_DOWN once when the lead's tmux session is gone or its pane is dead.
// - LEAD_REVIVE_STARTED after it stayed down leadReviveMin minutes: self-restart.sh --start in its own transient user unit
//   (KillMode=none, so a tmux server it starts outlives the unit and a restart of dori-lanes), which resumes the same
//   conversation through aoe and types revivedText; again every REVIVE_EVERY_MS while still down, at most REVIVE_MAX times.
// - LEAD_UP when the session is back.
// Only the lead now is checked: watchTick hands every check the leadPane the config names on that pass (2026-11-11:
// LEAD_REVIVE_WARN w1:p37 ... herdr has no such pane every ten minutes after ZzangDori's handover w1:p37 -> w1:p4C, from a
// watch started before it), and a frozen pane is no lead to check or revive.

const REVIVE_EVERY_MS = 10 * 60_000;
const RECORD_EVERY_MS = 10 * 60_000;
const REVIVE_MAX = 3;

export const REVIVE_SCRIPT = fileURLToPath(new URL("../../setups/discord-aoe/self-restart.sh", import.meta.url));

type DownMark = { readonly pane: string; readonly since: string; readonly revives: number; readonly lastReviveAt?: string; readonly gaveUp?: boolean; readonly recoveredAt?: number };

const readMark = (path: string, pane: string): DownMark | undefined => {
  try {
    const m: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!m || typeof m !== "object" || !("pane" in m) || !("since" in m) || !("revives" in m)) throw new LeadError(`invalid lead recovery mark: ${path}`);
    const { since, revives } = m;
    const lastReviveAt = "lastReviveAt" in m ? m.lastReviveAt : undefined;
    const gaveUp = "gaveUp" in m ? m.gaveUp : undefined;
    const recoveredAt = "recoveredAt" in m ? m.recoveredAt : undefined;
    if (typeof m.pane !== "string" || typeof since !== "string" || !Number.isFinite(Date.parse(since)) ||
      typeof revives !== "number" || !Number.isSafeInteger(revives) || revives < 0 ||
      (lastReviveAt !== undefined && (typeof lastReviveAt !== "string" || !Number.isFinite(Date.parse(lastReviveAt)))) ||
      (gaveUp !== undefined && typeof gaveUp !== "boolean") ||
      (recoveredAt !== undefined && (typeof recoveredAt !== "number" || !Number.isFinite(recoveredAt)))) throw new LeadError(`invalid lead recovery mark: ${path}`);
    if (m.pane !== pane) return undefined;
    return {
      pane,
      since,
      revives,
      ...(lastReviveAt === undefined ? {} : { lastReviveAt }),
      ...(gaveUp === undefined ? {} : { gaveUp }),
      ...(recoveredAt === undefined ? {} : { recoveredAt }),
    };
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
};

const saveMark = (path: string, mark: DownMark): void => {
  writeFileSync(`${path}.tmp`, `${JSON.stringify(mark)}\n`, { mode: 0o600 });
  renameSync(`${path}.tmp`, path);
};

export const leadAlive = async (run: Runner, pane: string): Promise<boolean> => (await paneLife(run, pane)).live;

// An hc lead whose status stayed blocked with no dialog on its screen (hc-pane.ts hcStaleBlock; 2026-11-12 hc:t2r, Needs
// you on the owner's phone for hours with nothing to answer): told once per block, keyed by the time hc's status was set,
// so a lead going from working back to idle under the same block is not told again and a new block is.
const stalePath = (deps: FlowDeps): string => join(deps.config.stateDir, "lead-stale-blocked.json");
const staleBlockNotice = async (deps: FlowDeps, pane: string, now: number): Promise<string[]> => {
  const since = await hcStaleBlock(deps.run, pane, now);
  if (since === undefined) return [];
  try {
    const told = JSON.parse(readFileSync(stalePath(deps), "utf8")) as { pane?: string; since?: number };
    if (told.pane === pane && told.since === since) return [];
  } catch {
    // not told yet
  }
  writeFileSync(stalePath(deps), `${JSON.stringify({ pane, since })}\n`);
  return [`LEAD_STALE_BLOCKED ${pane} hc has said blocked since ${new Date(since).toISOString()} but omo's idle input box is on screen and no dialog: the owner's phone shows Needs you with nothing to answer. dori type still gets through; the status clears only when the lead restarts in the same conversation while idle (ask Soodori in #dori-pair)`];
};

const clock = (deps: FlowDeps, at: number): string =>
  new Date(at).toLocaleTimeString(deps.config.discord.locale, { timeZone: deps.config.discord.timeZone, hour: "2-digit", minute: "2-digit", hour12: false });

const revivedText = (since: string, what = "tmux session"): string =>
  `[DORI] LEAD_REVIVED: your session was down since ${since} (its ${what} was gone) and dori watch started it again in the same conversation. Read the owner's messages in the inbox since then and answer him.`;

// the unit outlives this sweep: a tmux server that `aoe session start` starts stays in the unit's cgroup
type ReviveEnv = Readonly<Record<string, string | undefined>>;
const reviveArgv = (unit: string, id: string, tmux: string, prompt: string, env: ReviveEnv): string[] => [
  "systemd-run",
  "--user",
  "--collect",
  "--quiet",
  "--unit",
  unit,
  "-p",
  "KillMode=none",
  "-p",
  "RemainAfterExit=yes",
  ...["DORI_CONFIG", "DORI_ENV_FILE", "DORI_STATE_DIR"].flatMap((k) => (env[k] ? [`--setenv=${k}=${env[k]}`] : [])),
  "/bin/bash",
  REVIVE_SCRIPT,
  "--start",
  id,
  tmux,
  prompt,
];

type Recovery = "watch" | "wake";
type Attempt = { readonly pane: string; readonly since: number; readonly now: number; readonly env: ReviveEnv; readonly source: Recovery };
type StartResult = { readonly started: boolean; readonly detail: string };

const startLead = async (deps: FlowDeps, attempt: Attempt, claim: () => void): Promise<StartResult> => {
  const { pane, since, now, env, source } = attempt;
  const isPane = isHerdrPane(pane);
  const prompt = source === "wake" ? "" : revivedText(clock(deps, since), isPane ? "herdr agent" : "tmux session");
  if (isPane) {
    claim();
    const line = await reviveHerdr(deps.run, deps.clock, deps.config, pane, prompt, (p, t) => sendVerified(deps.run, deps.clock, deps.config, p, t));
    return { started: line.startsWith("REVIVE_OK"), detail: line };
  }
  let lead: string;
  try {
    // The configured pane, not a DORI_LEAD_TMUX left over from before a handover.
    lead = await findLead(deps.run, deps.config, { ...env, DORI_LEAD_TMUX: pane });
  } catch (error) {
    if (source === "wake") claim();
    return { started: false, detail: String(error).slice(0, 200) };
  }
  const [id = ""] = lead.split(" ");
  const unit = `dori-lead-revive-${now}`;
  claim();
  const started = await deps.run(reviveArgv(unit, id, pane, prompt, env));
  return started.code === 0
    ? { started: true, detail: `${unit} runs self-restart.sh --start ${id}` }
    : { started: false, detail: `systemd-run failed (code ${started.code}): ${(started.err || started.out).trim().slice(0, 200)}` };
};

const lastAttempt = (mark: DownMark | undefined): number => mark?.lastReviveAt ? Date.parse(mark.lastReviveAt) : -Infinity;

const recover = async (deps: FlowDeps, source: Recovery, env: ReviveEnv): Promise<string[]> => {
  const pane = deps.config.leadPane;
  if (!pane || (source === "watch" && deps.config.leadReviveMin <= 0)) return [];
  const stateDir = deps.config.stateDir;
  const release = holdAdmission(join(stateDir, "lead-recovery.lock"), "exclusive");
  if (!release) return [];
  try {
    if (frozenPanes(stateDir).includes(pane)) return [];
    return await recoverLocked(deps, { pane, source, env });
  } finally {
    release();
  }
};

const recoverLocked = async (deps: FlowDeps, context: Pick<Attempt, "pane" | "source" | "env">): Promise<string[]> => {
  const { pane, source } = context;
  const watchPath = join(deps.config.stateDir, "lead-down.json");
  const wakePath = join(deps.config.stateDir, "wake-check.json");
  const path = source === "watch" ? watchPath : wakePath;
  const now = deps.clock.now();
  const watchMark = readMark(watchPath, pane);
  if (await leadAlive(deps.run, pane)) {
    rmSync(wakePath, { force: true });
    if (source === "wake") {
      // Close this outage without consuming watch's LEAD_UP receipt.
      if (watchMark && watchMark.recoveredAt === undefined) saveMark(watchPath, { ...watchMark, recoveredAt: now });
      return ["WAKE_OK"];
    }
    // a herdr lead's conversation and model are kept for its revive and its lanes (herdr-sessions.ts), read again at most
    // every RECORD_EVERY_MS since the model was last read (records without a model are read immediately).
    const recordedAt = Date.parse(readHerdrSessions(deps.config.stateDir)[pane]?.modelAt ?? "");
    if (isHerdrPane(pane) && !(now - recordedAt < RECORD_EVERY_MS)) await herdrLeadSession(deps.run, deps.config, pane, true).catch(() => "");
    const stale = isHcPane(pane) ? await staleBlockNotice(deps, pane, now) : [];
    if (!watchMark) return stale;
    rmSync(watchPath, { force: true });
    return [...stale, `LEAD_UP ${pane} down since ${watchMark.since} (${Math.round(((watchMark.recoveredAt ?? now) - Date.parse(watchMark.since)) / 60_000)} min, ${watchMark.revives} revive(s))`];
  }

  if (deps.config.leadReviveMin <= 0) return [];
  const watched = watchMark?.recoveredAt === undefined ? watchMark : undefined;
  const wake = readMark(wakePath, pane);
  const mark = source === "watch" ? watched : wake;
  const out: string[] = [];
  const next: DownMark = mark ?? { pane, since: new Date(now).toISOString(), revives: 0 };
  if (!mark) {
    saveMark(path, next);
    if (source === "watch") out.push(`LEAD_DOWN ${pane} no live ${isHerdrPane(pane) ? "herdr agent" : "tmux session"} or pane; revive after ${deps.config.leadReviveMin} min`);
  }
  const since = Date.parse(next.since);
  const grace = deps.config.leadReviveMin * 60_000;
  if (source === "wake") {
    if (!next.lastReviveAt) {
      // Reserve watch's window only until wake takes over; a late watch cannot move wake's retry schedule.
      const watchSince = Date.parse(watched?.since ?? next.since);
      if (now < Math.max(watchSince + grace + REVIVE_MAX * REVIVE_EVERY_MS, lastAttempt(watched) + REVIVE_EVERY_MS)) return out;
    }
  } else if (wake?.lastReviveAt || now - since < grace) return out;

  if (source === "wake" && now - lastAttempt(next) < REVIVE_EVERY_MS) return out;
  if (next.revives >= REVIVE_MAX) {
    if (!next.gaveUp) {
      saveMark(path, { ...next, gaveUp: true });
      const tag = source === "watch" ? "LEAD_REVIVE_GAVE_UP" : "WAKE_GAVE_UP";
      out.push(`${tag} ${pane} still down after ${REVIVE_MAX} revives since ${next.since}; ~/.dori/self-restart.log`);
    }
    return out;
  }
  if (now - lastAttempt(next) < REVIVE_EVERY_MS) return out;
  const revives = next.revives + 1;
  const result = await startLead(deps, { ...context, since, now }, () => saveMark(path, { ...next, revives, lastReviveAt: new Date(now).toISOString() }));
  const prefix = source === "watch" ? "LEAD_REVIVE" : "WAKE";
  out.push(result.started
    ? `${prefix}_STARTED ${pane} down since ${next.since}; ${result.detail} (${revives}/${REVIVE_MAX})`
    : `${prefix}_WARN ${pane} ${result.detail.replace(/\s+/g, " ")}`);
  return out;
};

export const leadDownTick = (deps: FlowDeps, env: ReviveEnv = process.env): Promise<string[]> => recover(deps, "watch", env);
export const wakeCheck = (deps: FlowDeps, env: ReviveEnv = process.env): Promise<string[]> => recover(deps, "wake", env);
