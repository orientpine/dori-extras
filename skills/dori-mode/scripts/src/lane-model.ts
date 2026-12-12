import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { DoriConfig } from "./config.ts";
import { argvSessionLog, herdrLeadSession, readHerdrSessions, sessionModel } from "./herdr-sessions.ts";
import { splitModel } from "./model-ref.ts";
import type { Lane } from "./registry.ts";
import type { Runner } from "./run.ts";

// A lane's agent starts with --model / --thinking only for a model chosen on purpose (dori launch --model, a configured
// defaultModel). Else none: omo's own settings (~/.omo/agent/settings.json) pick them (owner 2026-12-09, #zzangdori
// 1580239607159722076: "Omo 기본 설정 파일 대로 모든 모델 설정 따라").

// The model and thinking the lead runs now ("<provider>/<model>:<level>"), as dori lead and dori watch's lead check last
// read it from its session (herdr-sessions.json); undefined while none is recorded (an aoe lead, a lead not read yet) or
// only its startup --model is (modelFrom argv: stale after a /model).
export const leadModel = (config: Pick<DoriConfig, "stateDir" | "leadPane">): string | undefined => {
  const rec = config.leadPane ? readHerdrSessions(config.stateDir)[config.leadPane] : undefined;
  return rec?.modelFrom === "argv" ? undefined : rec?.model || undefined;
};

// The model a lane's new session is told to start with: the one chosen now, else the lane's own when it was chosen
// (modelPinned; a record from before the marker counts as not chosen), else a configured defaultModel; undefined when none
// was chosen, so the agent starts with no --model and no --thinking.
export const laneModel = (config: Pick<DoriConfig, "defaultModel">, lane: Pick<Lane, "model" | "modelPinned">, chosen?: string): string | undefined =>
  chosen || (lane.modelPinned ? lane.model : undefined) || config.defaultModel || undefined;

// The model omo starts a session on when none is given: "<defaultProvider>/<defaultModel>" of its settings.json, in its
// agent dir (the parent of sessionsDir, ~/.omo/agent by default); undefined when that file names no model (omo then
// uses its built-in default, which dori cannot read).
export const omoDefaultModel = (config: Pick<DoriConfig, "sessionsDir">): string | undefined => {
  let settings: { readonly defaultProvider?: unknown; readonly defaultModel?: unknown };
  try {
    settings = JSON.parse(readFileSync(join(dirname(config.sessionsDir), "settings.json"), "utf8"));
  } catch {
    return undefined;
  }
  const { defaultProvider: provider, defaultModel: model } = settings;
  if (typeof model !== "string" || !model) return undefined;
  return model.includes("/") || typeof provider !== "string" || !provider ? model : `${provider}/${model}`;
};

// The model a lane runs on now, for what needs its family (the merge gate's reviewer of another family): the one it was
// told, else the last its session log shows, else a configured defaultModel, else omo's settings.json default (what a
// lane with no model starts on), else the lead's (an approximation: a /model in the lead moves it); undefined when
// nothing tells.
export const runningModel = (config: Pick<DoriConfig, "agentCommand" | "sessionsDir" | "defaultCwd" | "defaultModel" | "stateDir" | "leadPane">, lane?: Pick<Lane, "model" | "session" | "cwd"> | null): string | undefined => {
  const log = lane?.session ? argvSessionLog(config.agentCommand, config.sessionsDir, lane.cwd ?? config.defaultCwd, lane.session) : undefined;
  return lane?.model || (log ? sessionModel(log) : undefined) || config.defaultModel || omoDefaultModel(config) || leadModel(config);
};

// An omo agent's argv with a model's level as its own --thinking, (aoe.ts herdrAgentArgv: omo
// can start at another level than a :suffix says): "--model p/m:high" becomes "--model p/m --thinking high", and a
// --thinking of the template gives way. A model with no level leaves the argv as it is.
export const withThinking = (argv: readonly string[], model: string): string[] => {
  const { base, thinking } = splitModel(model);
  if (!thinking) return [...argv];
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? "";
    if (a === "--thinking") i++;
    else if (a.startsWith("--thinking=")) continue;
    else if (a === "--model" && argv[i + 1] === model) {
      out.push(a, base, "--thinking", thinking);
      i++;
    } else if (a === `--model=${model}`) out.push(`--model=${base}`, "--thinking", thinking);
    else out.push(a);
  }
  return out;
};

// The lead's model of now, for the backlog's quota check when no defaultModel is configured: a lane then runs on omo's own
// pick, the same settings the lead runs on. On herdr the lead's session is read again first (dori lead's read: its log, so
// a /model since the last record counts), and the record decides; undefined when neither tells. A read that fails leaves
// the record as it was, and only with no model in it does its error count. aoe records no lead model.
export const resolveLeadModel = async (run: Runner, config: Pick<DoriConfig, "backend" | "stateDir" | "sessionsDir" | "leadPane">): Promise<string | undefined> => {
  if (config.backend !== "herdr") return leadModel(config);
  if (!config.leadPane) return undefined;
  const failed = await herdrLeadSession(run, config, config.leadPane, true).then(() => undefined, (e: unknown) => e);
  const model = leadModel(config);
  if (!model && failed !== undefined) throw failed;
  return model;
};
