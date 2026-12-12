import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import type { DoriConfig } from "./config.ts";
import { homeEnv } from "./home-env.ts";
import { TokenFileError } from "./slack-token.ts";
import { agentPath, herdrAgentArgv } from "./aoe.ts";
import { agentLine, herdrAgentPid, herdrRead, herdrSessions, herdrShellPid, HerdrShellError, paneRef, paneRuntime, requireHerdrPwsh } from "./herdr.ts";
import { reasonOf } from "./runtime/herdr/exec.ts";
import type { Clock, Runner } from "./run.ts";
import { ModelTemplateError, splitModel } from "./model-ref.ts";
import { agentArgv, argvSessionId, descendants, ENV_FILE, flagValue, hasSessionSelector, launchSessionId, type Proc, procEnv, procTable, resolveSession, sessionDirFor } from "./session-id.ts";

// A herdr server that stops ends every agent in its panes and gives back the same pane ids with fresh shells (herdr 0.9.5,
// measured 2026-11-03), unlike an aoe session, which aoe starts again in its conversation. So the omo session a herdr lead
// runs is kept here while it runs (dori lead, dori watch's lead check), and the lead is started again in that conversation
// from it (reviveHerdr) when its agent is gone. log: the session's log file, when it was found (sessionLog). agent: the
// agent process it was read from ("<pid> <start>"), so a later read of the same process still weighs this session.
// modelFrom "argv": the model is only the agent's startup --model (no log told it), good enough to revive the session but
// stale after a /model, so a lane never follows it (lane-model.ts leadModel). modelAt: when dori lead last read the model
// from the agent (herdrLeadSession); at moves on every read of the session, also those that read no model (background.ts
// sessionFile), so the model is read again by modelAt (lead-down.ts).
export type HerdrSessionRecord = { readonly session: string; readonly cwd: string; readonly model?: string; readonly modelFrom?: "argv"; readonly modelAt?: string; readonly log?: string; readonly agent?: string; readonly vetted?: true; readonly at: string; readonly previous?: readonly { readonly session: string; readonly cwd: string; readonly log?: string }[] };

const file = (stateDir: string): string => join(stateDir, "herdr-sessions.json");

export const readHerdrSessions = (stateDir: string): Record<string, HerdrSessionRecord> => {
  try {
    return JSON.parse(readFileSync(file(stateDir), "utf8")) as Record<string, HerdrSessionRecord>;
  } catch {
    return {};
  }
};

export const recordHerdrSession = (stateDir: string, pane: string, rec: HerdrSessionRecord): void => {
  mkdirSync(stateDir, { recursive: true });
  const all = readHerdrSessions(stateDir), before = all[pane];
  const sameAgent = before?.agent && before.agent === rec.agent && before.cwd === rec.cwd;
  const history = sameAgent || before?.session === rec.session ? before?.previous ?? [] : [];
  const outgoing = sameAgent && before.session !== rec.session ? [{ session: before.session, cwd: before.cwd, ...(before.log ? { log: before.log } : {}) }] : [];
  const previous = [...new Map([...history, ...outgoing, ...(rec.previous ?? [])].filter((entry) => entry.session !== rec.session).map((entry) => [entry.session, entry])).values()];
  // A read that cannot resolve a model does not erase the last known one (or overwrite it with an empty string).
  // Nor does a startup --model alone (modelFrom argv) replace one a log told.
  const keep = !rec.model || (rec.modelFrom === "argv" && !!before?.model && before.modelFrom !== "argv");
  const model = keep ? before?.model : rec.model;
  const modelFrom = keep ? before?.modelFrom : rec.modelFrom;
  const { modelFrom: _from, ...fields } = rec;
  const modelAt = rec.modelAt ?? before?.modelAt;
  writeFileSync(file(stateDir), JSON.stringify({ ...all, [pane]: { ...fields, ...(model ? { model } : {}), ...(model && modelFrom ? { modelFrom } : {}), ...(modelAt ? { modelAt } : {}), ...(previous.length ? { previous } : {}) } }, null, 1), { mode: 0o600 });
};

const modelOf = (cmd: string): string | undefined => {
  const words = cmd.split(/\s+/);
  const at = words.indexOf("--model");
  return at >= 0 ? words[at + 1] : words.find((w) => w.startsWith("--model="))?.slice("--model=".length);
};

