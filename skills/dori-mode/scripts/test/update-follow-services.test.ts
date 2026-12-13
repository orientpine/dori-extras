import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { UpdateFollow, UpdateService } from "../src/config-types.ts";
import { realClock, run, type Runner } from "../src/run.ts";
import { loadConfig } from "../src/config.ts";
import { servicesProblem } from "../src/update-follow.ts";
import { applyUpdate, type UpdateDeps } from "../src/update.ts";
import { type FollowFixture, followFixture, git, pull } from "./follow-fixture.ts";

let f: FollowFixture;
beforeEach(async () => { f = await followFixture(); });
afterEach(() => f.state.done());

// hc as the update unit meets it: one live terminal labelled dori.role=duty-loop whose shell runs `program` in front
// until it is interrupted, then the shell, then whatever was typed into it. Every other command runs for real.
const fakeHc = (program: readonly string[]) => {
  const calls: string[][] = [];
  let front: { pid: number; argv: readonly string[] } = { pid: 100, argv: program };
  const runner: Runner = async (argv, opts) => {
    if (argv[0] !== "hc") return run(argv, opts);
    calls.push([...argv]);
    const [verb, id] = argv.slice(2);
    const reply = (value: unknown) => ({ code: 0, out: JSON.stringify(value), err: "" });
    if (verb === "ls") return reply({ terminals: [{ address: "t9", state: "live" }] });
    if (verb === "interrupt") { front = { pid: 50, argv: ["bash"] }; return reply({}); }
    if (verb === "send") { front = { pid: 101, argv: (argv.at(-1) ?? "").split(" ") }; return reply({}); }
    return reply({ address: id, foreground: front });
  };
  return { calls, runner };
};
const duty: UpdateService = { unit: "", terminal: "dori.role=duty-loop", paths: ["src/"], log: "", ready: "" };
const publishSrc = async (): Promise<string> => {
  mkdirSync(join(f.work, "src"), { recursive: true });
  writeFileSync(join(f.work, "src", "cli.ts"), "// next\n");
  return f.publish("src-change");
};

test("after a fast-forward that changed src/, the clone's duty loop is interrupted and the same argv typed into its shell again", async () => {
  // Given
  const program = ["bun", `${f.clone}/src/cli.ts`, "duty", "--interval", "60"];
  const hc = fakeHc(program);
  const next = await publishSrc();
  // When
  const ok = await applyUpdate(f.depsWith({ services: [duty] }, { systemctl: hc.runner }), pull);
  // Then
  expect(ok).toBe(true);
  expect(f.lines).toContain(`RESTARTED dori.role=duty-loop ${next.slice(0, 7)}`);
  expect(hc.calls.map((c) => c.slice(2, 4))).toContainEqual(["interrupt", "t9"]);
  expect(hc.calls.find((c) => c[2] === "send")?.at(-1)).toBe(program.join(" "));
  expect(f.alerts).toEqual([]);
});

test("a terminal whose program does not run code from the clone (a lead's agent) is left alone and alerted once", async () => {
  // Given
  const hc = fakeHc(["omo", "--session-id", "x"]);
  await publishSrc();
  // When
  const ok = await applyUpdate(f.depsWith({ services: [duty] }, { systemctl: hc.runner }), pull);
  // Then
  expect(ok).toBe(false);
  expect(hc.calls.some((c) => c[2] === "interrupt" || c[2] === "send")).toBe(false);
  expect(f.alerts).toHaveLength(1);
  expect(f.alerts[0]).toContain(`RESTART_FAIL dori.role=duty-loop terminal t9 (dori.role=duty-loop) runs omo, not code from ${f.clone}; left alone`);
});

test("a fast-forward that changed nothing under the service's paths restarts nothing", async () => {
  // Given
  const hc = fakeHc(["bun", `${f.clone}/src/cli.ts`, "loop"]);
  await f.publish("docs-only");
  // When
  const ok = await applyUpdate(f.depsWith({ services: [duty] }, { systemctl: hc.runner }), pull);
  // Then
  expect(ok).toBe(true);
  expect(hc.calls).toEqual([]);
});

test("a check past its time limit is held as timed out; one killed before it is not called a timeout", async () => {
  // Given
  await f.publish("two");
  // When
  await applyUpdate(f.depsWith({ check: [["sh", "-c", "sleep 5"]], checkTimeoutSec: 1 }, { clock: realClock }), pull);
  await f.publish("three");
  await applyUpdate(f.depsWith({ check: [["sh", "-c", "kill -9 $$"]] }, { clock: realClock }), pull);
  // Then
  expect(f.alerts[0]).toContain("failed 'sh -c sleep 5' (exit 124: timed out after 1s)");
  expect(f.alerts[1]).toContain("killed by a signal before its time limit); ");
});

test("one failing follow entry does not stop the next one, and the run still fails", async () => {
  // Given
  const other = join(f.state.dir, "other");
  await git("clone", "-q", f.origin, other);
  const next = await f.publish("two", true);
  const base = f.depsWith({});
  const second: UpdateFollow = { repo: other, branch: "main", check: [["true"]], checkTimeoutSec: 30, services: [] };
  const deps: UpdateDeps = { ...base, config: { ...base.config, update: { ...base.config.update, follow: [...base.config.update.follow, second] } } };
  // When
  const ok = await applyUpdate(deps, pull);
  // Then
  expect(ok).toBe(false);
  expect(await git("-C", other, "rev-parse", "HEAD")).toBe(next);
  expect(await git("-C", f.clone, "rev-parse", "HEAD")).not.toBe(next);
});

