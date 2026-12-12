import { afterEach, expect, test } from "bun:test";

import { mergePr, reviewPr } from "../src/merge-gate.ts";
import { A, cleanup, DIR, deps, merges, PR, world } from "./merge-gate-world.ts";

// A gated repo with CI: GitHub checks and pull_request workflow runs, when a PR has them, must all be green before dori
// merge; a review runs the tests itself and does not wait for them. A PR with neither merges on the local test run alone.

afterEach(cleanup);

const check = (name: string, status: string, conclusion = "") => ({ __typename: "CheckRun", name, status, conclusion });
const runs = (...list: { id: number; workflow_id: number; status: string; conclusion: string | null }[]) =>
  JSON.stringify({ total_count: list.length, workflow_runs: list.map((r) => ({ name: `wf${r.workflow_id}`, event: "pull_request", head_sha: A, ...r })) });

test("a check still running does not refuse the review; the merge waits until it finishes green", async () => {
  const w = world();
  const d = deps(w);
  w.checks = [check("test", "IN_PROGRESS")];
  expect((await reviewPr(d, PR, { dir: DIR })).at(-1)).toMatch(/verdict=CLEAR/);
  await expect(mergePr(d, PR)).rejects.toThrow("MERGE_REFUSED acme/app#7 checks:not-green (1 of 1 GitHub checks at this head: test=IN_PROGRESS; every check must finish green before dori merge)");
  w.checks = [check("test", "QUEUED")];
  await expect(mergePr(d, PR)).rejects.toThrow(/checks:not-green \(1 of 1 GitHub checks at this head: test=QUEUED/);
  expect(merges(w)).toEqual([]);
  w.checks = [check("test", "COMPLETED", "SUCCESS")];
  expect(await mergePr(d, PR)).toMatch(/^MERGED acme\/app#7 head=a{40}/);
});

test("a red check run or commit status refuses the merge", async () => {
  const w = world();
  const d = deps(w);
  await reviewPr(d, PR, { dir: DIR });
  for (const [bad, shown] of [
    [check("test", "COMPLETED", "FAILURE"), "test=FAILURE"],
    [check("test", "COMPLETED", "CANCELLED"), "test=CANCELLED"],
    [check("test", "COMPLETED", "ACTION_REQUIRED"), "test=ACTION_REQUIRED"],
    [{ __typename: "StatusContext", context: "ci/legacy", state: "FAILURE" }, "ci/legacy=FAILURE"],
    [{ __typename: "StatusContext", context: "ci/legacy", state: "PENDING" }, "ci/legacy=PENDING"],
  ] as const) {
    w.checks = [check("lint", "COMPLETED", "SUCCESS"), bad];
    await expect(mergePr(d, PR)).rejects.toThrow(`MERGE_REFUSED acme/app#7 checks:not-green (1 of 2 GitHub checks at this head: ${shown};`);
  }
  expect(merges(w)).toEqual([]);
});

test("green check runs, skips and a green commit status merge; a list of skips alone does not", async () => {
  const w = world();
  const d = deps(w);
  await reviewPr(d, PR, { dir: DIR });
  w.checks = [check("docs", "COMPLETED", "SKIPPED"), check("lint", "COMPLETED", "NEUTRAL")];
  await expect(mergePr(d, PR)).rejects.toThrow("MERGE_REFUSED acme/app#7 checks:not-green (all 2 GitHub checks at this head were skipped)");
  expect(merges(w)).toEqual([]);
  w.checks = [...w.checks, check("test", "COMPLETED", "SUCCESS"), { __typename: "StatusContext", context: "ci/legacy", state: "SUCCESS" }];
  expect(await mergePr(d, PR)).toMatch(/^MERGED acme\/app#7/);
});

test("a check re-run after a failure counts by its newest run: green merges, a newer red still refuses", async () => {
  const w = world();
  const d = deps(w);
  await reviewPr(d, PR, { dir: DIR });
  const at = (c: ReturnType<typeof check>, startedAt: string) => ({ ...c, workflowName: "test", startedAt });
  w.checks = [at(check("test", "COMPLETED", "SUCCESS"), "2026-12-09T03:00:00Z"), at(check("test", "COMPLETED", "FAILURE"), "2026-12-09T03:10:00Z")];
  await expect(mergePr(d, PR)).rejects.toThrow("MERGE_REFUSED acme/app#7 checks:not-green (1 of 1 GitHub checks at this head: test=FAILURE;");
  expect(merges(w)).toEqual([]);
  w.checks = [at(check("test", "COMPLETED", "SUCCESS"), "2026-12-09T03:20:00Z"), at(check("test", "COMPLETED", "FAILURE"), "2026-12-09T03:10:00Z")];
  expect(await mergePr(d, PR)).toMatch(/^MERGED acme\/app#7/);
});

test("a red or running pull_request run refuses the merge; the newest run of each workflow is the one that counts", async () => {
  const w = world();
  const d = deps(w);
  await reviewPr(d, PR, { dir: DIR });
  w.runs = runs({ id: 5, workflow_id: 1, status: "completed", conclusion: "failure" });
  await expect(mergePr(d, PR)).rejects.toThrow("MERGE_REFUSED acme/app#7 workflows:not-green (1 pull_request workflow run at this head: wf1 completed/failure; every run must finish green before dori merge)");
  w.runs = runs({ id: 5, workflow_id: 1, status: "completed", conclusion: "success" }, { id: 6, workflow_id: 2, status: "in_progress", conclusion: null });
  await expect(mergePr(d, PR)).rejects.toThrow(/workflows:not-green \(1 pull_request workflow run at this head: wf2 in_progress\/-;/);
  w.runs = runs({ id: 7, workflow_id: 1, status: "completed", conclusion: "failure" }, { id: 4, workflow_id: 1, status: "completed", conclusion: "success" });
  await expect(mergePr(d, PR)).rejects.toThrow(/workflows:not-green \(1 pull_request workflow run at this head: wf1 completed\/failure;/);
  expect(merges(w)).toEqual([]);
  w.runs = runs({ id: 3, workflow_id: 1, status: "completed", conclusion: "cancelled" }, { id: 8, workflow_id: 1, status: "completed", conclusion: "success" });
  w.checks = [check("test", "COMPLETED", "SUCCESS")];
  expect(await mergePr(d, PR)).toMatch(/^MERGED acme\/app#7/);
});

test("a PR with no checks and no pull_request runs merges on the local test run, as before", async () => {
  const w = world();
  const d = deps(w);
  await reviewPr(d, PR, { dir: DIR });
  expect(await mergePr(d, PR)).toMatch(/^MERGED acme\/app#7 head=a{40} .*local tests passed at head/);
  expect(merges(w)).toHaveLength(1);
});
