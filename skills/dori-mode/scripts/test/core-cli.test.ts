import { afterEach, beforeEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { CORE_COMMANDS, coreCli, toCore } from "../src/core-cli.ts";
import { withState } from "./fakes.ts";

let state: ReturnType<typeof withState>;
beforeEach(() => { state = withState(); });
afterEach(() => state.done());

test("the upstream-only commands go to the core; the ones this CLI has stay here", () => {
  // Then
  for (const command of ["up", "start", "ready", "done", "duty", "loop", "status"]) expect(CORE_COMMANDS.has(command)).toBe(true);
  for (const command of ["send", "report", "review", "merge", "backlog", "heavy", "update", "thread", ""]) expect(CORE_COMMANDS.has(command)).toBe(false);
});

test("the core is DORI_CORE_CLI, else an install's ~/.dori/core, else ~/.dori-up/src, else missing", () => {
  // Given
  const home = "/home/ana";
  const has = (...paths: string[]) => (path: string) => paths.includes(path);
  // Then
  expect(coreCli({ DORI_CORE_CLI: "/x/cli.ts" }, home, has())).toBe("/x/cli.ts");
  expect(coreCli({}, home, has("/home/ana/.dori/core/src/cli.ts", "/home/ana/.dori-up/src/src/cli.ts"))).toBe("/home/ana/.dori/core/src/cli.ts");
  expect(coreCli({}, home, has("/home/ana/.dori-up/src/src/cli.ts"))).toBe("/home/ana/.dori-up/src/src/cli.ts");
  expect(coreCli({}, home, has())).toBeUndefined();
});

test("a core command runs the core with the same arguments and comes back with its exit code", async () => {
  // Given
  const core = join(state.dir, "core-cli.ts");
  const out = join(state.dir, "argv.json");
  writeFileSync(core, `await Bun.write(${JSON.stringify(out)}, JSON.stringify(process.argv.slice(2))); process.exit(3);\n`);
  // When
  const code = await toCore(core, ["start", "lane-x", "--brief", "/tmp/b.md"]);
  // Then
  expect(code).toBe(3);
  expect(await Bun.file(out).json()).toEqual(["start", "lane-x", "--brief", "/tmp/b.md"]);
});
