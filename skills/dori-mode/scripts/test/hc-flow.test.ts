import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openAoeSession, paneLife } from "../src/aoe.ts";
import { recordHerdrSession, reviveHerdr } from "../src/herdr-sessions.ts";
import { reviveTarget } from "../src/lane-revive.ts";
import { submitToPane } from "../src/panes.ts";
import { depsFor, fakeClock, newWorld } from "./fakes.ts";
import { CORE, flowRig, restartCore, SESSION } from "./hc-flow-rig.ts";

let dir: string;
const ENV = ["PATH", "DORI_RUNTIME", "DORI_ENV_FILE", "HC_SESSION", "HC_FLOW_ROOT"] as const;
let saved: (string | undefined)[];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hc-flow-"));
  saved = ENV.map((k) => process.env[k]);
  process.env["PATH"] = `${dir}:${process.env["PATH"]}`;
  process.env["DORI_RUNTIME"] = "hc";
  process.env["DORI_ENV_FILE"] = join(dir, "dori.env");
  process.env["HC_SESSION"] = "wrong-caller-core";
  process.env["HC_FLOW_ROOT"] = dir;
  writeFileSync(join(dir, "dori.env"), `HC_SESSION=${CORE}\nDORI_LEAD_TMUX=hc:t1\n`);
});
afterEach(() => {
  ENV.forEach((k, i) => {
    if (saved[i] === undefined) delete process.env[k];
    else process.env[k] = saved[i];
  });
  rmSync(dir, { recursive: true, force: true });
});

const setup = () => {
  const rig = flowRig(dir);
  const base = depsFor(newWorld(), fakeClock(Date.parse("2026-11-09T00:00:00Z")), dir, { runtime: "hc", backend: "herdr", leadPane: "hc:t1", sessionsDir: join(dir, "sessions") });
  return { rig, deps: { ...base, run: rig.run, clock: { ...base.clock, sleep: async () => {} } } };
};

test("hc core restart restores a kept shell and revive resumes its recorded conversation with SUBMITTED text", async () => {
  // Given: a lead opened through the hc runtime, with its conversation recorded before the core restarts.
  const { rig, deps } = setup();
  const pane = await openAoeSession(rig.run, deps.clock, { backend: "herdr", title: "kept-lead", cwd: "/w", tool: "omo", agentCommand: ["omo"], model: "p/m", workspace: "lead-group" });
  recordHerdrSession(dir, pane, { session: SESSION, cwd: "/w", model: "p/recorded", at: new Date(0).toISOString() });
  restartCore(dir);
  expect(await paneLife(rig.run, pane)).toEqual({ live: false, how: "dead", status: -1 });
  const submitted: string[] = [];
  // When: recovery starts the recorded session in that same shell and uses the real submission path.
  const line = await reviveHerdr(rig.run, deps.clock, deps.config, pane, "[DORI] resume work", async (p, text) => {
    const result = await submitToPane(rig.run, deps.clock, deps.config, p, text);
    submitted.push(result.status);
    return result.status === "SUBMITTED";
  });
  // Then: the session, terminal identity and submitted message survive recovery; a recorded model alone is not put back (omo's settings pick).
  expect(line).toBe(`REVIVE_OK ${pane} session ${SESSION} (prompt submitted)`);
  expect(submitted).toEqual(["SUBMITTED"]);
  expect(rig.read().terminals["t2"]?.foreground?.argv).toEqual(["omo", "--session-id", SESSION]);
  expect(rig.read().sent.at(-1)).toEqual({ id: "t2", text: "[DORI] resume work" });
  expect(await paneLife(rig.run, pane)).toEqual({ live: true });
  expect(rig.read().terminals["t2"]?.labels["dori.group"]).toBe("lead-group");
});

