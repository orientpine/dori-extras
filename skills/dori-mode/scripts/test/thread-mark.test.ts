import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { mapThread, markThread, standThread, threads } from "../src/messenger/thread-map.ts";
import { recordedThreadName } from "../src/messenger/thread-status-queue.ts";
import { run } from "../src/run.ts";
import { viaEnvFile, withState } from "./fakes.ts";

const id = "300000000000000003";
const ref = `discord:${id}`;
let state: ReturnType<typeof withState>;
beforeEach(() => { state = withState(); });
afterEach(() => state.done());

const fixture = (statusStyle: "words" | "emoji", name: string) => {
  const dir = join(state.dir, "discord");
  const file = join(state.dir, "http.json");
  const config = join(state.dir, "config.json");
  writeFileSync(config, JSON.stringify({ stateDir: state.dir, defaultCwd: state.dir, discord: { statusStyle } }));
  writeFileSync(file, JSON.stringify({ name, archived: false, calls: [] }));
  const env = viaEnvFile({ DORI_CONFIG: config, DORI_ENV_FILE: join(state.dir, "test.env"), DORI_STATE_DIR: state.dir, DORI_DISCORD_TOKEN: "fake", DORI_TEST_HTTP: file });
  const cli = (...args: string[]) => run([process.execPath, "--preload", join(import.meta.dir, "discord-cli-fake.ts"), join(import.meta.dir, "../src/cli.ts"), "thread", ...args], { env });
  const http = (): { name: string; calls: { method: string; body: { name?: string } }[] } => JSON.parse(readFileSync(file, "utf8"));
  const renames = () => http().calls.filter((c) => c.method === "PATCH").map((c) => c.body.name);
  return { dir, cli, http, renames };
};

for (const [style, prefix] of [["words", "[standing]"], ["emoji", "📌"]] as const) {
  test(`a standing mark replaces ${prefix} once and survives status events`, async () => {
    const { dir, cli, renames } = fixture(style, `${prefix} BOCA`);
    mapThread(dir, id, "session", "BOCA");
    standThread(dir, id);
    expect((await cli("mark", ref, "A01")).out).toBe(`THREAD_MARKED ${ref} A01`);
    expect(renames()).toEqual(["[A01] BOCA"]);
    expect(recordedThreadName(dir, id)).toBe("[A01] BOCA");
    expect((await cli("list")).out).toBe(`${id} session BOCA [standing A01]`);
    expect((await cli("set", ref, "working")).code).toBe(0);
    expect((await cli("mark", ref, "A01")).code).toBe(0);
    expect(renames()).toEqual(["[A01] BOCA"]);
  });

  test(`changing a mark replaces the old code and none restores the ${style} default`, async () => {
    const { dir, cli, renames } = fixture(style, "[A01] BOCA");
    mapThread(dir, id, "session", "BOCA");
    standThread(dir, id);
    markThread(dir, id, "A01");
    expect((await cli("mark", ref, "7")).code).toBe(0);
    expect((await cli("mark", ref, "none")).out).toBe(`THREAD_MARKED ${ref} none`);
    expect(renames()).toEqual(["[7] BOCA", `${prefix} BOCA`]);
    expect(threads(dir)[id]).toEqual({ session: "session", title: "BOCA", standing: true });
  });
}

test("a saved mark neither contacts Discord nor replaces lane status until standing", async () => {
  const { dir, cli, http, renames } = fixture("words", "[waiting] fix login");
  mapThread(dir, id, null, "fix login");
  expect((await cli("mark", ref, "b123")).code).toBe(0);
  expect(http().calls).toEqual([]);
  expect((await cli("list")).out).toBe(`${id} none fix login [mark b123]`);
  await cli("set", ref, "standing");
  expect(renames()).toEqual(["[b123] fix login"]);
});

test("releasing a thread restores lane status even with a saved mark", async () => {
  const { dir, cli, renames } = fixture("words", "[b123] fix login");
  markThread(dir, id, "b123");
  standThread(dir, id);
  await cli("set", ref, "unstanding");
  await cli("set", ref, "working");
  expect(renames()).toEqual(["[waiting] fix login", "[working] fix login"]);
});

test.each(["", "ABCDE", "A-1", "[B02]", "가", "B 2"])("invalid mark %j cannot replace a saved mark or send a rename", async (mark) => {
  const { dir, cli, http } = fixture("words", "[A01] BOCA");
  standThread(dir, id);
  markThread(dir, id, "A01");
  const result = await cli("mark", ref, mark);
  expect(result.code).toBe(2);
  expect(result.err).toContain("thread mark");
  expect(threads(dir)[id]?.mark).toBe("A01");
  expect(http().calls).toEqual([]);
});
