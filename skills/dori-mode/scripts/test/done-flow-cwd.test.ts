import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, posix, win32 } from "node:path";
import { claimDone, unpushedWork, watchTick } from "../src/done-flow.ts";
import { statePathspec } from "../src/done-flow-worktrees.ts";
import { run } from "../src/run.ts";
import type { Lane } from "../src/registry.ts";
import { depsFor, fakeClock, newWorld, withState, type World } from "./fakes.ts";

const T0 = Date.parse("2026-01-01T12:00:00.000Z");

const MIN = 60_000;


const lane: Lane = { key: "demo-lane", title: "demo", thread: "chat:team/123", pane: "w:p1", brief: "/briefs/demo.md", done: "merged acme/app#1; closed acme/app#2", cwd: "/repo", openedAt: new Date(T0 - 60 * MIN).toISOString() };

let state: ReturnType<typeof withState>;
let world: World;
const at = (ms: number) => depsFor(world, fakeClock(ms), state.dir, { hooks: { threadDone: ["notify", "{thread}", "{text}"] } });
const closedVia = () => world.calls.filter((c) => c[0] === "herdr" && (c[1] === "pane" || c[1] === "tab") && c[2] === "close");

beforeEach(async () => {
  state = withState();
  world = newWorld();
  await at(T0).registry.write(lane);
});
afterEach(() => state.done());

// dori-superagent issue #40 reproduced here (MIT): https://github.com/sisyphuslabs/dori-superagent/issues/40
// A lane that never made a worktree works straight in its cwd; its work there was checked nowhere.
const cwdOnly = "worktree /repo\nHEAD 1111111\nbranch refs/heads/main";

test("a lane with no worktree of its own and uncommitted changes in its cwd is not closed", async () => {
  world.worktreeList = cwdOnly;
  world.dirty = " M src/app.ts";
  await claimDone(at(T0), lane, "merged acme/app#1");
  await watchTick(at(T0 + 6 * MIN));
  expect((await at(T0).registry.read("demo-lane"))?.objection?.reasons).toEqual(["unpushed work in /repo"]);
  expect(closedVia()).toHaveLength(0);
});

test("a lane with no worktree of its own and unpushed commits in its cwd is not closed", async () => {
  world.worktreeList = cwdOnly;
  world.aheadCount = "1";
  await claimDone(at(T0), lane, "merged acme/app#1");
  await watchTick(at(T0 + 6 * MIN));
  expect((await at(T0).registry.read("demo-lane"))?.objection?.reasons).toEqual(["unpushed work in /repo"]);
  expect(closedVia()).toHaveLength(0);
});

test("a lane with a clean worktree of its own is not held by changes in the human's checkout", async () => {
  world.dirtyIn = { "/repo": " M notes.md" };
  world.aheadIn = { "/repo": "3" };
  await claimDone(at(T0), lane, "merged acme/app#1 abc123");
  const lines = await watchTick(at(T0 + 6 * MIN));
  expect(lines.at(-1)).toStartWith("LANE_CLOSED demo-lane ");
});

test("a cwd that is no git checkout raises no objection of its own", async () => {
  world.inGit = false;
  const noGitDir = (ms: number) => ({ ...at(ms), exists: (p: string) => !p.endsWith("/.git") });
  await claimDone(noGitDir(T0), lane, "merged acme/app#1 abc123");
  const lines = await watchTick(noGitDir(T0 + 6 * MIN));
  expect(lines.at(-1)).toStartWith("LANE_CLOSED demo-lane ");
});

