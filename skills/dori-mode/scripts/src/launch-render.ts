import { resolve } from "node:path";
import { configPath } from "./config.ts";
import type { FlowDeps } from "./done-flow.ts";
import type { Lane } from "./registry.ts";
import { iso, runtimesOf } from "./run.ts";
import { normalizeLeadPane } from "./lead-ref.ts";
import { homeSelectors } from "./home-env.ts";
import { type LaunchInput, LaunchError } from "./launch-types.ts";
import { footer } from "./launch-footer.ts";
import { intentFields } from "./launch-state.ts";
import { withoutLessons, repoLessons } from "./launch-context.ts";
import { laneModel } from "./lane-model.ts";

// only a chosen model is recorded; modelPinned marks one chosen with --model, so a revive starts it again
const draftLane = (deps: FlowDeps, input: LaunchInput, model = laneModel(deps.config, {}, input.model)): Lane => ({
  ...(input.noThread?.trim() ? { noThread: input.noThread.trim() } : {}),
  ...(input.whyNew?.trim() ? { whyNew: input.whyNew.trim() } : {}),
  // the brief as an absolute path: the audit and freshness read it from another directory than the lead's
  key: input.key, title: input.title, thread: input.thread ?? "none", brief: resolve(input.brief), done: input.done, cwd: input.cwd ?? deps.config.defaultCwd,
  ...(model ? { model } : {}),
  ...(input.model ? { modelPinned: true } : {}),
  ...(input.tags?.length ? { tags: input.tags } : {}), ...intentFields(input), openedAt: iso(deps.clock),
  ...(input.budget && Object.keys(input.budget).length ? { budget: input.budget } : {}), ...(input.activityPaths?.length ? { activityPaths: input.activityPaths } : {}),
});

export type Rendered = {
  readonly draft: Lane;
  readonly text: string;
  // the lessons' warnings, for the lead and the watch log
  readonly lines: readonly string[];
};

// The brief as the lane will read it: the lead's text as written, then the repo's lessons and the footer. No owner directive and no step block goes in (owner Q738, 2026-12-04: what a lane must keep
// is held by checks in the code, not by brief text).
export const renderBrief = async (deps: FlowDeps, input: LaunchInput): Promise<Rendered> => {
  const briefFile = Bun.file(input.brief);
  if (!(await briefFile.exists())) throw new LaunchError(`brief not found: ${input.brief}`);
  // a brief launched before carries the lessons launch wrote then (one maybe retired since): only that block is cut and made
  // anew; text added after the footer since (backlog's read-only rule, an owner's answer) stays as it is
  const lead = withoutLessons(await briefFile.text()).replace(/\s*$/, "");
  const draft = draftLane(deps, input);
  const lessons = repoLessons(deps, draft.cwd ?? deps.config.defaultCwd, lead);
  const instance = { config: resolve(configPath()), stateDir: resolve(deps.config.stateDir) };
  // https://github.com/sisyphuslabs/dori-superagent/pull/284: bind terminal-lane reports only for an explicit lead placement.
  const sendTo = deps.config.leadRuntime ? normalizeLeadPane(deps.config.leadPane, runtimesOf(deps.run, deps.config).lead.kind) : undefined;
  // the selectors as this process reads them: absolute, with symlinks and .. kept (reviews 1 and 2 of #529, home-env.ts)
  const selectors = sendTo ? homeSelectors(deps.config) : undefined;
  const leadSelectors = selectors ? { config: selectors.DORI_CONFIG, stateDir: selectors.DORI_STATE_DIR } : undefined;
  const envFile = selectors && process.env["DORI_ENV_FILE"] ? selectors.DORI_ENV_FILE : undefined;
  return { draft, lines: lessons.warnings, text: `${lead}\n${lessons.section ? `${lessons.section}\n` : ""}${footer(draft, deps.config.leadPane, deps.config.backend, Object.keys(deps.config.mergeGate.repos), { ...instance, ...(sendTo && leadSelectors ? { sendTo, lead: leadSelectors } : {}), ...(envFile ? { envFile } : {}) })}` };
};

// The first lines of the lead's brief (headings and blank lines left out), for the thread's first message.
export const briefSummary = (brief: string, lines = 4): string =>
  brief.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#")).slice(0, lines).map((l) => (l.length > 200 ? `${l.slice(0, 199)}…` : l)).join("\n");

// discord.laneStartText filled in; a line whose placeholder has nothing to fill (a lane without --goal) is left out.
export const laneStartText = (template: string, lane: Lane, brief: string): string => {
  const values: Record<string, string> = { title: lane.title, goal: lane.goal ?? "", brief: briefSummary(brief), done: lane.done, key: lane.key, pane: lane.pane ?? "" };
  const text = template
    .split("\n")
    .filter((line) => [...line.matchAll(/\{(\w+)\}/g)].every(([, k]) => !(k && k in values) || values[k]))
    .map((line) => line.replace(/\{(\w+)\}/g, (m, k: string) => values[k] ?? m))
    .join("\n");
  return text.length > 1900 ? `${text.slice(0, 1899)}…` : text;
};

