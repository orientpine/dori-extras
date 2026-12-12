import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { FlowDeps } from "../src/done-flow.ts";
import { procTable, resolveSession } from "../src/session-id.ts";
import { depsFor, fakeClock, newWorld, withState, type World } from "./fakes.ts";

// The session the lead's agent runs after a handover, when the hc core it runs in was started in the old lead's shell, so the
// agent, its monitors and its provider inherited the old lead's PI_SESSION_ID (MooDori hc:t1, 2026-11-11). Only the shells of
// omo's bash tools and its kernels are handed the session it runs; a monitor carries SENPI_MONITOR_ID.
const T0 = Date.parse("2026-01-01T12:00:00.000Z");
const MIN = 60_000;
const LEAD = "aoe_Dori_0a1b2c3d";
const SID = "40ccbe13-33d4-4c1e-9d0e-0123456789ab";
const NEW_SID = "51ddcf24-44e5-4d2d-8eaf-1234567890ab";
const iso = (ms: number) => new Date(ms).toISOString();

let state: ReturnType<typeof withState>;
let world: World;
let inbox: string;
let transcript: string;
beforeEach(() => {
  state = withState();
  world = newWorld();
  world.aoe = [{ id: "0a1b2c3d4e5f6a7b", title: "Dori", path: "/home/test/dori", tool: "omo", profile: "main" }];
  world.tmux = [LEAD];
  world.agentStart = new Date(T0 - 300 * MIN).toString();
  world.screen = "❯ \n Claude │ pool\n(OmO) mem:repo just now ◉ watching 5: Dori inbox";
  const dir = join(state.dir, "sessions", "--home-test-dori--");
  mkdirSync(dir, { recursive: true });
  transcript = join(dir, `2026-01-01T07-00-00-000Z_${SID}.jsonl`);
  writeFileSync(transcript, `${JSON.stringify({ type: "session", id: SID, timestamp: iso(T0 - 300 * MIN) })}\n`);
  inbox = join(state.dir, "inbox.jsonl");
});
afterEach(() => state.done());

const deps = (ms: number): FlowDeps => depsFor(world, fakeClock(ms), state.dir, { backend: "aoe", leadPane: LEAD, sessionsDir: join(state.dir, "sessions") });
const NEXT = () => join(state.dir, "sessions", "--home-test-dori--", `2026-01-01T12-13-00-000Z_${NEW_SID}.jsonl`);
// the agent and its children, each child's environment after its command (ps eww), the old SID's log written last
const lead = (agent: string, children: readonly (readonly [string, string])[], agentEnv = `PI_SESSION_ID=${SID} PI_SESSION_FILE=${transcript}`): FlowDeps["run"] => {
  const next = NEXT();
  writeFileSync(next, `${JSON.stringify({ type: "session", id: NEW_SID, timestamp: iso(T0 + 13 * MIN) })}\n`);
  utimesSync(next, new Date(T0 + 14 * MIN), new Date(T0 + 14 * MIN));
  utimesSync(transcript, new Date(T0 + 15 * MIN), new Date(T0 + 15 * MIN));
  world.ps = `10 1 /bin/bash /tmp/aoe-pane-env\n11 10 ${agent}\n${children.map(([cmd], i) => `${12 + i} 11 ${cmd}`).join("\n")}\n`;
  const base = deps(T0 + 20 * MIN);
  return async (argv, opts) => {
    const at = Number(argv.at(-1)) - 12;
    if (argv[0] !== "ps" || argv[1] !== "eww") return base.run(argv, opts);
    const child = children[at];
    return { code: 0, out: child ? `${child[0]} ${child[1]}` : `${agent} ${agentEnv}`, err: "" };
  };
};
const inherited = () => `PI_SESSION_ID=${SID} PI_SESSION_FILE=${transcript}`;

const core = () => lead("/x/senpi/dist/bundle/cli.js --continue", [
  [`/bin/bash -c tail -n 0 -F ${inbox}`, `${inherited()} SENPI_MONITOR_ID=mon_A`],
  ["/x/claude-agent-sdk-linux-arm64/claude --output-format stream-json", `${inherited()} SENPI_MONITOR_ID=mon_CORE`],
  ["/bin/bash -c bun test", `PI_SESSION_ID=${NEW_SID} PI_SESSION_FILE=${NEXT()} SENPI_MONITOR_ID=mon_CORE`],
], `${inherited()} SENPI_MONITOR_ID=mon_CORE`);

test("dori lead's session in a core a monitor started is the one the bash tool names, not the inherited one", async () => {
  const run = core();
  const hit = await resolveSession(LEAD, "/home/test/dori", await procTable(run), { run, sessionsDir: join(state.dir, "sessions"), backend: "aoe" });
  expect(hit.id).toBe(NEW_SID);
});
