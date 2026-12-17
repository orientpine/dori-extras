import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { defaultConfig } from "../src/config.ts";
import { knownConfigKeys } from "../src/config-keys.ts";
import type { Runner } from "../src/run.ts";
import { applyUpdate, type UpdateDeps } from "../src/update.ts";
import { withState } from "./fakes.ts";

let state: ReturnType<typeof withState>;
let deps: UpdateDeps;
let lines: string[];
let calls: string[][];
let alerts: string[];
const old = "1111111111111111111111111111111111111111";
const next = "2222222222222222222222222222222222222222";
// the clone on main, HEAD a step past the applied commit with only README.md changed, so nothing restarts
const answer = (args: readonly string[]) => ({ code: args.includes("symbolic-ref") || !args.includes("merge-base") ? 0 : 1,
  out: args.includes("symbolic-ref") ? "main" : args.includes("rev-parse") ? next : args.includes("diff") ? "README.md" : "", err: "" });
beforeEach(() => {
  state = withState();
  lines = [];
  calls = [];
  alerts = [];
  let time = 0;
  deps = {
    config: { ...defaultConfig(), stateDir: state.dir, watchLog: join(state.dir, "lanes.log"), update: { ...defaultConfig().update, repo: state.dir, services: [], alertPane: "test-pane" } },
    configPath: join(state.dir, "config.json"), git: async (args) => answer(args), systemctl: async () => ({ code: 0, out: "", err: "" }),
    clock: { now: () => time, sleep: async (ms) => { time += ms; } },
    send: async (pane, text) => { alerts.push(`${pane} ${text}`); return true; },
    print: (line) => lines.push(line),
  };
  writeFileSync(join(state.dir, "update.json"), JSON.stringify({ applied: old, keys: knownConfigKeys() }));
});
afterEach(() => state.done());
// 0a83's router drops for 1-2 minutes a few times a day (dns-fallback-0a83); the 10-minute pull alerted every drop.
const dnsDown = "fatal: unable to access 'https://github.com/orientpine/dori-extras.git/': Could not resolve host: github.com";
const pulls = (outcomes: boolean[]): Runner => async (args) => {
  calls.push([...args]);
  if (args.includes("pull")) return outcomes.shift() ? { code: 0, out: "", err: "" } : { code: 1, out: "", err: dnsDown };
  return answer(args);
};

test("a pull that cannot resolve its host is tried once more 90 s later and a drop that ends by then says nothing", async () => {
  deps = { ...deps, git: pulls([false, true]) };
  const before = deps.clock.now();
  expect(await applyUpdate(deps, { pull: true, dryRun: false })).toBe(true);
  expect(deps.clock.now() - before).toBeGreaterThanOrEqual(90_000);
  expect(calls.filter((args) => args.includes("pull"))).toHaveLength(2);
  expect(lines[0]).toStartWith("UPDATE_NET_RETRY ");
  expect(alerts).toEqual([]);
  expect((await Bun.file(join(state.dir, "update.json")).json()).applied).toBe(next);
});

test("a network still down after the retry is left to the next run, and the lead hears from the 2nd run in a row, then hourly, and once it is back", async () => {
  const run = async (outcomes: boolean[]) => {
    deps = { ...deps, git: pulls(outcomes) };
    return applyUpdate(deps, { pull: true, dryRun: false });
  };
  expect(await run([false, false])).toBe(true);
  expect(lines.some((line) => line.startsWith("UPDATE_NET_DEFER "))).toBe(true);
  expect(alerts).toEqual([]);
  expect(await run([false, false])).toBe(false);
  expect(alerts).toHaveLength(1);
  expect(alerts[0]).toContain("UPDATE_FAIL git pull: fatal: unable to access");
  expect(alerts[0]).toContain("(network down, run 2 in a row since 1970-01-01T00:01:30.000Z)");
  for (let i = 3; i <= 7; i += 1) expect(await run([false, false])).toBe(false);
  expect(alerts).toHaveLength(1);
  expect(await run([false, false])).toBe(false);
  expect(alerts).toHaveLength(2);
  expect(alerts[1]).toContain("run 8 in a row");
  expect(await run([true])).toBe(true);
  expect(alerts.at(-1)).toBe("test-pane [ALERT] dori update: UPDATE_NET_BACK git pull reached the network again after 8 runs");
  expect(existsSync(join(state.dir, "update-net-pull.json"))).toBe(false);
  expect((await Bun.file(join(state.dir, "update.json")).json()).applied).toBe(next);
});

test("one failed run that is followed by a good one never reaches the lead", async () => {
  deps = { ...deps, git: pulls([false, false]) };
  expect(await applyUpdate(deps, { pull: true, dryRun: false })).toBe(true);
  deps = { ...deps, git: pulls([true]) };
  expect(await applyUpdate(deps, { pull: true, dryRun: false })).toBe(true);
  deps = { ...deps, git: pulls([false, false]) };
  expect(await applyUpdate(deps, { pull: true, dryRun: false })).toBe(true);
  expect(alerts).toEqual([]);
});

test("an unreadable count file is started over instead of failing the update", async () => {
  writeFileSync(join(state.dir, "update-net-pull.json"), "{\"pull\": {\"runs\": 1,");
  deps = { ...deps, git: pulls([true]) };
  expect(await applyUpdate(deps, { pull: true, dryRun: false })).toBe(true);
  expect(lines.some((line) => line.startsWith("UPDATE_NET_LEDGER ") && line.endsWith("counting from 0"))).toBe(true);
  expect((await Bun.file(join(state.dir, "update.json")).json()).applied).toBe(next);
});

test("a pull refused for another reason in between starts the network count over", async () => {
  const refusing: Runner = async (args) => {
    calls.push([...args]);
    return args.includes("pull") ? { code: 1, out: "", err: "fatal: Not possible to fast-forward, aborting." } : answer(args);
  };
  deps = { ...deps, git: pulls([false, false]) };
  expect(await applyUpdate(deps, { pull: true, dryRun: false })).toBe(true);
  deps = { ...deps, git: refusing };
  expect(await applyUpdate(deps, { pull: true, dryRun: false })).toBe(false);
  deps = { ...deps, git: pulls([false, false]) };
  expect(await applyUpdate(deps, { pull: true, dryRun: false })).toBe(true);
  expect(alerts).toEqual(["test-pane [ALERT] dori update: UPDATE_FAIL git pull: fatal: Not possible to fast-forward, aborting."]);
});
