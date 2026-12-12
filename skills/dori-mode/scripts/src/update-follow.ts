import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { UpdateFollow } from "./config-types.ts";
import { takeLock } from "./file-lock.ts";
import { pidAlive } from "./heavy-slot.ts";
import type { Report, UpdateDeps, UpdateOptions } from "./update.ts";

class FollowError extends Error {}

const isArgv = (value: unknown): boolean => Array.isArray(value) && typeof value[0] === "string" && value[0] !== "" && value.every((part) => typeof part === "string");

export const followProblem = (value: unknown): string | undefined => {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) return "update.follow must be a list of {repo, branch?, check?, checkTimeoutSec?}";
  for (const [i, entry] of value.entries()) {
    const f: Record<string, unknown> = entry !== null && typeof entry === "object" ? entry : {};
    if (typeof f["repo"] !== "string" || f["repo"] === "") return `update.follow[${i}].repo must be a clone path`;
    if (f["branch"] !== undefined && (typeof f["branch"] !== "string" || f["branch"].trim() === "")) return `update.follow[${i}].branch must be a branch name`;
    const check = f["check"];
    if (check !== undefined && !(Array.isArray(check) && check.every(isArgv))) return `update.follow[${i}].check must be a list of argv lists, e.g. [["bun", "run", "ci"]]`;
    const timeout = f["checkTimeoutSec"];
    if (timeout !== undefined && !(typeof timeout === "number" && Number.isFinite(timeout) && timeout > 0)) return `update.follow[${i}].checkTimeoutSec must be a number of seconds above 0`;
  }
  return undefined;
};

// A check runs another project's own code (its suite, bun install's lifecycle scripts): it gets only the variables a build
// needs, never the rest of the update unit's environment (dori.env tokens, HC_SESSION, GH_TOKEN, API keys, SSH_AUTH_SOCK).
// Only variables are filtered: the check still runs as this user, so files under HOME and the sockets under
// XDG_RUNTIME_DIR stay reachable. Follow only an upstream trusted as much as this Dori's own code.
const CHECK_VARS = new Set(["PATH", "HOME", "USER", "LOGNAME", "SHELL", "TERM", "TMPDIR", "LANG", "TZ", "BUN_INSTALL", "CI"]);
const checkEnv = (): Record<string, undefined> =>
  Object.fromEntries(Object.keys(process.env).filter((name) => !CHECK_VARS.has(name) && !name.startsWith("LC_") && !name.startsWith("XDG_")).map((name) => [name, undefined]));

// The line a failed check is told by: bun test's first failing test, else an error line, else its last line. The alert
// goes through dori send, which types nothing that holds a backtick or $( (UNSAFE_TEXT), so neither is kept, and is one
// line.
const safe = (text: string): string => text.replaceAll("`", "'").replaceAll("$(", "$ (").replace(/\s+/g, " ").trim().slice(0, 300);
const failLine = (text: string): string => {
  const lines = text.split("\n").map((line) => line.trim()).filter(Boolean);
  return safe((lines.find((line) => line.startsWith("(fail)")) ?? lines.find((line) => line.startsWith("error:")) ?? lines.at(-1) ?? "").slice(0, 200));
};

/**
 * One followed clone (update.follow): fetch its branch's upstream, run the checks in a throwaway worktree of the new
 * commit, and fast-forward the clone only when every check passed. A failing commit leaves the clone where it was,
 * alerts once and is not checked again until the upstream moves on.
 */
