import { afterEach, beforeEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { applyUpdate } from "../src/update.ts";
import { type FollowFixture, followFixture, git, pull } from "./follow-fixture.ts";

// update.json can name a commit the update.repo clone never had: 12-13 update.repo moved from the retired fork to
// dori-extras and the fork's sha stayed behind, so `git diff <applied> HEAD` failed with "bad object".
let f: FollowFixture;
beforeEach(async () => { f = await followFixture(); });
afterEach(() => f.state.done());
const updateLines = () => f.lines.filter((line) => line.startsWith("UPDATE"));
const applied = async () => (await Bun.file(join(f.state.dir, "update.json")).json()).applied;

test("an applied commit the clone does not have warns and applies HEAD as a first run", async () => {
  // Given
  const unknown = "d626be4d626be4d626be4d626be4d626be4d626b";
  writeFileSync(join(f.state.dir, "update.json"), JSON.stringify({ applied: unknown, keys: [] }));
  const next = await f.publish("two");
  // When
  expect(await applyUpdate(f.depsWith({}), pull)).toBe(true);
  // Then
  expect(updateLines()).toEqual([
    `UPDATE_WARN applied d626be4 is not a commit in ${f.own}: ${next.slice(0, 7)} applied as a first run`,
    `UPDATED first-run ${next.slice(0, 7)}`,
  ]);
  expect(await applied()).toBe(next);
  expect(f.alerts).toEqual([]);
});

test("an applied commit the clone has is diffed against HEAD as before", async () => {
  // Given
  const before = await git("-C", f.own, "rev-parse", "HEAD");
  const next = await f.publish("two");
  // When
  expect(await applyUpdate(f.depsWith({}), pull)).toBe(true);
  // Then
  expect(updateLines()).toEqual([`UPDATED ${before.slice(0, 7)}..${next.slice(0, 7)} changed=1 restarted=-`]);
  expect(await applied()).toBe(next);
});
