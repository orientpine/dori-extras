import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { defaultConfig, loadConfig } from "../src/config.ts";
import type { UpdateFollow } from "../src/config-types.ts";
import { run } from "../src/run.ts";
import { followProblem } from "../src/update-follow.ts";
import { applyUpdate, type UpdateDeps } from "../src/update.ts";
import { withState } from "./fakes.ts";

// A real upstream (bare), a real followed clone and real checks: the fast-forward and the hold are git's own answers.
let state: ReturnType<typeof withState>;
let clone: string;
let own: string;
let work: string;
let lines: string[];
let alerts: string[];
const pull = { pull: true, dryRun: false };
const git = async (...args: string[]): Promise<string> => {
  const result = await run(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args]);
  if (result.code !== 0) throw new Error(`git ${args.join(" ")}: ${result.err}`);
  return result.out;
};
// Pushes one commit to the upstream; `broken` makes the check below fail on that commit.
const publish = async (name: string, broken = false): Promise<string> => {
  writeFileSync(join(work, name), name);
  if (broken) writeFileSync(join(work, "broken"), "");
  else await run(["rm", "-f", join(work, "broken")]);
  await git("-C", work, "add", "-A");
  await git("-C", work, "commit", "-qm", name);
  await git("-C", work, "push", "-q", "origin", "main");
  return git("-C", work, "rev-parse", "HEAD");
};
const depsWith = (follow: Partial<UpdateFollow>): UpdateDeps => ({
  config: { ...defaultConfig(), stateDir: state.dir, watchLog: join(state.dir, "lanes.log"), update: {
    ...defaultConfig().update, repo: own, alertPane: "lead",
    follow: [{ repo: clone, branch: "main", check: [["sh", "-c", "echo ran >> ../checks.log; test ! -f broken"]], checkTimeoutSec: 30, ...follow }],
  } },
  configPath: join(state.dir, "config.json"), git: run, systemctl: run,
  clock: { now: () => 0, sleep: async () => {} },
  send: async (pane, text) => { alerts.push(`${pane} ${text}`); return true; },
  print: (line) => lines.push(line),
});
const checkRuns = (): number => existsSync(join(state.dir, "checks.log")) ? readFileSync(join(state.dir, "checks.log"), "utf8").split("\n").filter(Boolean).length : 0;

beforeEach(async () => {
  state = withState();
  const origin = join(state.dir, "origin.git");
  clone = join(state.dir, "clone");
  own = join(state.dir, "own");
  work = join(state.dir, "work");
  lines = [];
  alerts = [];
  await git("init", "-q", "--bare", "-b", "main", origin);
  await git("clone", "-q", origin, work);
  await git("-C", work, "checkout", "-q", "-b", "main");
  await publish("one");
  await git("clone", "-q", origin, clone);
  // update.repo, this Dori's own clone of the same upstream with no services: its pull goes first and restarts nothing
  await git("clone", "-q", origin, own);
  writeFileSync(join(state.dir, "update.json"), JSON.stringify({ applied: await git("-C", own, "rev-parse", "HEAD"), keys: [] }));
});
afterEach(() => state.done());

test("a new upstream commit whose checks pass is fast-forwarded, logged once, and alerts nobody", async () => {
  // Given
  const before = await git("-C", clone, "rev-parse", "HEAD");
  const next = await publish("two");
  // When
  const ok = await applyUpdate(depsWith({}), pull);
  // Then
  expect(ok).toBe(true);
  expect(await git("-C", clone, "rev-parse", "HEAD")).toBe(next);
  expect(lines).toContain(`FOLLOWED ${clone} ${before.slice(0, 7)}..${next.slice(0, 7)} checks=1`);
  expect(alerts).toEqual([]);
  expect(checkRuns()).toBe(1);
  expect(readdirSync(state.dir).filter((name) => name.endsWith("-check") || name.endsWith(".lock"))).toEqual([]);
  expect((await git("-C", clone, "worktree", "list")).split("\n")).toHaveLength(1);
});

test("checks run after update.lock is released, so a run waiting for it is not held up by them", async () => {
  // Given
  const next = await publish("two");
  // When
  const ok = await applyUpdate(depsWith({ check: [["sh", "-c", `test ! -e ../update.lock && test -e ${clone}/.git/dori-follow.lock`]] }), pull);
  // Then
  expect(ok).toBe(true);
  expect(await git("-C", clone, "rev-parse", "HEAD")).toBe(next);
});