test("a commit held by one Dori is not checked again by another following the same clone, which still tells its lead", async () => {
  // Given
  await f.publish("two", true);
  await applyUpdate(f.depsWith({}), pull);
  const otherState = join(f.state.dir, "other-dori");
  const base = f.depsWith({});
  const sent: string[] = [];
  // When
  const ok = await applyUpdate({ ...base, config: { ...base.config, stateDir: otherState }, send: async (_, text) => { sent.push(text); return true; } }, pull);
  // Then
  expect(ok).toBe(true);
  expect(existsSync(join(f.clone, ".git", "dori-follow.held"))).toBe(true);
  expect(f.checkRuns()).toBe(1);
  expect(sent).toHaveLength(1);
  expect(sent[0]).toContain("FOLLOW_HELD");
});

test("an up-to-date clone clears the record of its last alert, so the same failure later alerts again", async () => {
  // Given
  await applyUpdate(f.depsWith({}), pull);
  writeFileSync(join(f.state.dir, "follow-x.alerted"), "old");
  const alerted = readdirSync(f.state.dir).filter((name) => name.endsWith(".alerted") && name !== "follow-x.alerted");
  await f.publish("two");
  writeFileSync(join(f.clone, "one"), "edited");
  await applyUpdate(f.depsWith({}), pull);
  writeFileSync(join(f.clone, "one"), "one");
  await git("-C", f.clone, "checkout", "-q", "--", "one");
  await applyUpdate(f.depsWith({}), pull);
  // When
  const after = readdirSync(f.state.dir).filter((name) => name.endsWith(".alerted") && name !== "follow-x.alerted");
  // Then
  expect(alerted).toEqual([]);
  expect(f.alerts).toHaveLength(1);
  expect(after).toEqual([]);
});

test("update.services and update.follow services need exactly one of unit and terminal", () => {
  // Then
  expect(servicesProblem([{ unit: "a", terminal: "dori.role=x" }], "update.services")).toContain("update.services[0] needs exactly one of unit");
  expect(servicesProblem([{ paths: ["src/"] }], "update.services")).toContain("update.services[0] needs exactly one of unit");
  expect(servicesProblem([{ terminal: "dori.role=duty-loop", ready: "^UP$" }], "update.services")).toBe("update.services[0] is a terminal: log and ready are for a unit only");
  expect(servicesProblem([{ terminal: "dori.role=duty-loop" }], "update.services")).toBeUndefined();
});

test("a restart that failed after a fast-forward is tried again by the next run on the up-to-date clone", async () => {
  // Given
  await publishSrc();
  await applyUpdate(f.depsWith({ services: [duty] }, { systemctl: fakeHc(["omo"]).runner }), pull);
  const hc = fakeHc(["bun", `${f.clone}/src/cli.ts`, "duty"]);
  // When
  const ok = await applyUpdate(f.depsWith({ services: [duty] }, { systemctl: hc.runner }), pull);
  const again = fakeHc(["bun", `${f.clone}/src/cli.ts`, "duty"]);
  await applyUpdate(f.depsWith({ services: [duty] }, { systemctl: again.runner }), pull);
  // Then
  expect(ok).toBe(true);
  expect(hc.calls.some((c) => c[2] === "send")).toBe(true);
  expect(again.calls).toEqual([]);
});

test("a follow entry without a check is left out with one CONFIG_FOLLOW_UNCHECKED line instead of stopping the config", async () => {
  // Given
  const file = join(f.state.dir, "config.json");
  writeFileSync(file, JSON.stringify({ update: { follow: [{ repo: "~/upstream" }] } }));
  const warned: string[] = [];
  // When
  const config = await loadConfig(file, "/home/ana", (line) => warned.push(line));
  // Then
  expect(config.update.follow).toEqual([]);
  expect(warned.some((line) => line.startsWith("CONFIG_FOLLOW_UNCHECKED update.follow[0] (~/upstream) has no check"))).toBe(true);
});

test("a restart that keeps failing tells the lead once, and is kept past a later commit that changes nothing it runs", async () => {
  // Given
  const lead = fakeHc(["omo"]);
  await publishSrc();
  // When
  await applyUpdate(f.depsWith({ services: [duty] }, { systemctl: lead.runner }), pull);
  await applyUpdate(f.depsWith({ services: [duty] }, { systemctl: lead.runner }), pull);
  await f.publish("docs-only");
  await applyUpdate(f.depsWith({ services: [duty] }, { systemctl: lead.runner }), pull);
  const hc = fakeHc(["bun", `${f.clone}/src/cli.ts`, "duty"]);
  await applyUpdate(f.depsWith({ services: [duty] }, { systemctl: hc.runner }), pull);
  // Then
  expect(f.alerts.filter((a) => a.includes("RESTART_FAIL"))).toHaveLength(1);
  expect(hc.calls.some((c) => c[2] === "send")).toBe(true);
});


test("a service taken out of the config after its restart failed no longer fails every run", async () => {
  // Given
  await publishSrc();
  await applyUpdate(f.depsWith({ services: [duty] }, { systemctl: fakeHc(["omo"]).runner }), pull);
  // When
  const ok = await applyUpdate(f.depsWith({ services: [] }), pull);
  // Then
  expect(ok).toBe(true);
  expect(readdirSync(f.state.dir).filter((name) => name.endsWith(".restart"))).toEqual([]);
});
