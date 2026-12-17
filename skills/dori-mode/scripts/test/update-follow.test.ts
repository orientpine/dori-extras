import { afterEach, beforeEach, expect, test } from "bun:test";
import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../src/config.ts";
import { followProblem } from "../src/config-update.ts";
import { applyUpdate } from "../src/update.ts";
import { type FollowFixture, followFixture, git, pull } from "./follow-fixture.ts";

let state: FollowFixture["state"];
let clone: string;
let lines: string[];
let alerts: string[];
let publish: FollowFixture["publish"];
let depsWith: FollowFixture["depsWith"];
let checkRuns: FollowFixture["checkRuns"];

beforeEach(async () => {
  ({ state, clone, lines, alerts, publish, depsWith, checkRuns } = await followFixture());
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
  expect(lines).toContain(`DRY_RUN follow ${clone}: fetch, 1 check(s), merge --ff-only, restart - when their paths change (not executed)`);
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
  writeFileSync(file, JSON.stringify({ update: { repo: "~/own", follow: [{ repo: "~/upstream", check: [["bun", "run", "ci"]], services: [{ terminal: "dori.role=duty-loop" }] }] } }));
  // When
  const config = await loadConfig(file, "/home/ana");
  // Then
  expect(config.update.follow).toEqual([{ repo: "/home/ana/upstream", branch: "main", check: [["bun", "run", "ci"]], checkTimeoutSec: 900, services: [{ unit: "", terminal: "dori.role=duty-loop", paths: ["src/"], log: "", ready: "" }] }]);
  expect(followProblem([{ repo: "~/x", check: ["bun run ci"] }])).toBe("update.follow[0].check must be a list of argv lists, e.g. [[\"bun\", \"run\", \"ci\"]]");
  expect(followProblem([{}])).toBe("update.follow[0].repo must be a clone path");
});

test("a fetch that cannot resolve its host waits for the next run, and the lead hears from the 2nd run in a row", async () => {
  // Given: an upstream whose name does not resolve, as during 0a83's router drops
  const url = await git("-C", clone, "remote", "get-url", "origin");
  await git("-C", clone, "remote", "set-url", "origin", "https://dori-net-blip.invalid/clone.git");
  // When
  const first = await applyUpdate(depsWith({}), pull);
  const firstAlerts = alerts.length;
  const second = await applyUpdate(depsWith({}), pull);
  await git("-C", clone, "remote", "set-url", "origin", url);
  const back = await applyUpdate(depsWith({}), pull);
  // Then
  expect([first, second, back]).toEqual([true, false, true]);
  expect(firstAlerts).toBe(0);
  expect(lines.some((line) => line.startsWith(`FOLLOW_NET_DEFER ${clone} git fetch: fatal: unable to access`) && line.endsWith("the lead hears from the 2nd run in a row"))).toBe(true);
  expect(lines).toContain(`FOLLOW_NET_BACK ${clone} fetched again`);
  expect(alerts).toHaveLength(2);
  expect(alerts[0]).toContain(`FOLLOW_FAIL ${clone} git fetch:`);
  expect(alerts[0]).toContain("Could not resolve host");
  expect(alerts[0]).toContain("run 2 in a row");
  expect(alerts[1]).toContain(`FOLLOW_NET_BACK ${clone} fetched again`);
});

test("a follow failure that is not the network in between starts the network count over", async () => {
  // Given: a drop, then a clone with tracked changes (a failure that reached the upstream), then another drop
  const url = await git("-C", clone, "remote", "get-url", "origin");
  const drop = () => git("-C", clone, "remote", "set-url", "origin", "https://dori-net-blip.invalid/clone.git");
  await drop();
  const first = await applyUpdate(depsWith({}), pull);
  await git("-C", clone, "remote", "set-url", "origin", url);
  await publish("two");
  writeFileSync(join(clone, "one"), "edited");
  const dirty = await applyUpdate(depsWith({}), pull);
  await git("-C", clone, "checkout", "--", "one");
  await drop();
  const second = await applyUpdate(depsWith({}), pull);
  // Then: only the tracked-changes failure reached the lead, and the second drop is run 1 again
  expect([first, dirty, second]).toEqual([true, false, true]);
  expect(alerts).toHaveLength(1);
  expect(alerts[0]).toContain("tracked files changed in the clone");
  expect(lines.filter((line) => line.startsWith(`FOLLOW_NET_DEFER ${clone} `))).toHaveLength(2);
});
