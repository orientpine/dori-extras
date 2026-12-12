import type { FlowDeps } from "./done-flow-state.ts";
import type { Lane } from "./registry.ts";
import { checkDone, type SignalIo } from "./done-signals.ts";
import { gateMissing } from "./merge-gate.ts";

export const signalIo = (deps: FlowDeps, lane: Lane): SignalIo => ({ cwd: lane.cwd ?? deps.config.defaultCwd, ...deps.signalIo });

export const windowMs = (deps: FlowDeps): number => deps.config.closeAfterMin * 60_000;

export const reopenedText = (key: string, why: string): string =>
  `[LEAD] your done claim for ${key} is taken back: ${why}. The lane is working again and does not close on a timer; when this work is done, claim again with dori claim-done ${key}.`;

// The lane's Done signals and merge gate as they read now: the refusal lines, or the checks when all are live.
export const verifyDone = async (deps: FlowDeps, lane: Lane): Promise<{ readonly lines: string[]; readonly checks?: Awaited<ReturnType<typeof checkDone>> }> => {
  const checks = await checkDone(lane.done, deps.run, signalIo(deps, lane));
  const lines = checks.map((c) => `SIGNAL ${c.ok ? "OK " : "NOT"} ${c.signal} -> ${c.detail}`);
  if (checks.some((c) => !c.ok)) return { lines: [...lines, `REFUSED ${lane.key}: a Done signal is not live`] };
  const ungated = await gateMissing(deps, lane.done);
  if (ungated.length) return { lines: [...lines, ...ungated, `REFUSED ${lane.key}: a PR of a gated repo was not merged through dori merge`] };
  return { lines, checks };
};
