import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { herdrAgentArgv } from "../src/aoe.ts";
import { readHerdrSessions, recordHerdrSession } from "../src/herdr-sessions.ts";
import { laneModel, leadModel, resolveLeadModel, withThinking } from "../src/lane-model.ts";
import { reviveTarget } from "../src/lane-revive.ts";
import { launchLane } from "../src/launch.ts";
import { ModelTemplateError, withoutModel } from "../src/model-ref.ts";
import type { Lane } from "../src/registry.ts";
import type { Runner } from "../src/run.ts";
import { depsFor, fakeClock, newWorld, type World } from "./fakes.ts";

// A lane's agent is told --model / --thinking only for a model chosen on purpose (dori launch --model, a configured
// defaultModel); else omo's own settings pick them (owner 2026-12-09, #zzangdori 1580239607159722076).
let world: World;
let dir: string;
beforeEach(() => {
  world = newWorld();
  dir = mkdtempSync(join(tmpdir(), "lane-model-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const LEAD = "kimi-coding/k3.1-pro:max";
const OPUS = "anthropic-subscription/claude-opus-5-5:medium";
const omo = (patch = {}) => depsFor(world, fakeClock(0), dir, { backend: "herdr", leadPane: "w1:p37", ...patch });
const leadRuns = (model: string) => recordHerdrSession(dir, "w1:p37", { session: "lead-sid", cwd: dir, model, at: new Date(0).toISOString() });

test("the lead's model is the one recorded for its pane, and none while nothing is recorded", () => {
  const { config } = omo();
  expect(leadModel(config)).toBeUndefined();
  leadRuns(LEAD);
  expect(leadModel(config)).toBe(LEAD);
  expect(leadModel({ ...config, leadPane: "w9:p9" })).toBeUndefined();
});

test("a model-less rewrite keeps the current pane's last model and leaves the old lead's record alone", () => {
  recordHerdrSession(dir, "w2:p2", { session: "previous-current", cwd: dir, model: LEAD, at: new Date(0).toISOString() });
  recordHerdrSession(dir, "w1:pA", { session: "old-lead", cwd: dir, model: OPUS, at: new Date(0).toISOString() });
  recordHerdrSession(dir, "w2:p2", { session: "new-current", cwd: dir, at: new Date(1).toISOString() });
  const all = readHerdrSessions(dir);
  expect(all["w2:p2"]?.model).toBe(LEAD);
  expect(all["w1:pA"]?.model).toBe(OPUS);
  recordHerdrSession(dir, "w2:p2", { session: "newer-current", cwd: dir, model: "x/startup", modelFrom: "argv", at: new Date(2).toISOString() });
  expect(readHerdrSessions(dir)["w2:p2"]).toMatchObject({ session: "newer-current", model: LEAD });
  expect(readHerdrSessions(dir)["w2:p2"]?.modelFrom).toBeUndefined();
});

test("a lane's next session is told a model chosen now, its own --model, else defaultModel; never a recorded or lead model alone", () => {
  const { config } = omo();
  leadRuns(LEAD);
  const lane = { model: OPUS };
  // a record from before the marker (no modelPinned) counts as not chosen
  expect(laneModel(config, lane)).toBeUndefined();
  expect(laneModel(config, { ...lane, modelPinned: true })).toBe(OPUS);
  expect(laneModel(config, lane, "x/own:high")).toBe("x/own:high");
  expect(laneModel({ defaultModel: LEAD }, lane)).toBe(LEAD);
});

// the agent line each launch ran, found by the lane prompt it carries
const agentLine = (key: string): string => world.calls.find((c) => c.join(" ").includes(`You are the ${key} lane`))?.join(" ") ?? "";

test("launch with no --model and no defaultModel gives the agent neither --model nor --thinking, though the lead's model is recorded; --model and defaultModel do", async () => {
  const brief = join(dir, "brief.md");
  await Bun.write(brief, "# brief\n");
  const deps = omo({ agentCommand: ["omo", "--model", "{model}", "{prompt}"] });
  expect(deps.config.defaultModel).toBeUndefined();
  leadRuns(LEAD);
  let n = 1;
  const run: Runner = async (argv, o) => (argv[1] === "tab" && argv[2] === "create" ? { code: 0, out: JSON.stringify({ result: { root_pane: { pane_id: `w1:p${++n}`, tab_id: `w1:t${n}` } } }), err: "" } : deps.run(argv, o));
  const launch = (key: string, model?: string, patch = {}) => launchLane({ ...deps, config: { ...deps.config, ...patch }, run, readGoal: async () => ({ status: "active" }) }, { noThread: "QA", key, title: key, brief, done: "file /x", cwd: "/tmp", ...(model ? { model } : {}) });
  const plain = (await launch("plain")).lane;
  expect(agentLine("plain")).toContain("omo --session-id ");
  expect(agentLine("plain")).not.toMatch(/--model|--thinking|\{model\}/);
  expect(plain.model).toBeUndefined();
  expect(plain.modelPinned).toBeUndefined();
  // the default agentCommand has no {model} at all
  const bare = (await launch("bare", undefined, { agentCommand: omo().config.agentCommand })).lane;
  expect(agentLine("bare")).not.toMatch(/--model|--thinking/);
  expect(bare.model).toBeUndefined();
  const own = (await launch("own", OPUS)).lane;
  expect(agentLine("own")).toContain("--model anthropic-subscription/claude-opus-5-5 --thinking medium ");
  expect(own).toMatchObject({ model: OPUS, modelPinned: true });
  const configured = (await launch("configured", undefined, { defaultModel: LEAD })).lane;
  expect(agentLine("configured")).toContain("--model kimi-coding/k3.1-pro --thinking max ");
  expect(configured.model).toBe(LEAD);
  expect(configured.modelPinned).toBeUndefined();
});

test("dori revive starts a lane from before the marker with no --model or --thinking, and a lane launched with --model on its model", async () => {
  const deps = omo();
  const revived = async (key: string, pane: string, rec: Partial<Lane>): Promise<string> => {
    await deps.registry.write({ key, title: key, thread: "none", brief: "/b", done: "file /x", cwd: dir, pane, session: "11111111-2222-4333-8444-555555555555", openedAt: new Date(0).toISOString(), model: OPUS, ...rec });
    world.panes = [{ pane_id: pane, workspace_id: "w1", cwd: dir }];
    world.herdrDead = [pane];
    world.screens = { [pane]: "omo\n────────\n❯ \n────────" };
    expect(await reviveTarget(deps, key, "")).toStartWith("REVIVE_OK");
    return world.calls.filter((c) => c[2] === "run" && c[3] === pane).at(-1)?.join(" ") ?? "";
  };
  const legacy = await revived("legacy", "w1:p5", {});
  expect(legacy).toContain("omo --session-id 11111111-2222-4333-8444-555555555555");
  expect(legacy).not.toMatch(/--model|--thinking/);
  const pinned = await revived("pinned", "w1:p6", { modelPinned: true });
  expect(pinned).toContain("--model anthropic-subscription/claude-opus-5-5 --thinking medium");
});

test("an omo agent gets the model's level as its own --thinking, over one of the template; a model with no level leaves the argv as it is", () => {
  expect(withThinking(["omo", "--session-id", "s", "--model", LEAD, "do it"], LEAD)).toEqual(["omo", "--session-id", "s", "--model", "kimi-coding/k3.1-pro", "--thinking", "max", "do it"]);
  expect(withThinking(["omo", "--thinking", "low", `--model=${LEAD}`, "--thinking=high", "p"], LEAD)).toEqual(["omo", "--model=kimi-coding/k3.1-pro", "--thinking", "max", "p"]);
  expect(withThinking(["omo", "--thinking", "low", "--model", "p/m", "x"], "p/m")).toEqual(["omo", "--thinking", "low", "--model", "p/m", "x"]);
});

test("with no model chosen a new herdr or aoe session drops the template's --model {model} and adds no --model or --thinking; a literal option stays", () => {
  expect(herdrAgentArgv(["omo", "--session-dir", "/s", "--model", "{model}", "{prompt}"]).slice(3)).toEqual(["--session-dir", "/s"]);
  expect(herdrAgentArgv(["omo", "--model={model}", "--thinking", "low"], undefined, "high").slice(3)).toEqual(["--thinking", "low"]);
  expect(herdrAgentArgv(["omo", "{prompt}"]).slice(3)).toEqual([]);
  expect(herdrAgentArgv(["omo", "{prompt}"], "p/m", "high").slice(3)).toEqual(["--model", "p/m", "--thinking", "high"]);
});

test("withoutModel drops only an argument that is exactly {model} (with the option before it) or --x={model}; a {model} inside a larger argument refuses the template", () => {
  expect(withoutModel(["omo", "--model", "{model}", "{prompt}"])).toEqual(["omo", "{prompt}"]);
  expect(withoutModel(["omo", "-m", "{model}", "--model={model}", "-x=keep", "{prompt}"])).toEqual(["omo", "-x=keep", "{prompt}"]);
  expect(withoutModel(["run", "{model}", "{prompt}"])).toEqual(["run", "{prompt}"]);
  expect(withoutModel(["tool", "--verbose", "{model}", "{prompt}"])).toEqual(["tool", "--verbose", "{prompt}"]);
  for (const t of [["sh", "-c", "omo --model {model} {prompt}"], ["omo", "--model", "p/{model}"], ["omo", "--model=x-{model}"]]) {
    expect(() => withoutModel(t)).toThrow(ModelTemplateError);
    expect(() => withoutModel(t)).toThrow(/^AGENT_COMMAND_MODEL_EMBEDDED agentCommand argument ".*\{model\}.*" holds \{model\} inside it/);
  }
});

test("launch with no model chosen refuses an agentCommand whose {model} sits inside a larger argument before any thread, brief or tab", async () => {
  const brief = join(dir, "brief.md");
  await Bun.write(brief, "# brief\n");
  const deps = omo({ agentCommand: ["sh", "-c", "omo --model {model} {prompt}"] });
  let opened = 0;
  const failure = await launchLane({ ...deps, readGoal: async () => ({ status: "active" }), openThread: async () => `discord:${++opened}` }, { thread: "new", key: "embedded", title: "embedded", brief, done: "file /x", cwd: "/tmp" }).catch((e: unknown) => e);
  expect(failure).toBeInstanceOf(ModelTemplateError);
  expect(opened).toBe(0);
  expect(await Bun.file(brief).text()).toBe("# brief\n");
  expect(world.calls.some((c) => c[1] === "tab" && c[2] === "create")).toBe(false);
  expect(await deps.registry.read("embedded")).toBeNull();
});

test("the lead's model of now is its recorded one; an aoe lead with none recorded has none", async () => {
  const { config, run } = omo();
  leadRuns(OPUS);
  expect(await resolveLeadModel(run, config)).toBe(OPUS);
  rmSync(join(config.stateDir, "herdr-sessions.json"), { force: true });
  expect(await resolveLeadModel(run, { ...config, backend: "aoe" })).toBeUndefined();
});