test("a run that finds another one following leaves the clone to it, and a dry run only prints its plan", async () => {
  // Given
  const before = await git("-C", clone, "rev-parse", "HEAD");
  await publish("two");
  writeFileSync(join(clone, ".git", "dori-follow.lock"), JSON.stringify({ pid: process.pid, at: "x" }));
  // When
  const busy = await applyUpdate(depsWith({}), pull);
  const dry = await applyUpdate(depsWith({}), { pull: true, dryRun: true });
  // Then
  expect([busy, dry]).toEqual([true, true]);
  expect(lines.some((line) => line.startsWith(`FOLLOW_BUSY ${clone} `))).toBe(true);
  expect(lines).toContain(`DRY_RUN follow ${clone}: fetch, 1 check(s), merge --ff-only (not executed)`);
  expect(await git("-C", clone, "rev-parse", "HEAD")).toBe(before);
  expect(checkRuns()).toBe(0);
});

test("a clone that cannot fast-forward or has tracked changes alerts FOLLOW_FAIL once, runs no check, and stays", async () => {
  // Given
  await publish("two");
  writeFileSync(join(clone, "one"), "edited");
  // When
  const dirty = [await applyUpdate(depsWith({}), pull), await applyUpdate(depsWith({}), pull)];
  await git("-C", clone, "commit", "-qam", "local");
  const diverged = await applyUpdate(depsWith({}), pull);
  // Then
  expect([...dirty, diverged]).toEqual([false, false, false]);
  expect(alerts).toHaveLength(2);
  expect(alerts[0]).toContain(`FOLLOW_FAIL ${clone} tracked files changed in the clone, nothing checked: M one`);
  expect(alerts[1]).toContain("is not a fast-forward of");
  expect(checkRuns()).toBe(0);
});

test("a commit whose check fails leaves the clone where it was, alerts the lead once, and is not checked again", async () => {
  // Given
  const before = await git("-C", clone, "rev-parse", "HEAD");
  const bad = await publish("two", true);
  // When
  const first = await applyUpdate(depsWith({}), pull);
  const second = await applyUpdate(depsWith({}), pull);
  // Then: only the run that found the failure fails
  expect([first, second]).toEqual([false, true]);
  expect(await git("-C", clone, "rev-parse", "HEAD")).toBe(before);
  expect(alerts).toHaveLength(1);
  expect(alerts[0]).toStartWith(`lead [ALERT] dori update: FOLLOW_HELD ${clone} ${bad.slice(0, 7)} failed 'sh -c`);
  expect(alerts[0]).toEndWith(`(exit 1); ${before.slice(0, 7)} stays`);
  expect(checkRuns()).toBe(1);
  expect(lines.at(-1)).toBe(`FOLLOW_HELD ${clone} ${bad.slice(0, 7)} already failed its checks; ${before.slice(0, 7)} stays`);
});

