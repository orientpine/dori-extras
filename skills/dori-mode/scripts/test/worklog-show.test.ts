import { expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { run } from "../src/run.ts";
import { Worklog } from "../src/worklog.ts";
import { withState } from "./fakes.ts";

setDefaultTimeout(30_000); // the CLI runs as child processes, as in worklog.test.ts

const cli = join(import.meta.dir, "../src/cli.ts");
const T0 = Date.parse("2026-11-04T00:00:00Z");
const cliIn = (dir: string) => {
  const config = join(dir, "config.json");
  writeFileSync(config, JSON.stringify({ stateDir: dir, defaultCwd: dir, hooks: {} }));
  return (...args: string[]) => run(["env", `DORI_CONFIG=${config}`, `DORI_STATE_DIR=${dir}`, `DORI_ENV_FILE=${join(dir, "none.env")}`, process.execPath, cli, ...args]);
};

// Upstream tests from https://github.com/sisyphuslabs/dori-superagent/pull/353 (commit ef233c8).
test("worklog show rechecks one item across restarts without replaying unrelated requests", async () => {
  const state = withState();
  try {
    const log = new Worklog(state.dir);
    const target = log.add("Fix uploads", "slack:D1/100.1", T0);
    const invoke = cliIn(state.dir);
    const show = (...args: string[]) => invoke("worklog", "show", target.id, ...args);
    const first = await show();
    expect(first.code).toBe(0);
    const { revision } = JSON.parse(first.out) as { revision: string };
    expect(revision).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.parse(first.out)).toEqual({ item: target, revision });

    const other = log.add("Unrelated request", "discord:other", T0);
    log.note(other.id, "unrelated decision", T0);
    const verify = () => show("--if-changed", revision);
    expect(JSON.parse((await verify()).out)).toEqual({ id: target.id, revision, unchanged: true });

    const updated = log.note(target.id, "Use the smaller file", T0);
    const changed = JSON.parse((await verify()).out) as { item: unknown; revision: string };
    expect(changed.item).toEqual(updated);
    expect(changed.revision).not.toBe(revision);
    const closed = log.close(target.id, "Uploaded", T0);
    const before = readFileSync(log.path, "utf8");
    const result = await show("--if-changed", changed.revision);
    expect(JSON.parse(result.out)).toEqual({ item: closed, revision: expect.any(String) });
    expect(result.out).not.toContain("unrelated decision");
    expect(readFileSync(log.path, "utf8")).toBe(before);
  } finally {
    state.done();
  }
});

test("worklog show never reports an unknown or damaged record as unchanged", async () => {
  const state = withState();
  try {
    const log = new Worklog(state.dir);
    const invoke = cliIn(state.dir);
    expect((await invoke("worklog", "show", "abcdef12")).code).not.toBe(0);
    const { id } = log.add("Review", "slack:D1/100.1", T0);
    const show = (...args: string[]) => invoke("worklog", "show", id, ...args);
    const { revision } = JSON.parse((await show()).out) as { revision: string };
    expect((await show("--if-changed", "invalid")).code).not.toBe(0);
    expect((await show("--if-changed")).code).not.toBe(0);
    expect((await show("--open")).code).not.toBe(0);
    expect((await show("extra")).code).not.toBe(0);
    writeFileSync(log.path, '["damaged"]\n', { flag: "a" });
    const damaged = await show("--if-changed", revision);
    expect(damaged.code).not.toBe(0);
    expect(damaged.out).toBe("");
    expect(damaged.err).toContain("worklog list");
  } finally {
    state.done();
  }
});

test("worklog find returns the matching titles, any case and any field, and one revision that moves with the matching set", async () => {
  const state = withState();
  try {
    const log = new Worklog(state.dir);
    const quote = log.add("Send the Quote", "discord:1", T0);
    const other = log.add("Rotate the token", "discord:1", T0);
    log.note(other.id, "owner sent a quote too", T0);
    const invoke = cliIn(state.dir);
    const find = async (...words: string[]) => JSON.parse((await invoke("worklog", "find", ...words)).out) as { evidence: { revision: string }; count: number; matches: { id: string; title: string }[] };
    const first = await find("QUOTE");
    expect(first.count).toBe(2);
    expect(first.matches.map((m) => m.title).sort()).toEqual(["Rotate the token", "Send the Quote"]);
    expect((await find("the", "quote")).matches).toEqual([{ id: quote.id, title: "Send the Quote" }]);
    log.add("Quote B", "discord:1", T0);
    expect((await find("quote")).evidence.revision).not.toBe(first.evidence.revision);
    writeFileSync(log.path, '["damaged"]\n', { flag: "a" });
    const damaged = await invoke("worklog", "find", "quote");
    expect(damaged.code).not.toBe(0);
    expect(damaged.err).toContain("worklog list");
  } finally {
    state.done();
  }
});
