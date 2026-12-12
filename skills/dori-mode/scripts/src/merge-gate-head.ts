import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

import { CheckpointError, takeLock } from "./checkpoint-lock.ts";
import type { FlowDeps } from "./done-flow.ts";
import { GateRefusal, type PrRef, receiptPath, unsupported } from "./merge-gate.ts";
import type { Ran } from "./run.ts";

type Prefix = "REVIEW_REFUSED" | "MERGE_REFUSED";
type WorkflowRun = { readonly id?: unknown; readonly workflow_id?: unknown; readonly name?: unknown; readonly status?: unknown; readonly conclusion?: unknown };
type Check = { readonly __typename?: unknown; readonly name?: unknown; readonly workflowName?: unknown; readonly context?: unknown; readonly status?: unknown; readonly conclusion?: unknown; readonly state?: unknown; readonly startedAt?: unknown };

const short = (sha: string): string => sha.slice(0, 12);

// the green of dori-superagent's gate: a neutral or skipped check is a skip, anything else that did not succeed is not green
const GREEN = new Set(["SUCCESS", "SKIPPED", "NEUTRAL"]);
const listed = (bad: readonly string[]): string => `${bad.slice(0, 3).join(", ")}${bad.length > 3 ? ", ..." : ""}`;

// GitHub checks at the head (gh's statusCheckRollup: CheckRun and StatusContext entries). A repo without checks merges on
// the local test run alone; one with checks merges only when every check finished green and at least one passed (a list
// of skips is no run, as in dori-superagent), so a red, running or queued check refuses the merge. The rollup keeps the
// entries a re-run replaced, so only the newest one of each check counts, as gh pr checks shows them (eliminateDuplicates).
const checksNotGreen = (all: readonly Check[]): string | undefined => {
  const key = (c: Check): string => `${String(c.__typename)}\0${String(c.workflowName ?? "")}\0${String(c.name ?? c.context ?? "")}`;
  const newest = new Map<string, Check>();
  for (const c of all) if (String(c.startedAt ?? "") >= String(newest.get(key(c))?.startedAt ?? "")) newest.set(key(c), c);
  const checks = [...newest.values()];
  const state = (c: Check): string => String(c.__typename === "StatusContext" ? c.state : c.status === "COMPLETED" ? c.conclusion : c.status);
  const bad = checks.filter((c) => !GREEN.has(state(c)));
  if (bad.length) return `checks:not-green (${bad.length} of ${checks.length} GitHub checks at this head: ${listed(bad.map((c) => `${String(c.name ?? c.context ?? "?")}=${state(c)}`))}; every check must finish green before dori merge)`;
  return checks.length && !checks.some((c) => state(c) === "SUCCESS") ? `checks:not-green (all ${checks.length} GitHub checks at this head were skipped)` : undefined;
};

// Upstream #280 (https://github.com/sisyphuslabs/dori-superagent/pull/280, carries #234): statusCheckRollup lists check
// runs only, so a pull_request workflow waiting for approval or that failed to start shows none and the PR read as one
// without CI. The newest pull_request run of each workflow at the head must be completed green (an older run a reopen or
// a rerun replaced does not count, as GitHub merges); a runs answer that is unreadable, cut off or malformed refuses.
const workflowRuns = async (deps: Pick<FlowDeps, "run">, pr: PrRef, sha: string, prefix: Prefix): Promise<string | undefined> => {
  const cannot = (why: string) => new GateRefusal(`${prefix} ${pr.id} cannot read the pull_request workflow runs at ${short(sha)}: ${why}; the merge stays refused until they can be read`);
  const r = await deps.run(["gh", "api", `repos/${pr.repo}/actions/runs?event=pull_request&head_sha=${sha}&per_page=100`]);
  if (r.code !== 0) throw cannot((r.err || r.out).trim().split("\n").slice(-1).join(" ").slice(0, 200) || `exit ${r.code}`);
  let answer: { readonly total_count?: unknown; readonly workflow_runs?: unknown };
  try {
    answer = JSON.parse(r.out) as typeof answer;
  } catch {
    throw cannot("the answer is not JSON");
  }
  const runs = answer?.workflow_runs;
  if (!Array.isArray(runs) || answer.total_count !== runs.length) throw cannot("the answer is cut off or has no workflow_runs list");
  const latest = new Map<number, WorkflowRun & { readonly id: number }>();
  for (const w of runs as WorkflowRun[]) {
    if (typeof w?.id !== "number" || typeof w.workflow_id !== "number") throw cannot("a workflow run has no id or workflow_id");
    const seen = latest.get(w.workflow_id);
    if (!seen || w.id > seen.id) latest.set(w.workflow_id, { ...w, id: w.id });
  }
  const bad = [...latest.values()].filter((w) => w.status !== "completed" || !GREEN.has(String(w.conclusion).toUpperCase()));
  if (!bad.length) return undefined;
  const named = bad.map((w) => `${String(w.name ?? "?")} ${String(w.status ?? "?")}/${String(w.conclusion ?? "-")}`);
  return `workflows:not-green (${bad.length} pull_request workflow run${bad.length > 1 ? "s" : ""} at this head: ${listed(named)}; every run must finish green before dori merge)`;
};