test("a held alert names the first failing test and holds no backtick or $( that dori send would refuse to type", async () => {
  // Given
  await publish("two");
  const check = ["sh", "-c", "echo 'error: expect(received)'; echo '(fail) the `$(x)` test'; exit 1"];
  // When
  await applyUpdate(depsWith({ check: [check] }), pull);
  // Then
  expect(alerts).toHaveLength(1);
  expect(alerts[0]).toContain("(exit 1: (fail) the '$ (x)' test)");
  expect(alerts[0]).not.toMatch(/`|\$\(/);
});

test("a clone switched or moved while its checks run is not fast-forwarded", async () => {
  // Given
  const before = await git("-C", clone, "rev-parse", "HEAD");
  await publish("two");
  // When
  const switched = await applyUpdate(depsWith({ check: [["git", "-C", clone, "checkout", "-q", "-b", "wip"]] }), pull);
  await git("-C", clone, "checkout", "-q", "main");
  const moved = await applyUpdate(depsWith({ check: [["git", "-C", clone, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "mid"]] }), pull);
  // Then
  expect([switched, moved]).toEqual([true, false]);
  expect(lines).toContain(`FOLLOW_SKIPPED ${clone} off-branch wip: only main is followed`);
  expect(alerts.at(-1)).toContain(`HEAD moved from ${before.slice(0, 7)} to`);
  expect(await git("-C", clone, "rev-parse", "main~1")).toBe(before);
});

test("a held alert that did not reach the lead is sent again by the next run, without checking again", async () => {
  // Given
  await publish("two", true);
  let reached = false;
  const flaky = { ...depsWith({}), send: async (pane: string, text: string) => { alerts.push(`${pane} ${text}`); const was = reached; reached = true; return was; } };
  // When
  for (let run = 0; run < 3; run++) await applyUpdate(flaky, pull);
  // Then: the first try failed, the second reached the lead, the third had nothing new
  expect(alerts).toHaveLength(2);
  expect(alerts[1]).toBe(alerts[0]);
  expect(checkRuns()).toBe(1);
});

test("after a held commit, the next upstream commit that passes is followed", async () => {
  // Given
  await publish("two", true);
  await applyUpdate(depsWith({}), pull);
  const fixed = await publish("three");
  // When
  const ok = await applyUpdate(depsWith({}), pull);
  // Then
  expect(ok).toBe(true);
  expect(await git("-C", clone, "rev-parse", "HEAD")).toBe(fixed);
  expect(alerts).toHaveLength(1);
});

test("a check gets PATH and HOME but none of this Dori's variables, the hc core's or any other token", async () => {
  // Given
  const secrets = ["DORI_FOLLOW_TEST_TOKEN", "HC_FOLLOW_TEST_SESSION", "GH_FOLLOW_TEST_TOKEN"];
  for (const name of secrets) process.env[name] = "secret";
  await publish("two");
  try {
    // When
    const script = `${secrets.map((name) => `test -z "$${name}"`).join(" && ")} && test -n "$PATH" && test -n "$HOME"`;
    const ok = await applyUpdate(depsWith({ check: [["sh", "-c", script]] }), pull);
    // Then
    expect(ok).toBe(true);
  } finally {
    for (const name of secrets) delete process.env[name];
  }
});

test("checks run in order in one worktree and the first failure stops the rest", async () => {
  // Given
  await publish("two");
  const checks = [["sh", "-c", "touch built"], ["sh", "-c", "test -f built && exit 3"], ["sh", "-c", "echo ran >> ../checks.log"]];
  // When
  const ok = await applyUpdate(depsWith({ check: checks }), pull);
  // Then
  expect(ok).toBe(false);
  expect(alerts[0]).toContain("failed 'sh -c test -f built && exit 3' (exit 3)");
  expect(checkRuns()).toBe(0);
});

test("a clone off its branch is not fetched or moved, and a run without --pull follows nothing", async () => {
  // Given
  const before = await git("-C", clone, "rev-parse", "HEAD");
  await publish("two");
  await git("-C", clone, "checkout", "-q", "--detach");
  // When
  const detached = await applyUpdate(depsWith({}), pull);
  await git("-C", clone, "checkout", "-q", "-b", "wip");
  const named = await applyUpdate(depsWith({}), pull);
  await git("-C", clone, "checkout", "-q", "main");
  const noPull = await applyUpdate(depsWith({}), { pull: false, dryRun: false });
  // Then
  expect([detached, named, noPull]).toEqual([true, true, true]);
  expect(lines).toContain(`FOLLOW_SKIPPED ${clone} off-branch detached: only main is followed`);
  expect(lines).toContain(`FOLLOW_SKIPPED ${clone} off-branch wip: only main is followed`);
  expect(await git("-C", clone, "rev-parse", "HEAD")).toBe(before);
  expect(checkRuns()).toBe(0);
});

test("update.follow entries get their defaults and a home-relative repo, and a bad entry is refused", async () => {
  // Given
  const file = join(state.dir, "config.json");
  writeFileSync(file, JSON.stringify({ update: { repo: "~/own", follow: [{ repo: "~/upstream" }] } }));
  // When
  const config = await loadConfig(file, "/home/ana");
  // Then
  expect(config.update.follow).toEqual([{ repo: "/home/ana/upstream", branch: "main", check: [], checkTimeoutSec: 900 }]);
  expect(followProblem([{ repo: "~/x", check: ["bun run ci"] }])).toBe("update.follow[0].check must be a list of argv lists, e.g. [[\"bun\", \"run\", \"ci\"]]");
  expect(followProblem([{}])).toBe("update.follow[0].repo must be a clone path");
});
