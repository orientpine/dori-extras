import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { watchTick } from "../src/done-flow.ts";
import { RESUME_TEXT } from "../src/lead-limit.ts";
import { depsFor, fakeClock, newWorld, sent, withState, type World } from "./fakes.ts";

const T0 = Date.parse("2026-01-01T12:00:00.000Z");
const MIN = 60_000;
const OLD = "40ccbe13-33d4-4c1e-9d0e-0123456789ab";
const NEW = "11111111-1111-1111-1111-111111111111";
const PANE = "aoe_Dori_0a1b2c3d";
const iso = (ms: number) => new Date(ms).toISOString();
const line = (o: object) => `${JSON.stringify(o)}\n`;

let state: ReturnType<typeof withState>;
let world: World;
beforeEach(() => {
  state = withState();
  world = newWorld();
  world.aoe = [{ id: "0a1b2c3d4e5f6a7b", title: "Dori", path: "/home/test/dori", tool: "omo", profile: "main" }];
  world.tmux = [PANE];
  world.screen = "❯ \n";
});
afterEach(() => state.done());

test("after /clear the limit-lifted wake reads the lead's current session, not the healthy one argv still names", async () => {
  // Given: argv names the old session (healthy reply); the same-title session started by /clear ended on a usage-limit error whose retry time has passed
  const sessionsDir = join(state.dir, "sessions");
  const dir = join(sessionsDir, "--home-test-dori--");
  mkdirSync(dir, { recursive: true });
  const oldFile = join(dir, `2026-01-01T10-00-00-000Z_${OLD}.jsonl`);
  const newFile = join(dir, `2026-01-01T10-30-00-000Z_${NEW}.jsonl`);
  writeFileSync(oldFile, line({ type: "session_info", timestamp: iso(T0 - 100 * MIN), name: "Dori" }) + line({ timestamp: iso(T0 - 60 * MIN), type: "message", message: { role: "assistant", content: [], stopReason: "stop" } }));
  writeFileSync(newFile, line({ type: "session", timestamp: iso(T0 - 50 * MIN), id: NEW }) + line({ type: "session_info", timestamp: iso(T0 - 49 * MIN), name: "Dori" }) + line({ timestamp: iso(T0 - 30 * MIN), type: "message", message: { role: "assistant", content: [], stopReason: "error", errorMessage: "All Claude accounts are blocked. Soonest automatic retry: 2026-01-01T11:45:00Z" } }));
  utimesSync(oldFile, new Date(T0 - 60 * MIN), new Date(T0 - 60 * MIN));
  utimesSync(newFile, new Date(T0 - 30 * MIN), new Date(T0 - 30 * MIN));
  world.ps = `10 1 /bin/bash /tmp/aoe-pane-env\n11 10 /x/senpi/dist/bundle/cli.js --session-id ${OLD}\n`;
  const base = depsFor(world, fakeClock(T0), state.dir, { backend: "aoe", leadPane: PANE });
  // When
  const out = await watchTick({ ...base, config: { ...base.config, sessionsDir }, readGoal: async () => ({ status: "active" }) });
  // Then
  expect(out.filter((l) => l.startsWith("LIMIT_RESUME_WOKE"))).toEqual([`LIMIT_RESUME_WOKE lead ${PANE} limit error since ${iso(T0 - 30 * MIN)}, retry 2026-01-01T11:45:00.000Z passed; SUBMITTED`]);
  expect(sent(world)).toContain(RESUME_TEXT);
});
