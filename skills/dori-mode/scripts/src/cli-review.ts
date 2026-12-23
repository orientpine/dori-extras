import { resolve } from "node:path";
import { currentTmuxSession } from "./aoe.ts";
import { coreCli, coreHomes, coreReceiptNote } from "./core-cli.ts";
import { mergePr, parsePr, reviewPr } from "./merge-gate.ts";
import { run } from "./run.ts";
import type { Command } from "./cli-context.ts";
import { die } from "./cli-context.ts";

const reviewCommand: Command = async (context) => {
  const { key, flags, opt, lane, deps, many } = context;
  const pr = parsePr(key ?? die('usage: dori review <owner/repo#N> [--dir CHECKOUT] [--model M] [--lane K] [--no-test "<reason>"]'));
  const noTest = flags.values["no-test"] === undefined ? undefined : opt("no-test") || die('--no-test needs a reason: --no-test "<why this fix has no test>"');
  const laneKey = opt("lane");
  const here = laneKey ? "" : await currentTmuxSession(run).catch(() => "");
  const owner = laneKey ? await lane(laneKey) : here ? await deps.registry.byPane(here) : null;
  const out = await reviewPr(deps, pr, { dir: resolve(many("dir")[0] ?? process.cwd()), model: opt("model"), lane: owner, ...(noTest ? { noTest } : {}) });
  for (const line of out) console.log(line);
  if (/ verdict=BLOCK /.test(out.at(-1) ?? "")) process.exit(1);
  return;
};

const mergeCommand: Command = async (context) => {
  const { key, deps, flags } = context;
  const pr = parsePr(key ?? die("usage: dori merge <owner/repo#N> [--dry-run] [--delete-branch]"));
  // a repo in mergeGate.repos merges only through this gate (gateMissing), so the core's merge is never suggested for it
  const gated = Object.keys(deps.config.mergeGate.repos).some((repo) => repo.toLowerCase() === pr.repo.toLowerCase());
  const core = gated ? undefined : coreCli(process.env, new URL("./cli.ts", import.meta.url).pathname);
  console.log(await mergePr(deps, pr, { dryRun: Boolean(flags.values["dry-run"]), deleteBranch: Boolean(flags.values["delete-branch"]), coreNote: (id, sha) => (core ? coreReceiptNote(core, coreHomes(core, process.env["DORI_HOME"]), id, sha) : "") }));
  return;
};

export const reviewCommands: Readonly<Record<string, Command>> = {
  "review": reviewCommand,
  "merge": mergeCommand,
};