// Upstream #278 (https://github.com/sisyphuslabs/dori-superagent/pull/278, carries #232): dori review and dori merge of
// one (pr, sha) take turns. Without it, an earlier review could save CLEAR after a later one cleared the head, and a merge
// could pass on that CLEAR while the later review still ran. The lock is a flock (checkpoint-lock.ts), so a holder that
// dies frees it with no takeover by pid or age; the second actor is refused, never kept waiting.
// Checks and workflow runs are judged at merge only: a review runs the tests itself and may start while CI still runs.
export const holdHead = async (deps: Pick<FlowDeps, "run" | "config" | "clock">, pr: PrRef, view: Parameters<typeof unsupported>[0], prefix: Prefix): Promise<Disposable> => {
  const atMerge = async () => (prefix === "MERGE_REFUSED" ? (checksNotGreen((view.statusCheckRollup ?? []) as Check[]) ?? (await workflowRuns(deps, pr, view.headRefOid, prefix))) : undefined);
  const notHere = unsupported(view) ?? (await atMerge());
  if (notHere) throw new GateRefusal(`${prefix} ${pr.id} ${notHere}`);
  const lock = receiptPath(deps.config.stateDir, pr, view.headRefOid, "review").replace(/\.review\.json$/, ".lock");
  mkdirSync(dirname(lock), { recursive: true });
  try {
    const release = takeLock(lock, deps.clock.now(), "review/merge", `${pr.id}@${short(view.headRefOid)}`);
    return { [Symbol.dispose]: release };
  } catch (e) {
    if (!(e instanceof CheckpointError)) throw e;
    throw new GateRefusal(`${prefix} ${pr.id} head ${short(view.headRefOid)} is held by another dori review or merge (${e.message}); run it again once that one has finished`);
  }
};

const TOO_LARGE = /too_large|exceeded the maximum number of lines/;

// The PR's diff for its review. GitHub refuses one over 20000 lines (HTTP 406 too_large), seen on a 2.4k-line PR as well;
// then the same three-dot diff is read from the clean checkout the review already verified at the head, against the PR's
// base commit. Any other failure stays a failure, so the review is refused as before.
export const prDiff = async (deps: Pick<FlowDeps, "run">, pr: PrRef, root: string, sha: string): Promise<Ran> => {
  const gh = await deps.run(["gh", "pr", "diff", pr.number, "--repo", pr.repo]);
  if (gh.code === 0 || !TOO_LARGE.test(`${gh.err}\n${gh.out}`)) return gh;
  // gh pr view has no base commit field; the REST pull request has it as base.sha
  const view = await deps.run(["gh", "api", `repos/${pr.repo}/pulls/${pr.number}`]);
  if (view.code !== 0) return view;
  const base: unknown = (JSON.parse(view.out) as { base?: { sha?: unknown } }).base?.sha;
  if (typeof base !== "string" || !/^[0-9a-f]{40}$/.test(base)) return { code: 1, out: "", err: `${gh.err.trim()}; and gh named no base commit` };
  // the checkout's own diff drivers and textconv filters must not replace the patch the reviewer reads (an external driver
  // can print nothing and still exit 0), and an empty diff of a PR is no diff to review
  const local = await deps.run(["git", "-C", root, "diff", "--no-ext-diff", "--no-textconv", "--no-color", `${base}...${sha}`]);
  return local.code === 0 && !local.out.trim() ? { code: 1, out: "", err: `git diff ${base.slice(0, 12)}...${sha.slice(0, 12)} in ${root} printed nothing` } : local;
};