// The log file of session id for an agent started with argv in cwd: its --session <file>, else the file in its own
// --session-dir (omo writes the logs right in it, measured 2026-11-04), else in sessionsDir's folder for cwd. undefined
// when none is there.
export const argvSessionLog = (argv: readonly string[], sessionsDir: string, cwd: string, id: string): string | undefined => {
  const file = flagValue(argv, "--session");
  if (file?.endsWith(`_${id}.jsonl`) && existsSync(resolve(cwd, file))) return resolve(cwd, file);
  const own = flagValue(argv, "--session-dir");
  const dir = own ? resolve(cwd, own) : sessionDirFor(sessionsDir, cwd);
  try {
    const name = readdirSync(dir).find((n) => n.endsWith(`_${id}.jsonl`));
    return name ? join(dir, name) : undefined;
  } catch {
    return undefined;
  }
};

// The log file of session id that the agent at pid runs now: the exact path omo hands its children (PI_SESSION_FILE, read
// as resolveSession reads their PI_SESSION_ID; Windows has no such read; only bash and eval children get it), else what
// the agent's arguments name (argvSessionLog; a --session to another copy of the session goes over the one recorded),
// else the log recorded before for this session (kept): on macOS only the first and the last, the paths known exactly.
export const sessionLog = async (run: Runner, table: readonly Proc[], pid: number, id: string, sessionsDir: string, cwd: string, kept?: string): Promise<string | undefined> => {
  for (const child of process.platform === "win32" ? [] : descendants(table, pid).slice(0, 40)) {
    const file = ENV_FILE.exec(await procEnv(run, child))?.[1];
    if (file?.endsWith(`_${id}.jsonl`) && existsSync(file)) return file;
  }
  const argv = await agentArgv(run, pid, table.find((p) => p.pid === pid)?.cmd ?? "");
  const named = argv ? argvSessionLog(argv, sessionsDir, cwd, id) : undefined;
  if (named) return named;
  return kept?.endsWith(`_${id}.jsonl`) && existsSync(kept) ? kept : undefined;
};

// The model and thinking a session runs now, "<provider>/<model>:<level>", from its log file: omo writes a model_change for
// /model and a thinking_level_change for /thinking (and both at its start), which its command line never shows. undefined
// when the log or those entries cannot be read.
export const sessionModel = (log: string): string | undefined => {
  let text: string;
  try {
    text = readFileSync(log, "utf8");
  } catch {
    return undefined;
  }
  let model: string | undefined;
  let level: string | undefined;
  for (const line of text.split("\n")) {
    if (!line.includes('"model_change"') && !line.includes('"thinking_level_change"')) continue;
    let e: { type?: unknown; provider?: unknown; modelId?: unknown; thinkingLevel?: unknown };
    try {
      e = JSON.parse(line) as typeof e;
    } catch {
      continue;
    }
    if (e.type !== "model_change" && e.type !== "thinking_level_change") continue;
    if (typeof e.provider === "string" && typeof e.modelId === "string") model = `${e.provider}/${e.modelId}`;
    if (e.type === "thinking_level_change" && typeof e.thinkingLevel === "string") level = e.thinkingLevel;
  }
  return model ? `${model}${level ? `:${level}` : ""}` : undefined;
};

