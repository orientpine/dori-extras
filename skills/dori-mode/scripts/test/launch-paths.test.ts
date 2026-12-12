import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { run } from "../src/run.ts";
import { viaEnvFile, withState } from "./fakes.ts";

// upstream sisyphuslabs/dori-superagent#243 (https://github.com/sisyphuslabs/dori-superagent/pull/243): a launch whose
// brief file or --cwd directory is not there is refused before it writes, asks a model or opens anything. PATH holds no
// program at all, so a launch that went on could not open a session either.
const cli = join(import.meta.dir, "../src/cli.ts");

const launch = async (dir: string, brief: string, cwd: string | undefined) => {
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  const state = join(dir, "state");
  const r = await run(viaEnvFile([
    "env", "-u", "HERDR_PANE_ID", "-u", "HERDR_SOCKET_PATH", "-u", "HC_TERMINAL_ID", "-u", "DORI_RUNTIME",
    `PATH=${bin}`, `DORI_CONFIG=${join(dir, "missing.json")}`, `DORI_STATE_DIR=${state}`, `DORI_ENV_FILE=${join(dir, "missing.env")}`,
    process.execPath, cli, "launch", "qa-paths", "--title", "t", "--brief", brief, "--done", "file /x", "--no-thread", "QA", "--model", "m", ...(cwd === undefined ? [] : ["--cwd", cwd]),
  ]), { timeoutMs: 20_000 });
  return { code: r.code, err: r.err.trim(), out: r.out, logged: existsSync(join(state, "lanes.log")), stateMade: existsSync(state) };
};

test("a --cwd that is not a directory is refused before anything is written or asked", async () => {
  const state = withState();
  try {
    const brief = join(state.dir, "brief.md");
    writeFileSync(brief, "# brief\n");
    // w/link/../x goes through the link to real/x, a file, though w/x is a folder: the path is checked as the filesystem reads it
    mkdirSync(join(state.dir, "real", "sub"), { recursive: true });
    mkdirSync(join(state.dir, "w", "x"), { recursive: true });
    writeFileSync(join(state.dir, "real", "x"), "");
    symlinkSync(join(state.dir, "real", "sub"), join(state.dir, "w", "link"));
    for (const cwd of [join(state.dir, "gone"), brief, `${state.dir}/w/link/../x`]) {
      const r = await launch(state.dir, brief, cwd);
      expect(r).toEqual({ code: 1, err: `LAUNCH_NO_CWD qa-paths: no directory ${cwd}; nothing was written or opened`, out: "", logged: false, stateMade: false });
      expect(readFileSync(brief, "utf8")).toBe("# brief\n");
    }
    // a --cwd is kept as given, as before this port: no rewrite can change what the filesystem or the platform reads
    // (a drive-relative C:repo on Windows); the refusal's suggestions skip relative records instead
    const r = await launch(state.dir, brief, "gone-rel");
    expect(r.err).toBe("LAUNCH_NO_CWD qa-paths: no directory gone-rel; nothing was written or opened");
  } finally {
    state.done();
  }
});

// upstream sisyphuslabs/dori-superagent#303 (https://github.com/sisyphuslabs/dori-superagent/pull/303, issue #302): a
// brief that does not say where the change lives no longer starts a lane. Our launch names the place with --cwd, so a
// launch without one is refused instead of opening silently in defaultCwd.
test("a launch without --cwd is refused before anything is written or asked", async () => {
  const state = withState();
  try {
    const brief = join(state.dir, "brief.md");
    writeFileSync(brief, "Fix the login.\n");
    // an empty or blank --cwd says no more than a missing one; the refusal reads the lanes without making their folder
    for (const cwd of [undefined, "", "  "]) {
      const r = await launch(state.dir, brief, cwd);
      expect({ code: r.code, out: r.out, logged: r.logged, stateMade: r.stateMade }).toEqual({ code: 1, out: "", logged: false, stateMade: false });
      expect(r.err).toStartWith("LAUNCH_NO_CWD qa-paths: no --cwd; ");
      expect(r.err).toEndWith("; nothing was written or opened");
    }
    expect(readFileSync(brief, "utf8")).toBe("Fix the login.\n");
    // lane records that cannot be read, or that hold a relative place, a timestamp that is no string or a folder stat
    // cannot read, leave the refusal as it is and suggest none of those places
    const lanes = join(state.dir, "state", "lanes");
    mkdirSync(join(state.dir, "locked", "inner"), { recursive: true });
    mkdirSync(lanes, { recursive: true });
    writeFileSync(join(lanes, "bad.json"), "{");
    for (const [key, cwd, openedAt] of [["l-rel", ".", "2026-11-17T05:00:00Z"], ["l-time", state.dir, 5], ["l-locked", join(state.dir, "locked", "inner"), "2026-11-17T04:00:00Z"]] as const)
      writeFileSync(join(lanes, `${key}.json`), JSON.stringify({ key, title: key, thread: "none", brief, done: "file /x", cwd, openedAt }));
    chmodSync(join(state.dir, "locked"), 0o000);
    const r = await launch(state.dir, brief, undefined).finally(() => chmodSync(join(state.dir, "locked"), 0o700));
    expect({ code: r.code, logged: r.logged }).toEqual({ code: 1, logged: false });
    expect(r.err).toStartWith("LAUNCH_NO_CWD qa-paths: no --cwd; say where the change lives and run it again with --cwd ");
    expect(r.err).not.toContain("a recent lane's place");
  } finally {
    state.done();
  }
});

test("a brief file that is not there is refused first, before any warning or write", async () => {
  const state = withState();
  try {
    const brief = join(state.dir, "missing.md");
    const r = await launch(state.dir, brief, state.dir);
    expect(r).toEqual({ code: 1, err: `brief not found: ${brief}`, out: "", logged: false, stateMade: false });
  } finally {
    state.done();
  }
});
