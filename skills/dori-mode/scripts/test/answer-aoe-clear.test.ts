import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { FlowDeps } from "../src/done-flow.ts";
import { sessionFile } from "../src/background.ts";
import { reconcileRows } from "../src/missed-answers.ts";
import { procTable, sessionDirFor } from "../src/session-id.ts";
import { depsFor, fakeClock, newWorld, withState } from "./fakes.ts";

test.each(["clear", "custom-log", "unrelated"])("aoe send then %s with a new child survives the first answer reconciliation", async (kind) => {
  const state = withState(), at = Date.parse("2026-01-01T12:00:00Z"), min = 60_000;
  const old = "11111111-1111-1111-1111-111111111111", current = "22222222-2222-2222-2222-222222222222";
  const pane = "aoe_Dori_0a1b2c3d", cwd = "/home/test/dori", sessionsDir = join(state.dir, "sessions");
  const dir = kind === "custom-log" ? join(state.dir, "custom logs") : sessionDirFor(sessionsDir, cwd), cleared = kind !== "unrelated";
  mkdirSync(dir, { recursive: true });
  const oldPath = join(dir, `2026-01-01T11-59-00-000Z_${old}.jsonl`), currentPath = join(dir, `2026-01-01T12-03-00-000Z_${current}.jsonl`);
  const first = "1569339203593044020", second = "1569339203593044021";
  writeFileSync(oldPath, [
    { type: "session", id: old, cwd, timestamp: new Date(at - min).toISOString() },
    { type: "session_info", name: "Dori" },
    { type: "message", timestamp: new Date(at + 2 * min).toISOString(), message: { role: "assistant", content: [{ type: "toolCall", name: "bash", id: "send", arguments: { command: `dori send discord --to C --reply ${first} --text answer` } }] } },
    { type: "message", timestamp: new Date(at + 2 * min + 1).toISOString(), message: { role: "toolResult", toolCallId: "send", content: [{ type: "text", text: "SENT 153000000000000001" }] } },
  ].map((entry) => JSON.stringify(entry)).join("\n"));
  writeFileSync(currentPath, `${JSON.stringify({ type: "session", id: current, cwd, timestamp: new Date(at + 3 * min).toISOString() })}\n${JSON.stringify({ type: "session_info", name: "Dori" })}\n`);
  utimesSync(oldPath, new Date(at + 2 * min), new Date(at + 2 * min));
  utimesSync(currentPath, new Date(at + 3 * min), new Date(at + 3 * min));
  const world = newWorld();
  world.aoe = [{ id: "0a1b2c3d4e5f6a7b", title: "Dori", path: cwd, tool: "omo", profile: "main" }];
  world.tmux = [pane];
  world.screen = "❯ \n Claude │ pool\n(OmO) mem:repo just now ◉ watching inbox";
  world.agentStart = new Date(at - min).toUTCString();
  const argv = ["/x/senpi/dist/bundle/cli.js", ...(kind === "custom-log" ? ["--session-dir", dir] : []), "--session-id", cleared ? old : current];
  world.cmdlines = { 11: argv };
  world.ps = `10 1 /bin/bash\n11 10 ${argv.join(" ")}\n12 11 /bin/sleep 100\n`;
  const base = depsFor(world, fakeClock(at + 20 * min), state.dir, { backend: "aoe", leadPane: pane, sessionsDir });
  const run: FlowDeps["run"] = async (argv, opts) => argv[0] === "ps" && argv[1] === "eww" && argv.at(-1) === "12"
    ? { code: 0, out: `/bin/sleep 100 PI_SESSION_ID=${current} PI_SESSION_FILE=${currentPath}`, err: "" } : base.run(argv, opts);
  try {
    expect(existsSync(join(state.dir, "lead-answered.json"))).toBe(false);
    expect(existsSync(join(state.dir, "herdr-sessions.json"))).toBe(false);
    const table = await procTable(run), log = await sessionFile(run, sessionsDir, pane, cwd, table, state.dir);
    expect(log?.path).toBe(currentPath);
    const rows = [first, second].map((id, i) => ({ id, at: at + i * min, channel: "C" }));
    expect((await reconcileRows({ rows, cards: [], lead: { pane, path: log!.path, title: "Dori" }, sessions: world.aoe, table, deps: { ...base, run } })).waiting).toEqual(cleared ? rows.slice(1) : rows);
    expect(existsSync(join(state.dir, "lead-answered.json")) ? JSON.parse(readFileSync(join(state.dir, "lead-answered.json"), "utf8")) : []).toEqual(cleared ? [first] : []);
  } finally { state.done(); }
});
