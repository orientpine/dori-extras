// dori backlog add --cwd: a directory that is not there is refused at add, not hours later when a pass starts the lane in it
// (upstream #245, https://github.com/sisyphuslabs/dori-superagent/pull/245).
import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { addItem, BacklogError, backlogTick, readItem } from "../src/backlog.ts";
import { pasteQuote } from "../src/powershell.ts";
import { qualifiedPlace } from "../src/cli-context.ts";
import { run } from "../src/run.ts";
import { viaEnvFile } from "./fakes.ts";

let root: string;
let state: string;
let brief: string;

const add = (id: string, cwd?: string) => addItem(state, { id, title: id, brief, done: "file /tmp/x", ...(cwd === undefined ? {} : { cwd }) }, { registered: false, at: "2026-11-17T00:00:00Z" }).item;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "backlog-cwd-"));
  state = join(root, "state");
  brief = join(root, "brief.md");
  writeFileSync(brief, "ulw\n\n[목표] read a file\n");
});
afterEach(() => {
  if (existsSync(join(root, "locked"))) chmodSync(join(root, "locked"), 0o700);
  rmSync(root, { recursive: true, force: true });
});

test("add refuses a --cwd that is missing or a file and stores nothing; a real directory is kept; no --cwd stays without one", () => {
  // Given / When / Then
  expect(() => add("c1", join(root, "gone"))).toThrow(BacklogError);
  expect(() => add("c1", join(root, "gone"))).toThrow(`--cwd ${join(root, "gone")} is not a directory`);
  expect(() => add("c1", brief)).toThrow(`--cwd ${brief} is not a directory`);
  expect(() => add("c1", join(brief, "child"))).toThrow(`--cwd ${join(brief, "child")} is not a directory`);
  expect(readItem(state, "c1")).toBeUndefined();
  mkdirSync(join(root, "repo"));
  expect(add("c2", join(root, "repo", "..", "repo")).cwd).toBe(join(root, "repo"));
  expect(add("c3").cwd).toBeUndefined();
});

// upstream sisyphuslabs/dori-superagent#243 (https://github.com/sisyphuslabs/dori-superagent/pull/243): a start refuses a
// --cwd that is not there before it opens anything; add checked it, but the folder can go before a pass starts the item
test("a pass holds an item whose --cwd went after add, before its launch opens a thread, a pane or a record", async () => {
  // Given: an item added with a real folder, which is removed before the pass
  mkdirSync(join(root, "repo"));
  add("moved", join(root, "repo"));
  rmSync(join(root, "repo"), { recursive: true });
  const launched: string[] = [];
  const host = join(root, "host");
  // When
  const lines = await backlogTick({
    stateDir: state, now: () => Date.parse("2026-11-17T01:00:00Z"), lanes: async () => [], busy: async () => [], limited: async () => undefined, inbox: () => {},
    settings: { enabled: true, everyMin: 60, maxLanes: 3, maxStarts: 1, hostMaxLanes: 2, hostDir: host, pairRepairPattern: "", intakeDone: "file {stateDir}/r/{id}.md", writeNeedsOwnerLink: false, feedCommand: [], orderKinds: [], dayReportAt: "", timeZone: "UTC" },
    host: { dir: host, user: "me", instance: "i1", max: 2 },
    launch: async (item) => {
      launched.push(item.id);
      return { pane: "p", startup: "STARTUP_OK" };
    },
  });
  // Then: no launch was called; the item is held with the reason, and the host slot is free again
  const why = `dori launch refused it: --cwd ${join(root, "repo")} is not a directory`;
  expect({ launched, lines, held: readItem(state, "moved")?.held, slots: readdirSync(host) }).toEqual({ launched: [], lines: [`BACKLOG_HELD moved: ${why}`], held: why, slots: [] });
});

