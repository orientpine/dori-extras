import { afterEach, beforeEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { run } from "../src/run.ts";
import { applyUpdate } from "../src/update.ts";
import { type FollowFixture, followFixture, git, pull } from "./follow-fixture.ts";

// update.json can name a commit the update.repo clone never had: 12-13 update.repo moved from the retired fork to
// dori-extras and the fork's sha stayed behind, so `git diff <applied> HEAD` failed with "bad object".
let f: FollowFixture;
const unknown = "d626be4d626be4d626be4d626be4d626be4d626b";
beforeEach(async () => { f = await followFixture(); });
afterEach(() => f.state.done());
const updateLines = () => f.lines.filter((line) => line.startsWith("UPDATE") || line.startsWith("DRY_RUN UPDATE"));
const saved = () => Bun.file(join(f.state.dir, "update.json")).json();
const recordUnknown = () => writeFileSync(join(f.state.dir, "update.json"), JSON.stringify({ applied: unknown, keys: [] }));

test("an applied commit the clone does not have warns, alerts and applies HEAD as a first run", async () => {
  // Given
  recordUnknown();
  const next = await f.publish("two");
  // When
  expect(await applyUpdate(f.depsWith({}), pull)).toBe(true);
  // Then
  const warn = `UPDATE_WARN applied d626be4 is not a commit in ${f.own}: ${next.slice(0, 7)} applied as a first run, nothing restarted`;
  expect(updateLines()).toEqual([warn, `UPDATED first-run ${next.slice(0, 7)}`]);
  expect(f.alerts).toEqual([`lead [ALERT] dori update: ${warn}`]);
  expect((await saved()).applied).toBe(next);
});

test("a dry run over an unknown applied commit prints the warning and writes and alerts nothing", async () => {
  // Given
  recordUnknown();
  const head = await git("-C", f.own, "rev-parse", "HEAD");
  // When
  expect(await applyUpdate(f.depsWith({}), { pull: false, dryRun: true })).toBe(true);
  // Then
  expect(updateLines()).toEqual([
    `DRY_RUN UPDATE_WARN applied d626be4 is not a commit in ${f.own}: ${head.slice(0, 7)} applied as a first run, nothing restarted`,
    `DRY_RUN UPDATED first-run ${head.slice(0, 7)}`,
  ]);
  expect(f.alerts).toEqual([]);
  expect((await saved()).applied).toBe(unknown);
});

test("a commit check that fails for another reason is UPDATE_FAIL and keeps the applied commit", async () => {
  // Given
  recordUnknown();
  await f.publish("two");
  const broken = f.depsWith({}, { git: async (args, options) => args.includes("--verify")
    ? { code: 128, out: "", err: "fatal: unable to read objects" } : run(args, options) });
  // When
  expect(await applyUpdate(broken, pull)).toBe(false);
  // Then
  expect(updateLines()).toEqual(["UPDATE_FAIL git rev-parse: fatal: unable to read objects"]);
  expect((await saved()).applied).toBe(unknown);
});

test("an applied commit the clone has is diffed against HEAD as before", async () => {
  // Given
  const before = await git("-C", f.own, "rev-parse", "HEAD");
  const next = await f.publish("two");
  // When
  expect(await applyUpdate(f.depsWith({}), pull)).toBe(true);
  // Then
  expect(updateLines()).toEqual([`UPDATED ${before.slice(0, 7)}..${next.slice(0, 7)} changed=1 restarted=-`]);
  expect((await saved()).applied).toBe(next);
});