// The omo session of a herdr pane: read from its running agent (and recorded) when live, else the recorded one; "" when
// neither tells.
export const herdrLeadSession = async (run: Runner, config: Partial<Pick<DoriConfig, "stateDir" | "sessionsDir">>, pane: string, live: boolean): Promise<string> => {
  const kept = config.stateDir ? readHerdrSessions(config.stateDir)[pane] : undefined;
  if (!live || !config.sessionsDir) return kept?.session ?? "";
  const cwd = (await herdrSessions(run)).find((s) => s.pane === pane)?.path ?? kept?.cwd ?? "";
  const table = await procTable(run);
  // the agent process as pid and start time, so a pid used again by another agent is not the same one
  const identity = async (p: Proc): Promise<string> => `${p.pid} ${process.platform === "win32" ? p.startedAt ?? "" : (await run(["ps", "-o", "lstart=", "-p", String(p.pid)])).out.trim()}`;
  let agent: string | undefined;
  // the session recorded for this same agent process still counts when no child of it shows that session any more
  const seen = async (p: Proc) => {
    agent = await identity(p);
    return kept?.agent === agent ? { id: kept.session, log: kept.log, ...(kept.vetted ? { vetted: true } : {}) } : undefined;
  };
  const hit = await resolveSession(pane, cwd, table, { run, sessionsDir: config.sessionsDir, backend: "herdr", seen });
  // a record from before vetting that only names the live agent's inherited launch session was refused above: not its session
  const agentProc = table.find((p) => p.pid === hit.pid);
  if (!hit.id) return kept && !kept.vetted && agentProc && kept.session === await launchSessionId(run, agentProc) ? "" : kept?.session ?? "";
  // what the session runs now (its log), else the model recorded for this same session (a log that cannot be read does not
  // send it back to the launch one), else what its agent was started with, marked modelFrom argv: a /model since then
  // leaves it stale, so only a revive uses it and a lane never follows it.
  const cmd = table.find((p) => p.pid === hit.pid)?.cmd ?? "";
  const same = kept?.session === hit.id ? kept : undefined;
  const log = hit.pid ? await sessionLog(run, table, hit.pid, hit.id, config.sessionsDir, cwd, same?.log) : same?.log;
  const logged = log ? sessionModel(log) : undefined;
  const model = logged ?? same?.model ?? modelOf(cmd);
  const modelFrom = logged ? undefined : same?.model ? same.modelFrom : model ? "argv" : undefined;
  // recorded on every read, unchanged or not: its time is when it was last checked (lead-down reads again after 10 min)
  const p = table.find((q) => q.pid === hit.pid);
  if (!agent && p) agent = await identity(p);
  const at = new Date().toISOString();
  if (config.stateDir) recordHerdrSession(config.stateDir, pane, { session: hit.id, cwd, ...(model ? { model } : {}), ...(modelFrom ? { modelFrom } : {}), ...(log ? { log } : {}), ...(agent ? { agent } : {}), vetted: true, at, modelAt: at });
  return hit.id;
};

export const omoInputBox = (screen: string): boolean => {
  const lines = screen.split("\n");
  return lines.some((l, i) => l.trimStart().startsWith("❯") && lines.slice(Math.max(0, i - 2), i).some((u) => u.trimStart().startsWith("─")));
};

// Clears the pane before a revived agent starts, so the ended agent's ❯ box is gone before the new one draws. clear needs
// terminfo (a restored TERM=dumb has none and fails), so the terminal's own erase sequence follows when it fails: the
// shell's printf builtin needs neither, and the emulator wipes the screen before the agent's pid can show (review 2 of #453).
export const UNIX_CLEAR = "clear 2>/dev/null || printf '\\033[H\\033[2J\\033[3J'; ";