test("a cwd that is a symlink into a subdirectory of a real checkout is checked there", async () => {
  const g = async (...a: string[]) => expect((await run(["git", ...a])).code).toBe(0);
  const repo = join(state.dir, "checkout");
  await g("init", "-q", "--bare", "-b", "main", join(state.dir, "origin.git"));
  await g("clone", "-q", join(state.dir, "origin.git"), repo);
  mkdirSync(join(repo, "sub"));
  writeFileSync(join(repo, "sub", "a.txt"), "one\n");
  await g("-C", repo, "add", "sub/a.txt");
  await g("-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "one");
  await g("-C", repo, "push", "-q", "origin", "main");
  writeFileSync(join(repo, "sub", "a.txt"), "two\n");
  const link = join(state.dir, "lane-src");
  symlinkSync(join(repo, "sub"), link);
  const deps = { ...at(T0), run, exists: existsSync, config: { ...at(T0).config, defaultCwd: state.dir } };
  expect(await unpushedWork(deps, { ...lane, cwd: link })).toEqual([`unpushed work in ${link}`]);
  // the same checkout broken: its .git is found on the physical path, not the symlink's
  writeFileSync(join(repo, ".git", "config"), "[core\n");
  expect(await unpushedWork(deps, { ...lane, cwd: link })).toEqual([`unpushed work in ${link} (git state unreadable)`]);
});

test("a dangling .git symlink holds the lane, and a GIT_DIR in the watcher's environment does not hide the cwd's work", async () => {
  const realDeps = { ...at(T0), run, exists: existsSync, config: { ...at(T0).config, defaultCwd: state.dir } };
  const dangling = join(state.dir, "dangling");
  mkdirSync(dangling);
  symlinkSync(join(state.dir, "gone"), join(dangling, ".git"));
  expect(await unpushedWork(realDeps, { ...lane, cwd: dangling })).toEqual([`unpushed work in ${dangling} (git state unreadable)`]);
  const repo = join(state.dir, "plain");
  expect((await run(["git", "init", "-q", repo])).code).toBe(0);
  writeFileSync(join(repo, "a.txt"), "one\n");
  expect((await run(["git", "-C", repo, "add", "a.txt"])).code).toBe(0);
  expect((await run(["git", "-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "one"])).code).toBe(0);
  writeFileSync(join(repo, "a.txt"), "two\n");
  const saved = process.env["GIT_DIR"];
  process.env["GIT_DIR"] = join(state.dir, "nowhere");
  try {
    expect(await unpushedWork(realDeps, { ...lane, cwd: repo })).toEqual([`unpushed work in ${repo}`]);
    // the lane's own worktree, found by its name, is still found: the human's dirty checkout does not hold the lane
    expect((await run(["git", "-C", repo, "worktree", "add", "-q", "-b", "demo-lane", join(state.dir, "wt", "demo-lane")], { env: { GIT_DIR: undefined } })).code).toBe(0);
    expect(await unpushedWork(realDeps, { ...lane, cwd: repo })).toEqual([`unpushed work in ${join(state.dir, "wt", "demo-lane")}`]);
  } finally {
    if (saved === undefined) delete process.env["GIT_DIR"];
    else process.env["GIT_DIR"] = saved;
  }
});

test("a fresh repository with no commit yet is checked for staged work, not called unreadable; a HEAD git cannot read is", async () => {
  const realDeps = { ...at(T0), run, exists: existsSync, config: { ...at(T0).config, defaultCwd: state.dir } };
  const fresh = join(state.dir, "fresh");
  expect((await run(["git", "init", "-q", "-b", "main", fresh])).code).toBe(0);
  expect(await unpushedWork(realDeps, { ...lane, cwd: fresh })).toEqual([]);
  writeFileSync(join(fresh, "a.txt"), "one\n");
  expect((await run(["git", "-C", fresh, "add", "a.txt"])).code).toBe(0);
  expect(await unpushedWork(realDeps, { ...lane, cwd: fresh })).toEqual([`unpushed work in ${fresh}`]);
  // a history git cannot walk: HEAD resolves and status reads its tree, but the parent commit's object is gone
  const commit = (m: string) => run(["git", "-C", fresh, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qam", m]);
  expect((await commit("one")).code).toBe(0);
  const parent = (await run(["git", "-C", fresh, "rev-parse", "HEAD"])).out;
  writeFileSync(join(fresh, "a.txt"), "two\n");
  expect((await commit("two")).code).toBe(0);
  rmSync(join(fresh, ".git", "objects", parent.slice(0, 2), parent.slice(2)));
  expect((await run(["git", "-C", fresh, "status", "--porcelain"])).code).toBe(0);
  expect(await unpushedWork(realDeps, { ...lane, cwd: fresh })).toEqual([`unpushed work in ${fresh} (git state unreadable)`]);
});

test("a cwd checkout with no remote has nowhere to push: its commits pass, its uncommitted changes hold the lane; a branch with no upstream in a checkout with a remote still holds", async () => {
  const realDeps = { ...at(T0), run, exists: existsSync, config: { ...at(T0).config, defaultCwd: state.dir } };
  const g = async (...a: string[]) => expect((await run(["git", ...a])).code).toBe(0);
  const docs = join(state.dir, "documents");
  await g("init", "-q", "-b", "main", docs);
  writeFileSync(join(docs, "AGENTS.md"), "one\n");
  await g("-C", docs, "add", "AGENTS.md");
  await g("-C", docs, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "one");
  expect(await unpushedWork(realDeps, { ...lane, cwd: docs })).toEqual([]);
  writeFileSync(join(docs, "AGENTS.md"), "two\n");
  expect(await unpushedWork(realDeps, { ...lane, cwd: docs })).toEqual([`unpushed work in ${docs}`]);
  // a remote exists, the branch was never pushed and has no upstream: its commit is still unpushed
  const repo = join(state.dir, "cloned");
  await g("init", "-q", "--bare", "-b", "main", join(state.dir, "origin.git"));
  await g("clone", "-q", join(state.dir, "origin.git"), repo);
  await g("-C", repo, "checkout", "-q", "-b", "topic");
  writeFileSync(join(repo, "a.txt"), "one\n");
  await g("-C", repo, "add", "a.txt");
  await g("-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "one");
  expect(await unpushedWork(realDeps, { ...lane, cwd: repo })).toEqual([`unpushed work in ${repo}`]);
});

test("a cwd checkout whose only remote is this Dori's stateGit backup has nowhere to push; a real remote besides is the one counted", async () => {
  const base = at(T0).config;
  const withRepo = (repo: string) => ({ ...at(T0), run, exists: existsSync, config: { ...base, defaultCwd: state.dir, stateGit: { ...base.stateGit, backup: { ...base.stateGit.backup, repo } } } });
  const realDeps = withRepo("Acme/Dori-Local-Demo");
  const g = async (...a: string[]) => expect((await run(["git", ...a])).code).toBe(0);
  const docs = join(state.dir, "documents");
  const commit = async (text: string) => {
    writeFileSync(join(docs, "AGENTS.md"), text);
    await g("-C", docs, "add", "AGENTS.md");
    await g("-C", docs, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", text);
  };
  await g("init", "-q", "-b", "main", docs);
  await commit("one\n");
  // what state-backup leaves: a snapshot of HEAD's tree on its own history, under the backup remote's refs
  const tree = (await run(["git", "-C", docs, "rev-parse", "HEAD^{tree}"])).out.trim();
  const snap = (await run(["git", "-C", docs, "-c", "user.name=t", "-c", "user.email=t@t", "commit-tree", tree, "-m", "backup"])).out.trim();
  await g("-C", docs, "update-ref", "refs/remotes/backup/documents-demo", snap);
  await g("-C", docs, "remote", "add", "backup", "git@github.com:acme/dori-local-demo.git");
  await commit("two\n");
  await commit("three\n");
  expect(await unpushedWork(realDeps, { ...lane, cwd: docs })).toEqual([]);
  writeFileSync(join(docs, "AGENTS.md"), "dirty\n");
  expect(await unpushedWork(realDeps, { ...lane, cwd: docs })).toEqual([`unpushed work in ${docs}`]);
  await g("-C", docs, "checkout", "-q", "--", "AGENTS.md");
  // a remote named backup at another repository, or a Dori with no backup repo, is a real remote: the commits hold
  await g("-C", docs, "remote", "set-url", "backup", "https://github.com/acme/other.git");
  expect(await unpushedWork(realDeps, { ...lane, cwd: docs })).toEqual([`unpushed work in ${docs}`]);
  await g("-C", docs, "remote", "set-url", "backup", "https://github.com/acme/dori-local-demo.git");
  expect(await unpushedWork(realDeps, { ...lane, cwd: docs })).toEqual([]);
  expect(await unpushedWork(withRepo(""), { ...lane, cwd: docs })).toEqual([`unpushed work in ${docs}`]);
  // with a real remote too, a commit only it lacks holds, even when a backup ref holds that commit
  await g("init", "-q", "--bare", "-b", "main", join(state.dir, "origin.git"));
  await g("-C", docs, "remote", "add", "origin", join(state.dir, "origin.git"));
  await g("-C", docs, "push", "-q", "origin", "main");
  expect(await unpushedWork(realDeps, { ...lane, cwd: docs })).toEqual([]);
  await commit("four\n");
  await g("-C", docs, "update-ref", "refs/remotes/backup/documents-demo", "HEAD");
  expect(await unpushedWork(realDeps, { ...lane, cwd: docs })).toEqual([`unpushed work in ${docs}`]);
  await g("-C", docs, "push", "-q", "origin", "main");
  expect(await unpushedWork(realDeps, { ...lane, cwd: docs })).toEqual([]);
});

// a lane in ~/.soodori/qa works inside the state-git repo (~/.soodori): dori rewrites its state/*.json there all the time
test("in a cwd checkout holding this Dori's stateDir, dori's own state files are no lane work; any other change still holds", async () => {
  const g = async (...a: string[]) => expect((await run(["git", ...a])).code).toBe(0);
  const home = join(state.dir, "dori-home");
  const stateDir = join(home, "state");
  const cwd = join(home, "qa");
  mkdirSync(join(stateDir, "lanes"), { recursive: true });
  mkdirSync(cwd, { recursive: true });
  await g("init", "-q", "-b", "main", home);
  for (const f of ["config.json", "state/herdr-sessions.json", "state/lanes/a.json"]) writeFileSync(join(home, f), "{}\n");
  await g("-C", home, "add", ".");
  await g("-C", home, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "state");
  const realDeps = { ...at(T0), run, exists: existsSync, config: { ...at(T0).config, defaultCwd: state.dir, stateDir: join(cwd, "..", "state") } };
  writeFileSync(join(stateDir, "herdr-sessions.json"), '{"a":1}\n');
  rmSync(join(stateDir, "lanes", "a.json"));
  expect(await unpushedWork(realDeps, { ...lane, cwd })).toEqual([]);
  writeFileSync(join(home, "config.json"), '{"b":1}\n');
  expect(await unpushedWork(realDeps, { ...lane, cwd })).toEqual([`unpushed work in ${cwd}`]);
  // the watcher's GIT_LITERAL_PATHSPECS would read the pathspecs as file names and hide that change
  process.env["GIT_LITERAL_PATHSPECS"] = "1";
  try {
    expect(await unpushedWork(realDeps, { ...lane, cwd })).toEqual([`unpushed work in ${cwd}`]);
  } finally {
    delete process.env["GIT_LITERAL_PATHSPECS"];
  }
  // a stateDir that is the checkout's top: all of it is dori's state
  expect(await unpushedWork({ ...realDeps, config: { ...realDeps.config, stateDir: home } }, { ...lane, cwd })).toEqual([]);
  await g("-C", home, "checkout", "-q", "--", "config.json");
  // a stateDir outside the checkout excludes nothing
  writeFileSync(join(cwd, "..", "state", "lanes", "b.json"), "{}\n");
  expect(await unpushedWork({ ...realDeps, config: { ...realDeps.config, stateDir: join(state.dir, "elsewhere") } }, { ...lane, cwd })).toEqual([`unpushed work in ${cwd}`]);
});

test("the stateDir pathspec uses git's / on Windows too, for a nested stateDir", () => {
  expect(statePathspec("C:\\Users\\a\\.soodori", "C:\\Users\\a\\.soodori\\runtime\\state", win32)).toEqual(["--", ":(top)", ":(top,literal,exclude)runtime/state"]);
  expect(statePathspec("C:\\Users\\a\\.soodori", "D:\\state", win32)).toEqual([]);
  expect(statePathspec("/home/a/.soodori", "/home/a/.soodori/runtime/state", posix)).toEqual(["--", ":(top)", ":(top,literal,exclude)runtime/state"]);
});

// git says "not a git repository" for a .git file pointing nowhere or a bad HEAD too: a .git entry makes it unreadable
test.each(["fatal: bad config line 1 in file .git/config", "fatal: not a git repository: /repo/.git/worktrees/gone"])("a cwd with a .git git cannot read holds the lane as unreadable git state (%s)", async (err) => {
  world.worktreeList = cwdOnly;
  world.revParseErr = err;
  await claimDone(at(T0), lane, "merged acme/app#1");
  await watchTick(at(T0 + 6 * MIN));
  expect((await at(T0).registry.read("demo-lane"))?.objection?.reasons).toEqual(["unpushed work in /repo (git state unreadable)"]);
  expect(closedVia()).toHaveLength(0);
});
