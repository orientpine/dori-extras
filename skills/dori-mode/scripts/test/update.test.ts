import { afterEach, beforeEach, expect, test } from "bun:test";
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { defaultConfig } from "../src/config.ts";
import { knownConfigKeys } from "../src/config-keys.ts";
import type { Runner } from "../src/run.ts";
import { applyUpdate, type UpdateDeps } from "../src/update.ts";
import { withState } from "./fakes.ts";

let state: ReturnType<typeof withState>;
let deps: UpdateDeps;
let changes: string;
let head: string;
let branch: string | undefined;
let behind: boolean;
let lines: string[];
let calls: string[][];
let alerts: string[];
const options = { pull: false, dryRun: false };
const old = "1111111111111111111111111111111111111111";
const next = "2222222222222222222222222222222222222222";
// git as the clone answers it: HEAD's branch (undefined: detached, exit 1), whether HEAD is an ancestor of applied, the rest.
const answer = (args: readonly string[], at: string) => args.includes("symbolic-ref") ? { code: branch === undefined ? 1 : 0, out: branch ?? "", err: "" }
  : args.includes("merge-base") ? { code: behind ? 0 : 1, out: "", err: "" }
  : { code: 0, out: args.includes("rev-parse") ? at : args.includes("diff") ? changes : "", err: "" };
beforeEach(() => {
  state = withState();
  changes = "skills/dori-mode/scripts/src/cli.ts";
  head = next;
  branch = "main";
  behind = false;
  lines = [];
  calls = [];
  alerts = [];
  let time = 0;
  const git: Runner = async (args) => {
    calls.push([...args]);
    return answer(args, head);
  };
  const systemctl: Runner = async (args) => {
    calls.push([...args]);
    if (args.includes("restart")) appendFileSync(join(state.dir, "service.log"), "READY\n");
    return { code: 0, out: "active", err: "" };
  };
  deps = {
    config: { ...defaultConfig(), stateDir: state.dir, watchLog: join(state.dir, "lanes.log"), update: {
      ...defaultConfig().update, repo: state.dir, services: [{ unit: "dori-test", terminal: "", paths: ["skills/dori-mode/scripts/src/"], log: join(state.dir, "service.log"), ready: "^READY$" }],
      readyTimeoutSec: 1, alertPane: "test-pane",
    } },
    configPath: join(state.dir, "config.json"), git, systemctl,
    clock: { now: () => time, sleep: async (ms) => { time += ms; } },
    send: async (pane, text) => { alerts.push(`${pane} ${text}`); return true; },
    print: (line) => lines.push(line),
  };
});
afterEach(() => state.done());
const baseline = (keys = knownConfigKeys()) => writeFileSync(join(state.dir, "update.json"), JSON.stringify({ applied: old, keys }));
const logLines = async () => (await Bun.file(deps.config.watchLog).text()).trim().split("\n");

test("records HEAD and keys without restarts when state is absent", async () => {
  // Given
  // When
  expect(await applyUpdate(deps, options)).toBe(true);
  // Then
  expect(await Bun.file(join(state.dir, "update.json")).json()).toEqual({ applied: next, keys: knownConfigKeys() });
  expect(calls.some((args) => args[0] === "systemctl")).toBe(false);
  expect(alerts).toEqual([]);
  expect(await logLines()).toEqual([`1970-01-01T00:00:00.000Z update UPDATED first-run ${next.slice(0, 7)}`]);
});

test("restarts once and logs success when a new ready line follows a source change", async () => {
  // Given
  baseline();
  writeFileSync(join(state.dir, "service.log"), "READY\n");
  // When
  expect(await applyUpdate(deps, options)).toBe(true);
  // Then
  expect(calls.filter((args) => args.includes("restart"))).toEqual([["systemctl", "--user", "restart", "dori-test"]]);
  expect((await logLines()).filter((line) => line.includes(" RESTARTED "))).toEqual([`1970-01-01T00:00:00.000Z update RESTARTED dori-test ${next.slice(0, 7)}`]);
  expect(alerts).toEqual([]);
});

test("leaves services alone when only docs changed", async () => {
  // Given
  baseline();
  changes = "skills/dori-mode/references/scripts.md";
  // When
  expect(await applyUpdate(deps, options)).toBe(true);
  // Then
  expect(calls.some((args) => args[0] === "systemctl")).toBe(false);
  expect((await logLines()).find((line) => line.includes(" UPDATED "))).toEndWith("changed=1 restarted=-");
});

test("alerts and records attempted HEAD when no new ready line appears", async () => {
  // Given
  baseline();
  writeFileSync(join(state.dir, "service.log"), "READY\n");
  deps = { ...deps, systemctl: async () => ({ code: 0, out: "", err: "" }) };
  // When
  expect(await applyUpdate(deps, options)).toBe(false);
  // Then
  expect((await logLines()).filter((line) => line.includes(" RESTART_FAIL "))).toHaveLength(1);
  expect(alerts).toEqual(["test-pane [ALERT] dori update: RESTART_FAIL dori-test ready timeout after 1s"]);
  expect((await Bun.file(join(state.dir, "update.json")).json()).applied).toBe(next);
});

