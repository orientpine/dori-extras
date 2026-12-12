import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sessionFile } from "../src/background.ts";
import { makeBacklogDeps } from "../src/cli-deps-backlog.ts";
import { herdrLeadSession, readHerdrSessions, recordHerdrSession } from "../src/herdr-sessions.ts";
import { leadModel } from "../src/lane-model.ts";
import { leadDownTick } from "../src/lead-down.ts";
import type { Runner } from "../src/run.ts";
import { sessionDirFor } from "../src/session-id.ts";
import { depsFor, fakeClock, fakeRunner, newWorld, type World } from "./fakes.ts";

// The lead's model as dori lead records it: its session log decides, a startup --model never does (owner 2026-11-11). A
// lane no longer starts on it (owner 2026-12-09: omo's settings pick); the backlog's quota check still reads it when no
// defaultModel is configured.
let world: World;
let dir: string;
beforeEach(() => {
  world = newWorld();
  dir = mkdtempSync(join(tmpdir(), "lead-model-missing-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const LEAD = "kimi-coding/k3.1-pro:max";
const OPUS = "anthropic-subscription/claude-opus-5-5:medium";
const omo = (patch = {}) => depsFor(world, fakeClock(0), dir, { backend: "herdr", leadPane: "w1:p37", ...patch });
const readsLogs = process.platform === "linux" || process.platform === "win32";

// A live lead w2:p2 started with --model startup, whose session log (PI_SESSION_FILE) is log; a new tab opens as w2:p9.
const liveLead = (base: Runner, id: string, log: string, startup = "kimi-coding/k3.1-pro"): Runner => {
  world.panes = [{ pane_id: "w2:p2", workspace_id: "w2", cwd: dir }];
  world.ps = `4000 1 -bash\n4001 4000 omo --session-id ${id} --model ${startup}\n4002 4001 python3 -u prelude.py`;
  return async (argv, o) => {
    if (argv[0] === "ps" && argv[1] === "eww" && argv.at(-1) === "4002") return { code: 0, out: `python3 -u prelude.py PI_SESSION_ID=${id} PI_SESSION_FILE=${log}`, err: "" };
    if (argv[1] === "tab" && argv[2] === "create") return { code: 0, out: JSON.stringify({ result: { root_pane: { pane_id: "w2:p9", tab_id: "w2:t9" } } }), err: "" };
    return base(argv, o);
  };
};
const ID = "11111111-2222-4333-8444-666666666666";
const changes = (...models: readonly [string, string][]): string => models.map(([m, level]) => { const [provider, modelId] = m.split("/"); return `${JSON.stringify({ type: "model_change", provider, modelId })}\n${JSON.stringify({ type: "thinking_level_change", thinkingLevel: level, provider, modelId })}\n`; }).join("");

test("dori lead records the model the lead's session log changed to with /model; a startup --model alone is marked argv and no lane follows it", async () => {
  const config = omo({ leadPane: "w2:p2", sessionsDir: join(dir, "sessions") }).config;
  const log = join(dir, `2026-11-11T00-00-00-000Z_${ID}.jsonl`);
  writeFileSync(log, changes(["kimi-coding/k3.1-pro", "max"], ["anthropic-subscription/claude-opus-5-5", "medium"]));
  await herdrLeadSession(liveLead(omo().run, ID, log), config, "w2:p2", true);
  expect(readHerdrSessions(dir)["w2:p2"]?.model).toBe(OPUS);
  rmSync(join(dir, "herdr-sessions.json"));
  await herdrLeadSession(liveLead(omo().run, ID, join(dir, `gone_${ID}.jsonl`)), config, "w2:p2", true);
  expect(readHerdrSessions(dir)["w2:p2"]).toMatchObject({ session: ID, model: "kimi-coding/k3.1-pro", modelFrom: "argv" });
  expect(leadModel(config)).toBeUndefined();
  writeFileSync(log, changes(["anthropic-subscription/claude-opus-5-5", "medium"]));
  await herdrLeadSession(liveLead(omo().run, ID, log), config, "w2:p2", true);
  expect(readHerdrSessions(dir)["w2:p2"]?.modelFrom).toBeUndefined();
  expect(leadModel(config)).toBe(OPUS);
});

// review 5 of #460: a --continue lead that inherited ID and shows no session now; a record from before vetting named ID
test("dori lead does not fall back to a record it just refused as only the live agent's inherited launch session", async () => {
  const config = omo({ leadPane: "w2:p2", sessionsDir: join(dir, "sessions") }).config;
  recordHerdrSession(dir, "w2:p2", { session: ID, cwd: dir, at: new Date(0).toISOString() });
  const base = liveLead(omo().run, ID, join(dir, `gone_${ID}.jsonl`));
  world.ps = "4000 1 -bash\n4001 4000 omo --continue\n";
  const run: Runner = async (argv, o) => argv[0] === "ps" && argv[1] === "eww" && argv.at(-1) === "4001" ? { code: 0, out: `omo --continue PI_SESSION_ID=${ID}`, err: "" } : base(argv, o);
  expect(await herdrLeadSession(run, config, "w2:p2", true)).toBe("");
});

test("the backlog checks the quota of a configured defaultModel's provider, else of the model a blank lead record resolves to from the transcript", async () => {
  const deps = omo({ leadPane: "w2:p2", sessionsDir: join(dir, "sessions") });
  const log = join(dir, `2026-11-11T00-00-00-000Z_${ID}.jsonl`);
  writeFileSync(log, changes(["anthropic-subscription/claude-opus-5-5", "medium"]));
  writeFileSync(join(dir, "credential-pool-state.json"), JSON.stringify({ providers: { "anthropic-subscription": { lanes: { a: { slots: { s: { blockedUntil: Date.now() + 3_600_000 } } } } } } }));
  recordHerdrSession(dir, "w2:p2", { session: ID, cwd: dir, at: new Date(0).toISOString() });
  const { backlogDeps } = makeBacklogDeps({ config: deps.config, deps: { ...deps, run: liveLead(deps.run, ID, log) }, discordToken: undefined });
  expect(await backlogDeps().limited()).toContain("no anthropic-subscription account is free");
  const configured = makeBacklogDeps({ config: { ...deps.config, defaultModel: LEAD }, deps: { ...deps, run: liveLead(deps.run, ID, log) }, discordToken: undefined });
  expect(await configured.backlogDeps().limited()).toBeUndefined();
});

test("with no defaultModel and no lead model (an aoe lead records none) the backlog checks no quota and does not hold the start", async () => {
  writeFileSync(join(dir, "credential-pool-state.json"), JSON.stringify({ providers: { "anthropic-subscription": { lanes: { a: { slots: { s: { blockedUntil: Date.now() + 3_600_000 } } } } } } }));
  for (const backend of ["aoe", "herdr"] as const) {
    const deps = omo({ backend, leadPane: "w2:p2", sessionsDir: join(dir, "sessions") });
    expect(deps.config.defaultModel).toBeUndefined();
    const { backlogDeps } = makeBacklogDeps({ config: deps.config, deps, discordToken: undefined });
    expect(await backlogDeps().limited()).toBeUndefined();
  }
});

test("with no defaultModel the backlog checks the quota of omo's settings.json default (defaultProvider/defaultModel) before the lead's model", async () => {
  writeFileSync(join(dir, "credential-pool-state.json"), JSON.stringify({ providers: { "anthropic-subscription": { lanes: { a: { slots: { s: { blockedUntil: Date.now() + 3_600_000 } } } } } } }));
  writeFileSync(join(dir, "settings.json"), JSON.stringify({ defaultProvider: "anthropic-subscription", defaultModel: "claude-opus-5-5", defaultThinkingLevel: "max" }));
  recordHerdrSession(dir, "w2:p2", { session: ID, cwd: dir, model: LEAD, at: new Date(0).toISOString() });
  for (const backend of ["aoe", "herdr"] as const) {
    const deps = omo({ backend, leadPane: "w2:p2", sessionsDir: join(dir, "sessions") });
    const { backlogDeps } = makeBacklogDeps({ config: deps.config, deps, discordToken: undefined });
    expect(await backlogDeps().limited()).toContain("no anthropic-subscription account is free");
  }
  writeFileSync(join(dir, "settings.json"), JSON.stringify({ defaultThinkingLevel: "max" }));
  const herdr = omo({ leadPane: "w2:p2", sessionsDir: join(dir, "sessions") });
  expect(await makeBacklogDeps({ config: herdr.config, deps: herdr, discordToken: undefined }).backlogDeps().limited()).toBeUndefined();
});

test.if(readsLogs)("a /model reaches the lead's record within 10 minutes though owner-row session reads keep rewriting its time", async () => {
  const id = "11111111-2222-4333-8444-555555555555";
  const patch = { backend: "herdr" as const, leadPane: "w1:p1", leadReviveMin: 5, sessionsDir: dir };
  const logDir = sessionDirFor(dir, dir);
  mkdirSync(logDir, { recursive: true });
  const log = join(logDir, `2026-11-11T07-00-00-000Z_${id}.jsonl`);
  const entry = (e: object) => `${JSON.stringify(e)}\n`;
  writeFileSync(log, entry({ type: "session", id, cwd: dir }) + entry({ type: "model_change", provider: "p", modelId: "m" }) + entry({ type: "thinking_level_change", thinkingLevel: "high", provider: "p", modelId: "m" }));
  world.panes = [{ pane_id: "w1:p1", workspace_id: "w1", cwd: dir }];
  world.ps = `4000 1 -bash\n4001 4000 omo --session-id ${id} --model p/m:high`;
  world.agentStart = "Wed Nov 11 07:00:00 2026";
  const t0 = Date.parse("2026-11-11T07:00:00Z");
  try {
    setSystemTime(new Date(t0));
    await leadDownTick(depsFor(world, fakeClock(t0), dir, patch));
    expect(readHerdrSessions(dir)["w1:p1"]?.model).toBe("p/m:high");
    appendFileSync(log, entry({ type: "model_change", provider: "p", modelId: "n" }) + entry({ type: "thinking_level_change", thinkingLevel: "low", provider: "p", modelId: "n" }));
    // 11 minutes on, an owner row's lead-limit check reads the lead's session (background.ts sessionFile) just before the tick
    const later = t0 + 11 * 60_000;
    setSystemTime(new Date(later));
    await sessionFile(fakeRunner(world), dir, "w1:p1", dir, undefined, dir);
    expect(Date.parse(readHerdrSessions(dir)["w1:p1"]?.at ?? "")).toBe(later);
    await leadDownTick(depsFor(world, fakeClock(later), dir, patch));
    expect(readHerdrSessions(dir)["w1:p1"]?.model).toBe("p/n:low");
  } finally {
    setSystemTime();
  }
});
