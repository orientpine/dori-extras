import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { defaultConfig } from "../src/config.ts";
import type { UpdateFollow } from "../src/config-types.ts";
import { run } from "../src/run.ts";
import type { UpdateDeps } from "../src/update.ts";
import { withState } from "./fakes.ts";

export const pull = { pull: true, dryRun: false };
export const git = async (...args: string[]): Promise<string> => {
  const result = await run(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args]);
  if (result.code !== 0) throw new Error(`git ${args.join(" ")}: ${result.err}`);
  return result.out;
};

// A real upstream (bare), a real followed clone and real checks: the fast-forward and the hold are git's own answers.
// update.repo, this Dori's own clone of the same upstream with no services, pulls first and restarts nothing.
export const followFixture = async () => {
  const state = withState();
  const origin = join(state.dir, "origin.git");
  const clone = join(state.dir, "clone");
  const own = join(state.dir, "own");
  const work = join(state.dir, "work");
  const lines: string[] = [];
  const alerts: string[] = [];
  // Pushes one commit to the upstream; `broken` makes the default check fail on that commit.
  const publish = async (name: string, broken = false): Promise<string> => {
    writeFileSync(join(work, name), name);
    if (broken) writeFileSync(join(work, "broken"), "");
    else await run(["rm", "-f", join(work, "broken")]);
    await git("-C", work, "add", "-A");
    await git("-C", work, "commit", "-qm", name);
    await git("-C", work, "push", "-q", "origin", "main");
    return git("-C", work, "rev-parse", "HEAD");
  };
  const depsWith = (follow: Partial<UpdateFollow>, more: Partial<UpdateDeps> = {}): UpdateDeps => ({
    config: { ...defaultConfig(), stateDir: state.dir, watchLog: join(state.dir, "lanes.log"), update: {
      ...defaultConfig().update, repo: own, alertPane: "lead", readyTimeoutSec: 5,
      follow: [{ repo: clone, branch: "main", check: [["sh", "-c", "echo ran >> ../checks.log; test ! -f broken"]], checkTimeoutSec: 30, services: [], ...follow }],
    } },
    configPath: join(state.dir, "config.json"), git: run, systemctl: run,
    clock: { now: () => 0, sleep: async () => {} },
    send: async (pane, text) => { alerts.push(`${pane} ${text}`); return true; },
    print: (line) => lines.push(line),
    ...more,
  });
  const checkRuns = (): number => existsSync(join(state.dir, "checks.log")) ? readFileSync(join(state.dir, "checks.log"), "utf8").split("\n").filter(Boolean).length : 0;
  await git("init", "-q", "--bare", "-b", "main", origin);
  await git("clone", "-q", origin, work);
  await git("-C", work, "checkout", "-q", "-b", "main");
  await publish("one");
  await git("clone", "-q", origin, clone);
  await git("clone", "-q", origin, own);
  writeFileSync(join(state.dir, "update.json"), JSON.stringify({ applied: await git("-C", own, "rev-parse", "HEAD"), keys: [] }));
  return { state, origin, clone, own, work, lines, alerts, publish, depsWith, checkRuns };
};
export type FollowFixture = Awaited<ReturnType<typeof followFixture>>;