test("reports an unset new key when stored code did not know it", async () => {
  // Given
  baseline(knownConfigKeys().filter((key) => key !== "scorecard.lanesLog"));
  changes = "README.md";
  writeFileSync(deps.configPath, JSON.stringify({ scorecard: { language: "ko" } }));
  // When
  await applyUpdate(deps, options);
  // Then
  const notice = `CONFIG_NEW_KEY scorecard.lanesLog unset in ${deps.configPath} (default used)`;
  expect(lines).toContain(notice);
  expect((await logLines()).some((line) => line.endsWith(notice))).toBe(true);
  expect((await Bun.file(join(state.dir, "update.json")).json()).keys).toContain("scorecard.lanesLog");
  expect(alerts).toEqual([]);
});

test("includes new keys in the failure alert but not keys explicitly set", async () => {
  // Given
  baseline(knownConfigKeys().filter((key) => !["scorecard.lanesLog", "signals.launchLanes"].includes(key)));
  writeFileSync(deps.configPath, JSON.stringify({ signals: { launchLanes: 0 } }));
  deps = { ...deps, systemctl: async () => ({ code: 1, out: "", err: "restart refused" }) };
  // When
  await applyUpdate(deps, options);
  // Then
  expect(alerts[0]).toContain("RESTART_FAIL dori-test restart: restart refused");
  expect(alerts[0]).toContain("CONFIG_NEW_KEY scorecard.lanesLog");
  expect(lines.some((line) => line.includes("CONFIG_NEW_KEY signals.launchLanes"))).toBe(false);
});

test("checks activity without a log when ready is empty", async () => {
  // Given
  baseline();
  deps = { ...deps, config: { ...deps.config, update: { ...deps.config.update, services: [{ unit: "dori-test", terminal: "", paths: ["skills/"], log: "", ready: "" }] } } };
  // When
  await applyUpdate(deps, options);
  // Then
  expect(calls).toContainEqual(["systemctl", "--user", "is-active", "dori-test"]);
  expect(lines).toContain("RESTARTED dori-test 2222222");
});

test("does not mutate anything when dry run is requested even with pull", async () => {
  // Given
  baseline();
  const before = await Bun.file(join(state.dir, "update.json")).text();
  // When
  await applyUpdate(deps, { pull: true, dryRun: true });
  // Then
  expect(calls.some((args) => args.includes("pull") || args[0] === "systemctl")).toBe(false);
  expect(await Bun.file(join(state.dir, "update.json")).text()).toBe(before);
  expect(await Bun.file(deps.config.watchLog).exists()).toBe(false);
  expect(alerts).toEqual([]);
  expect(lines).toContain("DRY_RUN restart dori-test 2222222");
});

test("prints only UP_TO_DATE when the applied HEAD is unchanged", async () => {
  // Given
  baseline();
  head = old;
  // When
  await applyUpdate(deps, options);
  // Then
  expect(lines).toEqual(["UP_TO_DATE"]);
  expect(await Bun.file(deps.config.watchLog).exists()).toBe(false);
});

// The second run's clock never moves, so it waits until the first run releases the lock however long that takes;
// setImmediate lets the first run's file reads finish between its tries.
const waiting = (git: Runner = deps.git): UpdateDeps => ({ ...deps, git, clock: { now: () => 0, sleep: () => new Promise((resolve) => setImmediate(resolve)) } });

test("two updates of one commit at once restart once and send nothing, the second prints UPDATE_SKIP", async () => {
  // Given
  baseline();
  // When
  const results = await Promise.all([applyUpdate(deps, options), applyUpdate(waiting(), options)]);
  // Then
  expect(results).toEqual([true, true]);
  expect(calls.filter((args) => args.includes("restart"))).toEqual([["systemctl", "--user", "restart", "dori-test"]]);
  const log = await logLines();
  expect(log.filter((line) => line.includes(" UPDATED "))).toHaveLength(1);
  expect(alerts).toEqual([]);
  expect(log.filter((line) => line.includes(" UPDATE_SKIP "))).toEqual([`1970-01-01T00:00:00.000Z update UPDATE_SKIP ${next.slice(0, 7)} already applied by the dori update this run waited for`]);
  expect(existsSync(join(state.dir, "update.lock"))).toBe(false);
});

test("a run that waited applies a newer HEAD instead of skipping it", async () => {
  // Given
  baseline();
  const third = "3333333333333333333333333333333333333333";
  const git: Runner = async (args) => answer(args, third);
  // When
  await Promise.all([applyUpdate(deps, options), applyUpdate(waiting(git), options)]);
  // Then
  expect((await logLines()).filter((line) => line.includes(" UPDATED ")).map((line) => line.split(" ")[3])).toEqual(["1111111..2222222", "2222222..3333333"]);
  expect((await Bun.file(join(state.dir, "update.json")).json()).applied).toBe(third);
});