// upstream sisyphuslabs/dori-superagent#303 (https://github.com/sisyphuslabs/dori-superagent/pull/303, issue #302): the
// lead's backlog add must say where the change lives, as dori launch does; our place is --cwd. Items the intake makes
// from #dori-pair, the board or the owner's orders go through addItem and keep defaultCwd.
test("CLI backlog add without --cwd is refused with places to run it again with and stores nothing; with --cwd it is added", async () => {
  // Given: a config whose defaultCwd is "it's home", and lanes whose places are "my repo" (newest), a removed folder and
  // home, beside a lane record that cannot be read
  const cli = join(import.meta.dir, "../src/cli.ts");
  const config = join(root, "config.json");
  const home = join(root, "it's home");
  const repo = join(root, "my repo");
  writeFileSync(config, JSON.stringify({ stateDir: state, defaultCwd: home }));
  mkdirSync(join(state, "lanes"), { recursive: true });
  mkdirSync(repo);
  for (const [key, cwd, openedAt] of [["l-repo", repo, "2026-11-17T03:00:00Z"], ["l-gone", join(root, "gone"), "2026-11-17T02:00:00Z"], ["l-home", home, "2026-11-17T01:00:00Z"]] as const)
    writeFileSync(join(state, "lanes", `${key}.json`), JSON.stringify({ key, title: key, thread: "none", brief: brief, done: "file /x", cwd, openedAt }));
  writeFileSync(join(state, "lanes", "bad.json"), "{");
  // and newer records no suggestion may come from: a relative place (its base is unknown), a timestamp that is no string,
  // and a place whose folder cannot be read (stat fails with EACCES, not ENOENT)
  mkdirSync(join(root, "other"));
  mkdirSync(join(root, "locked", "inner"), { recursive: true });
  for (const [key, cwd, openedAt] of [["l-rel", ".", "2026-11-17T05:00:00Z"], ["l-time", join(root, "other"), 5], ["l-locked", join(root, "locked", "inner"), "2026-11-17T04:00:00Z"]] as const)
    writeFileSync(join(state, "lanes", `${key}.json`), JSON.stringify({ key, title: key, thread: "none", brief: brief, done: "file /x", cwd, openedAt }));
  chmodSync(join(root, "locked"), 0o000);
  const backlogAdd = (...extra: string[]) => run(viaEnvFile(["env", `DORI_CONFIG=${config}`, `DORI_STATE_DIR=${state}`, `DORI_ENV_FILE=${join(root, "missing.env")}`,
    process.execPath, cli, "backlog", "add", "q1", "--title", "t", "--brief", brief, "--done", "file /tmp/x", "--no-thread", "qa", ...extra]), { timeoutMs: 20_000 });
  // When / Then: no --cwd, an empty and a blank one are refused alike, with the places quoted for a shell
  for (const extra of [[], ["--cwd", ""], ["--cwd", "  "]]) {
    const refused = await backlogAdd(...extra);
    expect({ code: refused.code, out: refused.out, written: existsSync(join(state, "backlog", "items", "q1.json")) }).toEqual({ code: 2, out: "", written: false });
    expect(refused.err.trim()).toBe(`BACKLOG_REFUSED no --cwd; say where the change lives and run it again with --cwd '${repo}' (a recent lane's place), or --cwd '${root}/it'\\''s home' (defaultCwd: work outside any repo, e.g. QA, research, operations); nothing was added`);
  }
  const added = await backlogAdd("--cwd", repo);
  expect({ code: added.code, cwd: readItem(state, "q1")?.cwd }).toEqual({ code: 0, cwd: repo });
});

// The refusal's --cwd choices and the BACKLOG_HELD hint are pasted into the lead's shell: POSIX quoting there, and on
// Windows, where the launcher runs PowerShell, a PowerShell literal whose straight and curly quotes are doubled
test("a place to paste is quoted for the shell of its platform", () => {
  const odd = "C:\\work\\it's \u2019 ; Write-Output injected; #";
  expect(pasteQuote(odd, "win32")).toBe("'C:\\work\\it''s \u2019\u2019 ; Write-Output injected; #'");
  expect(pasteQuote("/w/it's", "linux")).toBe("'/w/it'\\''s'");
  expect(pasteQuote("/w/repo", "linux")).toBe("/w/repo");
});

// A recent lane's place is suggested only when it names one folder wherever dori runs: on Windows a drive-rooted \\repo
// or a drive-relative C:repo depends on the current drive or folder, so only C:\\repo and UNC \\\\host\\share count
test("only a fully qualified place is a suggestion", () => {
  expect(["C:\\repo", "c:/repo", "\\\\host\\share\\repo", "\\repo", "/repo", "C:repo", "repo"].map((c) => qualifiedPlace(c, "win32"))).toEqual([true, true, true, false, false, false, false]);
  expect(["/repo", "repo", "./repo"].map((c) => qualifiedPlace(c, "linux"))).toEqual([true, false, false]);
});
