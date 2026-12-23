import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { coreHomes, coreReceiptNote } from "../src/core-cli.ts";
import { mergePr, reviewPr } from "../src/merge-gate.ts";
import { withState } from "./fakes.ts";
import { A, B, cleanup, DIR, deps, merges, PR, world } from "./merge-gate-world.ts";

let state: ReturnType<typeof withState>;
beforeEach(() => { state = withState(); });
afterEach(() => { state.done(); cleanup(); });

const receipt = (home: string, sha: string, verdict: string, pr = "acme/app#7"): void => {
  mkdirSync(join(home, "receipts"), { recursive: true });
  writeFileSync(join(home, "receipts", `${pr.replace("/", "__").replace("#", "_")}@${sha}.json`), JSON.stringify({ pr, sha, verdict }));
};

// 2026-12-23: the lead reviewed a PR with the core CLI, and the short dori merge only said to review it again.
test("a PR only the core gate reviewed is refused with the core's own merge command, and nothing is merged", async () => {
  const w = world();
  const d = deps(w);
  const merge = () => mergePr(d, PR, { coreNote: (pr, sha) => coreReceiptNote("/c/cli.ts", [state.dir], pr, sha) });

  receipt(state.dir, B, "CLEAR");
  await expect(merge()).rejects.toThrow(/in a checkout of that head$/); // another head's receipt says nothing
  receipt(state.dir, A, "BLOCK");
  await expect(merge()).rejects.toThrow(/in a checkout of that head$/);
  receipt(state.dir, A, "CLEAR");
  await expect(merge()).rejects.toThrow(`merge there: DORI_HOME=${state.dir} bun /c/cli.ts merge 'acme/app#7'`);

  // this gate reviewed A, the core reviewed the commit pushed after it
  await reviewPr(d, PR, { dir: DIR });
  w.head = B;
  await expect(merge()).rejects.toThrow(/the last review was at aaaaaaaaaaaa .*; the core gate has a CLEAR receipt at this head/);
  expect(merges(w)).toEqual([]);
});

test("the receipt is found in any home the core uses, whatever the PR id's case, and the command survives a space", () => {
  const home = join(state.dir, "a b");
  const core = join(home, ".dori", "core", "src", "cli.ts");
  receipt(join(home, ".dori-up"), A, "CLEAR", "Acme/App#7");
  expect(coreReceiptNote(core, coreHomes(core, undefined, home), "acme/app#7", A))
    .toEndWith(`DORI_HOME='${home}/.dori-up' bun '${core}' merge 'Acme/App#7'`);
  expect(coreHomes(core, "/set", home)).toEqual(["/set", join(home, ".dori"), join(home, ".dori-up"), join(home, ".dori")]);
});

test("dori merge itself names the core's command", () => {
  const home = join(state.dir, "home");
  const core = join(home, ".dori-up", "src", "src", "cli.ts");
  mkdirSync(join(core, ".."), { recursive: true });
  writeFileSync(core, "");
  receipt(join(home, ".dori-up"), A, "CLEAR");
  const bin = join(state.dir, "bin");
  mkdirSync(bin);
  const view = JSON.stringify({ state: "OPEN", headRefOid: A, mergedAt: null, mergeCommit: null, title: "demo", statusCheckRollup: [], autoMergeRequest: null });
  writeFileSync(join(bin, "gh"), `#!/bin/sh\ncase "$1 $2" in "pr view") echo '${view}';; "api "*) echo '{"total_count":0,"workflow_runs":[]}';; *) echo "unexpected gh $*" >&2; exit 9;; esac\n`, { mode: 0o755 });
  const { DORI_HOME: _h, DORI_CORE_CLI: _c, DORI_CONFIG: _f, ...env } = process.env;
  const p = Bun.spawnSync([process.execPath, join(import.meta.dir, "../src/cli.ts"), "merge", "acme/app#7", "--dry-run"],
    { env: { ...env, HOME: home, PATH: `${bin}:${process.env["PATH"]}` }, cwd: state.dir });
  expect(p.stderr.toString()).toContain(`merge there: DORI_HOME=${join(home, ".dori-up")} bun ${core} merge 'acme/app#7'`);
  expect(p.exitCode).toBe(1);
});