const followOne = async (deps: UpdateDeps, follow: UpdateFollow, base: string, report: Report): Promise<boolean> => {
  const { repo } = follow;
  const run = (argv: readonly string[], timeoutMs = 60_000) => deps.git(argv, { timeoutMs });
  const git = async (args: readonly string[]): Promise<string> => {
    const result = await run(["git", "-C", repo, ...args]);
    if (result.code !== 0) throw new FollowError(`git ${args[0]}: ${result.err || result.out || `exit ${result.code}`}`);
    return result.out;
  };
  // on follow.branch: ""; off it (another branch, a detached HEAD): the line to log
  const offBranch = async (): Promise<string> => {
    const on = await run(["git", "-C", repo, "symbolic-ref", "-q", "--short", "HEAD"]);
    if (on.code !== 0 && on.code !== 1) throw new FollowError(`git symbolic-ref: ${on.err || on.out || `exit ${on.code}`}`);
    return on.code === 0 && on.out === follow.branch ? "" : `FOLLOW_SKIPPED ${repo} off-branch ${on.code === 0 ? on.out : "detached"}: only ${follow.branch} is followed`;
  };
  const off = await offBranch();
  if (off) { report.emit(off); return true; }
  await git(["fetch", "--quiet"]);
  const head = await git(["rev-parse", "HEAD"]);
  const next = await git(["rev-parse", "@{upstream}"]);
  if (head === next) { deps.print(`FOLLOW_UP_TO_DATE ${repo} ${head.slice(0, 7)}`); rmSync(`${base}.alerted`, { force: true }); return true; }
  const ahead = await run(["git", "-C", repo, "merge-base", "--is-ancestor", head, next]);
  if (ahead.code !== 0) throw new FollowError(`${next.slice(0, 7)} is not a fast-forward of ${head.slice(0, 7)}`);
  // a tracked change would make the fast-forward fail after minutes of checks; untracked files do not stop it
  const dirty = await git(["status", "--porcelain", "--untracked-files=no"]);
  if (dirty) throw new FollowError(`tracked files changed in the clone, nothing checked: ${dirty.split("\n").slice(0, 3).join(", ")}`);
  const held = `${base}.held`;
  const [heldSha, heldLine] = existsSync(held) ? readFileSync(held, "utf8").split("\n") : [];
  if (heldSha === next) {
    // reported by the run that found it: a held commit is not a new failure of every later run (and of the timer unit);
    // its alert goes out again only if it never reached the lead (once.alert skips a delivered line)
    deps.print(`FOLLOW_HELD ${repo} ${next.slice(0, 7)} already failed its checks; ${head.slice(0, 7)} stays`);
    if (heldLine) await report.alert(heldLine);
    return true;
  }
  if (follow.check.length > 0) {
    const dir = `${base}-check`;
    const clear = async (): Promise<void> => {
      await run(["git", "-C", repo, "worktree", "remove", "--force", dir]);
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch (error) {
        // a leftover the next run removes first; it must not turn a held check into a second, FOLLOW_FAIL alert
        if (!(error instanceof Error)) throw error;
        report.emit(`FOLLOW_CLEANUP ${dir}: ${safe(error.message)}`);
      }
      await run(["git", "-C", repo, "worktree", "prune"]);
    };
    await clear();
    await git(["worktree", "add", "--detach", dir, next]);
    try {
      for (const argv of follow.check) {
        // coreutils timeout kills the check's whole process group (bun run ci starts more processes), not only argv[0]
        const timed = ["timeout", "--kill-after=10", String(follow.checkTimeoutSec), ...argv];
        const result = await deps.git(timed, { cwd: dir, timeoutMs: (follow.checkTimeoutSec + 30) * 1000, env: checkEnv() });
        if (result.code === 0) continue;
        // timeout exits 124, or 137 when the check ignored SIGTERM and --kill-after killed it
        const why = result.code === 124 || result.code === 137 ? `timed out after ${follow.checkTimeoutSec}s` : failLine(`${result.out}\n${result.err}`);
        const line = `FOLLOW_HELD ${repo} ${next.slice(0, 7)} failed '${safe(argv.join(" "))}' (exit ${result.code}${why ? `: ${why}` : ""}); ${head.slice(0, 7)} stays`;
        writeFileSync(held, `${next}\n${line}`);
        report.emit(line);
        await report.alert(line);
        return false;
      }
    } finally {
      await clear();
    }
  }
  // the clone may have been switched or moved while the checks ran: only the checked step from head on follow.branch lands
  const moved = await offBranch();
  if (moved) { report.emit(moved); return true; }
  const now = await git(["rev-parse", "HEAD"]);
  if (now !== head) throw new FollowError(`HEAD moved from ${head.slice(0, 7)} to ${now.slice(0, 7)} while the checks ran; nothing merged`);
  await git(["merge", "--ff-only", "--quiet", next]);
  rmSync(held, { force: true });
  rmSync(`${base}.alerted`, { force: true });
  report.emit(`FOLLOWED ${repo} ${head.slice(0, 7)}..${next.slice(0, 7)} checks=${follow.check.length}`);
  return true;
};

/** Every update.follow clone, after the Dori's own clone; only `--pull` follows (the path unit applies, it never fetches). */
export const followAll = async (deps: UpdateDeps, options: UpdateOptions, report: Report): Promise<boolean> => {
  const { follow: follows } = deps.config.update;
  if (!options.pull || follows.length === 0) return true;
  if (options.dryRun) {
    for (const f of follows) deps.print(`DRY_RUN follow ${f.repo}: fetch, ${f.check.length} check(s), merge --ff-only (not executed)`);
    return true;
  }
  let ok = true;
  for (const follow of follows) {
    // the path's letters and a hash of the whole path: /a/b and /a-b keep apart
    const slug = follow.repo.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "");
    const base = resolve(deps.config.stateDir, `follow-${slug}-${Bun.hash(follow.repo).toString(16).slice(0, 8)}`);
    const alerted = `${base}.alerted`;
    // the same failure every 10 minutes reaches the lead once; a different line, or a success in between, alerts again,
    // and an alert that did not reach the lead is sent again by the next run
    const once: Report = { emit: report.emit, alert: async (line) => {
      if (existsSync(alerted) && readFileSync(alerted, "utf8") === line) return true;
      const sent = await report.alert(line);
      if (sent) writeFileSync(alerted, line);
      return sent;
    } };
    let lock = "";
    try {
      // one follower per clone, never waited for, in the clone's own git dir so another Dori following the same clone
      // sees it too; a run that finds it held leaves the clone to that run
      const gitDir = await deps.git(["git", "-C", follow.repo, "rev-parse", "--absolute-git-dir"], { timeoutMs: 60_000 });
      if (gitDir.code !== 0) throw new FollowError(`git rev-parse: ${gitDir.err || gitDir.out || `exit ${gitDir.code}`}`);
      const file = join(gitDir.out, "dori-follow.lock");
      const busy = takeLock(file, pidAlive, new Date(deps.clock.now()).toISOString(), "dori update follow");
      if (busy) { deps.print(`FOLLOW_BUSY ${follow.repo} ${busy}`); continue; }
      lock = file;
      if (!(await followOne(deps, follow, base, once))) ok = false;
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      const line = `FOLLOW_FAIL ${follow.repo} ${safe(error.message)}`;
      once.emit(line);
      await once.alert(line);
      ok = false;
    } finally {
      if (lock) rmSync(lock, { force: true });
    }
  }
  return ok;
};