test("takes over the lock of a dori update that died", async () => {
  // Given
  baseline();
  writeFileSync(join(state.dir, "update.lock"), JSON.stringify({ pid: 2 ** 22 + 1, at: "1970-01-01T00:00:00.000Z" }));
  // When
  expect(await applyUpdate(deps, options)).toBe(true);
  // Then
  expect(calls.filter((args) => args.includes("restart"))).toHaveLength(1);
  expect(existsSync(join(state.dir, "update.lock"))).toBe(false);
});

test("logs UPDATE_FAIL and preserves state when the pull fails", async () => {
  // Given
  baseline();
  deps = { ...deps, git: async (args) => args.includes("symbolic-ref") ? answer(args, head) : { code: 1, out: "", err: "not fast-forward" } };
  // When
  expect(await applyUpdate(deps, { pull: true, dryRun: false })).toBe(false);
  // Then
  expect(lines).toEqual(["UPDATE_FAIL git pull: not fast-forward"]);
  expect((await logLines())[0]).toEndWith(lines[0] ?? "");
  expect((await Bun.file(join(state.dir, "update.json")).json()).applied).toBe(old);
  expect(alerts).toEqual(["test-pane [ALERT] dori update: UPDATE_FAIL git pull: not fast-forward"]);
});

// 2026-10-24: a lane's git switch in ~/.dori/src moved HEAD to 909b014 and the path unit restarted dori-inbound and dori-lanes on that old code.
for (const [name, on] of [["a lane branch", "gate-summary-denials"], ["a detached HEAD", undefined]] as const) {
  test(`skips with one UPDATE_SKIPPED line and pulls nothing when the clone is on ${name}`, async () => {
    // Given
    baseline();
    branch = on;
    // When
    expect(await applyUpdate(deps, { pull: true, dryRun: false })).toBe(true);
    // Then
    const line = `UPDATE_SKIPPED off-main ${on ?? "detached"} at ${next.slice(0, 7)}: only main is applied`;
    expect(lines).toEqual([line]);
    expect(await logLines()).toEqual([`1970-01-01T00:00:00.000Z update ${line}`]);
    expect(calls.some((args) => args.includes("pull") || args[0] === "systemctl")).toBe(false);
    expect((await Bun.file(join(state.dir, "update.json")).json()).applied).toBe(old);
    expect(alerts).toEqual([]);
  });
}

test("skips a HEAD that is an ancestor of the applied commit and applies the next one on main", async () => {
  // Given
  baseline();
  behind = true;
  // When
  expect(await applyUpdate(deps, options)).toBe(true);
  behind = false;
  head = "3333333333333333333333333333333333333333";
  expect(await applyUpdate(deps, options)).toBe(true);
  // Then
  expect(lines.slice(0, 1)).toEqual([`UPDATE_SKIPPED behind ${next.slice(0, 7)} is an ancestor of applied ${old.slice(0, 7)}`]);
  expect(calls).toContainEqual(["git", "-C", state.dir, "merge-base", "--is-ancestor", next, old]);
  expect(calls.filter((args) => args.includes("restart"))).toHaveLength(1);
  expect(lines).toContain("UPDATED 1111111..3333333 changed=1 restarted=dori-test");
  expect((await Bun.file(join(state.dir, "update.json")).json()).applied).toBe(head);
});

test("follows update.branch when the clone tracks another branch", async () => {
  // Given
  baseline();
  branch = "stable";
  deps = { ...deps, config: { ...deps.config, update: { ...deps.config.update, branch: "stable" } } };
  // When
  expect(await applyUpdate(deps, options)).toBe(true);
  // Then
  expect(lines).toContain("UPDATED 1111111..2222222 changed=1 restarted=dori-test");
});

test("attempts the next matched service when the first restart fails", async () => {
  // Given
  baseline();
  const second = { unit: "second", terminal: "", paths: ["skills/"], log: "", ready: "" };
  deps = { ...deps, config: { ...deps.config, update: { ...deps.config.update, services: [...deps.config.update.services, second] } },
    systemctl: async (args) => { calls.push([...args]); return { code: args.includes("dori-test") ? 1 : 0, out: "", err: args.includes("dori-test") ? "failed" : "" }; } };
  // When
  expect(await applyUpdate(deps, options)).toBe(false);
  // Then
  expect(calls.filter((args) => args.includes("restart"))).toEqual([
    ["systemctl", "--user", "restart", "dori-test"], ["systemctl", "--user", "restart", "second"],
  ]);
  expect(lines).toContain("RESTARTED second 2222222");
  expect((await Bun.file(join(state.dir, "update.json")).json()).applied).toBe(next);
});