// Starts the recorded conversation of a herdr pane again in that pane, whose agent is gone (its shell stayed or herdr
// gave the pane back after a restart): omo --session-id resumes an existing session exactly. Waits for omo's ❯ prompt,
// then types prompt (when not "") through type. A line saying what happened.
// A server that just started spawns its restored panes a second or two later (pane_not_found until then), and herdr 0.9.5
// itself starts an omo it recognised (as pi) again with --session <its file> (measured 2026-11-03): the pane is waited
// for, and an agent already running there only gets the prompt.
// lane: the conversation an open lane's record names (dori revive <lane key>). A lane's row is written only once something
// read its session (background.ts sessionFile), so a lane's kept shell after a host reboot often has none (h3-prompt-app
// hc:t3m, e7-e2e-plan-exec hc:t17, 2026-12-02): the lane's record is used only then. A row, where there is one, is the
// agent's own last word (a /new, /resume, sync or adopt since leaves the record older or thinner), so it wins as before:
// every rule that let the record override a row brought back an older conversation somewhere (reviews 2-4 of #547).
// lane.model is the lane's model only when it was chosen (dori launch --model; lane-model.ts laneModel): a recorded model
// alone is not put back, so with none chosen and no defaultModel the agent starts with no --model / --thinking.
export const reviveHerdr = async (run: Runner, clock: Clock, config: Pick<DoriConfig, "stateDir" | "sessionsDir" | "agentCommand" | "defaultModel">, pane: string, prompt: string, type: (pane: string, text: string) => Promise<boolean>, platform: NodeJS.Platform = process.platform, lane?: Pick<HerdrSessionRecord, "session" | "cwd" | "model">): Promise<string> => {
  const rec: Pick<HerdrSessionRecord, "session" | "cwd" | "model" | "log"> | undefined = readHerdrSessions(config.stateDir)[pane] ?? lane;
  if (!rec || !argvSessionId(["--session-id", rec.session])) return `REVIVE_FAIL ${pane}: no omo session recorded for this pane (${file(config.stateDir)})`;
  if (!(await herdrSessions(run)).some((s) => s.pane === pane)) return `REVIVE_FAIL ${pane}: herdr has no such pane (its tab was closed); open a new session instead`;
  for (let i = 0; i < 20 && !(await herdrShellPid(run, pane)); i++) await clock.sleep(1_000);
  let shellReadable = false;
  for (let i = 0; i < 20; i++) {
    if ((await herdrRead(run, pane)).trim()) { shellReadable = true; break; }
    await clock.sleep(250);
  }
  if (!shellReadable) return `REVIVE_FAIL ${pane}: the restored shell stayed unreadable after 5 s; the agent was not started`;
  const restored = await herdrAgentPid(run, pane);
  const read = () => herdrRead(run, pane);
  if (!restored) {
    let selectedHome: Record<string, string>;
    try {
      selectedHome = homeEnv(config);
    } catch (error) {
      // the token env a fresh launch refuses (upstream #219, token stack) is refused here too, before the agent starts
      if (error instanceof TokenFileError) return `REVIVE_FAIL ${pane}: token file refused: ${error.message}`;
      throw error;
    }
    try {
      // the same capability check as a fresh launch: pwsh before 7.5 drops an empty value such as the blanked DORI_SLACK_TOKEN
      await requireHerdrPwsh(run, pane, platform, Object.entries(selectedHome).flatMap(([k, v]) => (v === "" ? [k] : [])));
    } catch (error) {
      if (error instanceof HerdrShellError) return `REVIVE_FAIL ${pane}: ${error.message}`;
      throw error;
    }
    // the configured agentCommand with its own options (a --session-dir included), the recorded session, and, only when a
    // model was chosen (the lane's --model, a configured defaultModel), the model and thinking the session ran last (its
    // log, read now: a /thinking after the last record counts), else the recorded one, else the chosen one. The level goes
    // in as its own --thinking (aoe.ts herdrAgentArgv: omo can start at another level than a :suffix says).
    if (hasSessionSelector(config.agentCommand.slice(1))) return `REVIVE_FAIL ${pane}: agentCommand picks its session itself (${config.agentCommand.join(" ")}); revive needs one without a session selector`;
    const tool = config.agentCommand[0] ?? "omo";
    const log = rec.log && existsSync(rec.log) ? rec.log : argvSessionLog(config.agentCommand, config.sessionsDir, rec.cwd, rec.session);
    const chosen = lane?.model || config.defaultModel;
    const { base, thinking } = chosen ? splitModel((log ? sessionModel(log) : undefined) || rec.model || chosen) : { base: undefined, thinking: undefined };
    let argv: string[];
    try {
      argv = herdrAgentArgv(config.agentCommand, base, thinking, rec.session);
    } catch (error) {
      if (error instanceof ModelTemplateError) return `REVIVE_FAIL ${pane}: ${error.message}`;
      throw error;
    }
    // the screen is cleared first, so a ❯ the ended agent left there is gone before the new one draws
    const clear = process.platform === "win32" ? "Clear-Host; " : UNIX_CLEAR;
    const failed = await paneRuntime(run, pane).start(paneRef(pane), `${clear}${agentLine(argv, { ...selectedHome, PATH: agentPath(tool) })}`).then(() => undefined, (e: unknown) => reasonOf(e));
    if (failed !== undefined) return `REVIVE_FAIL ${pane}: herdr pane run failed: ${failed.slice(0, 160)}`;
  }
  const how = restored ? ` (herdr had started it again, pid ${restored})` : "";
  for (let i = 0; i < 90; i++) {
    // ready once an agent runs in the pane and shows omo's own input box: a ❯ line with the box's ─ border right above it
    // (an echoed command line or a shell prompt drawn as ❯ has no box)
    const screen = (await herdrAgentPid(run, pane)) ? await read() : "";
    if (screen && omoInputBox(screen)) {
      if (!prompt) return `REVIVE_OK ${pane} session ${rec.session}${how}`;
      return (await type(pane, prompt)) ? `REVIVE_OK ${pane} session ${rec.session}${how} (prompt submitted)` : `REVIVE_PROMPT_NOT_SUBMITTED ${pane} session ${rec.session}${how}`;
    }
    await clock.sleep(2_000);
  }
  return `REVIVE_FAIL ${pane}: no running agent with its ❯ prompt within 3 minutes of starting session ${rec.session}`;
};