// 2026-12-02: after a host reboot hc gave Jjangdori's h3-prompt-app (hc:t3m) and GongDori's e7-e2e-plan-exec (hc:t17) back
// as plain shells, and dori revive <key> failed: the pane table (herdr-sessions.json) only holds a lane's row once something
// read its session, while the lane record always holds it.
test("revive <lane key> resumes the lane record's session in its kept hc shell when the pane table has no row for it", async () => {
  // Given: a lane opened through the hc runtime whose core restarted; the pane table has no row for it
  const { rig, deps } = setup();
  const pane = await openAoeSession(rig.run, deps.clock, { backend: "herdr", title: "h3-prompt-app", cwd: "/w", tool: "omo", agentCommand: ["omo"], model: "p/m", workspace: "lanes" });
  const lane = "7369cf60-f229-43ab-8c11-3e58c21b60da";
  await deps.registry.write({ key: "h3-prompt-app", title: "H3", thread: "discord:1", brief: "/b.md", done: "file /d", openedAt: new Date(0).toISOString(), pane, session: lane, cwd: "/w", model: "p/lane", modelPinned: true }, { relocate: true });
  restartCore(dir);
  // When
  const line = await reviveTarget(deps, "h3-prompt-app", "");
  // Then: the lane's own conversation and chosen (--model) model start in that same shell
  expect(line).toBe(`REVIVE_OK ${pane} session ${lane}`);
  expect(Object.values(rig.read().terminals).at(-1)?.foreground?.argv).toEqual(["omo", "--session-id", lane, "--model", "p/lane"]);
});

test("revive <lane key> keeps the pane's row where there is one: a sync wrote an older session, or the lane was adopted after it", async () => {
  const [A, B] = ["7369cf60-f229-43ab-8c11-3e58c21b60da", "00287d7b-0078-4110-8b2c-85a85cb2c437"];
  const agent = "41 Mon Dec  1 00:00:00 2026";
  for (const how of ["sync", "adopt"] as const) {
    rmSync(join(dir, "herdr-sessions.json"), { force: true });
    const { rig, deps } = setup();
    const pane = await openAoeSession(rig.run, deps.clock, { backend: "herdr", title: "h3-prompt-app", cwd: "/w", tool: "omo", agentCommand: ["omo"], model: "p/m", workspace: "lanes" });
    const base = { key: "h3-prompt-app", title: "H3", thread: "discord:1", brief: "/b.md", done: "file /d", pane, cwd: "/w" };
    if (how === "sync") {
      // Given: a lane launched on A whose agent moved to B (dori sync --write put B in the lane record) and then to C,
      // which the pane's row recorded for the same agent (review 3 of #547)
      await deps.registry.write({ ...base, openedAt: new Date(1_000).toISOString(), session: A, model: "p/lane", modelPinned: true }, { relocate: true });
      recordHerdrSession(dir, pane, { session: A, cwd: "/w", agent, vetted: true, at: new Date(2_000).toISOString() });
      await deps.registry.write({ ...(await deps.registry.read(base.key))!, session: B, sessionVia: "env" });
      recordHerdrSession(dir, pane, { session: SESSION, cwd: "/w2", model: "p/row", agent, vetted: true, at: new Date(3_000).toISOString() });
    } else {
      // Given: a pane whose row was read in /w2, adopted as a lane later (a new openedAt, the default cwd, no model) and
      // synced to the same session (review 4 of #547)
      recordHerdrSession(dir, pane, { session: SESSION, cwd: "/w2", model: "p/row", agent, vetted: true, at: new Date(1_000).toISOString() });
      await deps.registry.write({ ...base, openedAt: new Date(5_000).toISOString(), session: SESSION }, { relocate: true });
    }
    restartCore(dir);
    // When / Then: the row's conversation comes back, as on a pane with no lane, and its model only for a lane whose model was chosen
    expect(await reviveTarget(deps, "h3-prompt-app", "")).toBe(`REVIVE_OK ${pane} session ${SESSION}`);
    expect(Object.values(rig.read().terminals).at(-1)?.foreground?.argv).toEqual(["omo", "--session-id", SESSION, ...(how === "sync" ? ["--model", "p/row"] : [])]);
  }
});

test("revive names a gone hc terminal and types nothing even when its conversation is recorded", async () => {
  // Given: a recorded conversation whose terminal was removed.
  const { rig, deps } = setup();
  recordHerdrSession(dir, "hc:t9", { session: SESSION, cwd: "/w", at: new Date(0).toISOString() });
  // When
  const line = await reviveHerdr(rig.run, deps.clock, deps.config, "hc:t9", "[DORI] resume work", async (p, text) => (await submitToPane(rig.run, deps.clock, deps.config, p, text)).status === "SUBMITTED");
  // Then
  expect(line).toStartWith("REVIVE_FAIL hc:t9: herdr has no such pane");
  expect(rig.read().sent).toEqual([]);
  expect(existsSync(join(dir, "wrong-caller-core.json"))).toBe(false);
});
