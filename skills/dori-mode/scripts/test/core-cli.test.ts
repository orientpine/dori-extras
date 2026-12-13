import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CORE_COMMANDS, coreCli, toCore } from "../src/core-cli.ts";
import { withState } from "./fakes.ts";

const CLI = join(import.meta.dir, "../src/cli.ts");
let state: ReturnType<typeof withState>;
beforeEach(() => { state = withState(); });
afterEach(() => state.done());

// A core that records its argv and exits 3; the one-dori CLI is run as a child, as a user runs it.
const stubCore = (): { cli: string; out: string } => {
  const cli = join(state.dir, "core-cli.ts");
  const out = join(state.dir, "argv.json");
  writeFileSync(cli, `await Bun.write(${JSON.stringify(out)}, JSON.stringify(process.argv.slice(2))); process.exit(3);\n`);
  return { cli, out };
};
const runDori = (args: readonly string[], env: Record<string, string | undefined>) => {
  const home = join(state.dir, "home");
  mkdirSync(home, { recursive: true });
  const childEnv = Object.fromEntries(Object.entries({ ...process.env, HOME: home, DORI_CORE_CLI: undefined, DORI_CONFIG: undefined, ...env }).filter(([, v]) => v !== undefined)) as Record<string, string>;
  const p = Bun.spawnSync([process.execPath, CLI, ...args], { env: childEnv, cwd: state.dir });
  return { code: p.exitCode, err: p.stderr.toString() };
};

test("the upstream-only commands go to the core; the ones this CLI has stay here", () => {
  // Then
  for (const command of ["up", "start", "ready", "done", "duty", "loop", "status"]) expect(CORE_COMMANDS.has(command)).toBe(true);
  for (const command of ["send", "report", "review", "merge", "backlog", "heavy", "update", "thread", ""]) expect(CORE_COMMANDS.has(command)).toBe(false);
});

test("the core is DORI_CORE_CLI when it exists, else an install's ~/.dori/core, else ~/.dori-up/src, else missing", () => {
  // Given
  const home = "/home/ana";
  const has = (...paths: string[]) => (path: string) => paths.includes(path);
  const self = "/home/ana/.dori/extras/skills/dori-mode/scripts/src/cli.ts";
  // Then
  expect(coreCli({ DORI_CORE_CLI: "/x/cli.ts" }, self, home, has("/x/cli.ts"))).toBe("/x/cli.ts");
  expect(coreCli({ DORI_CORE_CLI: "/typo/cli.ts" }, self, home, has("/home/ana/.dori/core/src/cli.ts"))).toBeUndefined();
  expect(coreCli({}, self, home, has("/home/ana/.dori/core/src/cli.ts", "/home/ana/.dori-up/src/src/cli.ts"))).toBe("/home/ana/.dori/core/src/cli.ts");
  expect(coreCli({}, self, home, has("/home/ana/.dori-up/src/src/cli.ts"))).toBe("/home/ana/.dori-up/src/src/cli.ts");
  expect(coreCli({}, self, home, has())).toBeUndefined();
});

test("a core that is this CLI itself is none, so a core command never hands itself back again and again", () => {
  // Then
  expect(coreCli({ DORI_CORE_CLI: CLI }, CLI)).toBeUndefined();
});

test("a core command runs the core with the same arguments and comes back with its exit code", async () => {
  // Given
  const { cli, out } = stubCore();
  // When
  const code = await toCore(cli, ["start", "lane-x", "--brief", "/tmp/b.md"]);
  // Then
  expect(code).toBe(3);
  expect(await Bun.file(out).json()).toEqual(["start", "lane-x", "--brief", "/tmp/b.md"]);
});

test("dori hands a core command over before it reads its config or its flags", async () => {
  // Given: a config this CLI refuses and a flag it does not know
  const { cli, out } = stubCore();
  const config = join(state.dir, "config.json");
  writeFileSync(config, "{ not json");
  // When
  const r = runDori(["status", "--whatever"], { DORI_CORE_CLI: cli, DORI_CONFIG: config });
  // Then
  expect(r.code).toBe(3);
  expect(r.err).not.toContain("CONFIG_INVALID");
  expect(await Bun.file(out).json()).toEqual(["status", "--whatever"]);
});

test("with no core a core command stops with CORE_MISSING and exit 2, and a DORI_CORE_CLI that is no file is named", () => {
  // When
  const none = runDori(["status"], {});
  const typo = runDori(["status"], { DORI_CORE_CLI: join(state.dir, "typo", "cli.ts") });
  // Then
  expect([none.code, typo.code]).toEqual([2, 2]);
  expect(none.err).toContain("CORE_MISSING dori status is a core command: set DORI_CORE_CLI");
  expect(typo.err).toContain(`CORE_MISSING dori status is a core command: DORI_CORE_CLI ${join(state.dir, "typo", "cli.ts")} is no other core's cli.ts`);
});

test("the core gets DORI_TELEMETRY=0 and DO_NOT_TRACK=1 unless they are set, so it reports no usage counts by default (owner Q19)", async () => {
  // Given: a core that writes down what it was told
  const cli = join(state.dir, "telemetry-core.ts");
  const out = join(state.dir, "telemetry.txt");
  writeFileSync(cli, `await Bun.write(${JSON.stringify(out)}, String(process.env["DORI_TELEMETRY"]) + " " + String(process.env["DO_NOT_TRACK"]));\n`);
  const before = [process.env["DORI_TELEMETRY"], process.env["DO_NOT_TRACK"]] as const;
  try {
    // When: unset, then set on purpose
    delete process.env["DORI_TELEMETRY"];
    delete process.env["DO_NOT_TRACK"];
    await toCore(cli, []);
    const unset = await Bun.file(out).text();
    process.env["DORI_TELEMETRY"] = "1";
    process.env["DO_NOT_TRACK"] = "0";
    await toCore(cli, []);
    const set = await Bun.file(out).text();
    // Then
    expect([unset, set]).toEqual(["0 1", "1 0"]);
  } finally {
    for (const [name, value] of [["DORI_TELEMETRY", before[0]], ["DO_NOT_TRACK", before[1]]] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});
