import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { BACKUP_DEFAULTS } from "../src/state-backup.ts";
import { commitDir, EXCLUDES, SECRET_NAME, type StateGitDeps } from "../src/state-git.ts";

// A Dori directory with a clone inside it (~/.dori/extras on 2026-12-12).
// as in state-git.test.ts: git in a real repository many times, which a loaded host slows several times over
setDefaultTimeout(30_000);
let dir: string;
const deps = (): StateGitDeps => ({ settings: { dirs: [], everyMin: 10, maxFileKb: 512, timeoutSec: 30, timeZone: "", backup: BACKUP_DEFAULTS }, timeZone: "Asia/Seoul", now: () => Date.now(), print: () => {} });
const put = (rel: string, text: string): void => {
  mkdirSync(dirname(join(dir, rel)), { recursive: true });
  writeFileSync(join(dir, rel), text);
};
const tracked = (): string[] => Bun.spawnSync(["git", "-C", dir, "ls-files"]).stdout.toString().trim().split("\n").filter(Boolean).sort();

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "state-git-nested-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("a nested checkout with its own commit and changes is left out and excluded, and the rest still commits", async () => {
  // Given: ~/.dori/extras on 2026-12-12, a clone with a commit and an untracked file under a path no default covers
  put("config.json", "{}\n");
  await commitDir(deps(), dir);
  const nested = join(dir, "addon");
  mkdirSync(nested);
  const git = (...args: string[]) => Bun.spawnSync(["git", "-C", nested, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args]);
  git("init", "-q");
  writeFileSync(join(nested, "README.md"), "addon\n");
  git("add", "README.md");
  git("commit", "-qm", "one");
  writeFileSync(join(nested, "scratch.txt"), "local\n");
  put("config.json", '{"v":2}\n');
  // When
  const first = await commitDir(deps(), dir);
  const second = await commitDir(deps(), dir);
  // Then
  expect(first.lines.some((l) => l.startsWith(`STATE_GIT_COMMIT ${dir}`))).toBe(true);
  expect(first.lines.some((l) => l.includes("left out nested repo(s): addon"))).toBe(true);
  expect(tracked()).toEqual([".gitignore", "config.json"]);
  expect(second.lines).toContain(`STATE_GIT_NOCHANGE ${dir}`);
});

test("dori memory's notes under the state directory stay out of git; the memory's reference files still go in", async () => {
  // Given: ~/.dori with stateDir state/, as on the host, holding the notes store and the owner-directives reference
  put("config.json", "{}\n");
  put("state/memory/notes.sqlite", "SQLite format 3\0private note");
  put("state/memory/notes.sqlite-wal", "private note");
  put("state/memory/reference/owner-directives.md", "rule\n");
  // When
  await commitDir(deps(), dir);
  // Then: excluded at any depth, and refused by name if forced in
  expect(tracked()).toEqual([".gitignore", "config.json", "state/memory/reference/owner-directives.md"]);
  expect(["notes.sqlite", "notes.sqlite-shm"].every((n) => SECRET_NAME.test(n))).toBe(true);
});

test("the core and extras checkouts an install puts in ~/.dori are excluded by default", () => {
  // Then
  expect(EXCLUDES).toContain("core/");
  expect(EXCLUDES).toContain("extras/");
});
