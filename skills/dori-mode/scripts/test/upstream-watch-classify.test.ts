import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The watch's classify_change called on its own (python3, the script imported, no gh and no git): what one upstream main
// change is now that the core follows upstream's root harness. upstream-watch.test.ts drives whole runs.
setDefaultTimeout(30_000);
const SCRIPT = join(import.meta.dir, "../../setups/discord-aoe/upstream-watch.py");
let src = "";
beforeEach(() => {
  src = mkdtempSync(join(tmpdir(), "dori-upstream-classify-"));
  mkdirSync(join(src, "skills/dori-mode/scripts/src"), { recursive: true });
  // the extras' own list, beside other quoted words in the same file that are no command
  writeFileSync(join(src, "skills/dori-mode/scripts/src/core-cli.ts"), 'export const CORE_COMMANDS: ReadonlySet<string> = new Set(["up", "role", "relay"]);\nconst paths = [".dori", "core"];\nBun.spawn([], { stdin: "inherit" });\n');
});
afterEach(() => rmSync(src, { recursive: true, force: true }));

const classify = (title: string, patches: Record<string, string>): [string, string] => {
  const code = "import importlib.util, json, sys\nspec = importlib.util.spec_from_file_location('w', sys.argv[1]); w = importlib.util.module_from_spec(spec); spec.loader.exec_module(w)\nt, p = json.loads(sys.argv[2]), json.loads(sys.argv[3])\nprint(json.dumps(w.classify_change(t, list(p), w.as_diff([{'filename': k, 'patch': v} for k, v in p.items()]))))";
  const r = Bun.spawnSync(["/usr/bin/python3", "-I", "-c", code, SCRIPT, JSON.stringify(title), JSON.stringify(patches)], { env: { PATH: "/usr/bin:/bin", HOME: src, UPSTREAM_WATCH_SRC: src, UPSTREAM_WATCH_STATE_DIR: join(src, "state") } });
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  return JSON.parse(r.stdout.toString());
};

test("a dependency added to the root package.json, which the core installs and runs, is a class-4 note", () => {
  const [cls, why] = classify("chore: add a helper", { "package.json": '@@ -10,3 +10,4 @@\n   "dependencies": {\n+    "left-pad": "^1.3.0",\n     "zod": "^3.0.0"' });
  expect([cls, why]).toEqual(["4", "루트 하네스 1파일만 바뀜(core가 그대로 따라옴); 살필 것: 새 의존성(package.json에 left-pad)"]);
});

test("commands added to the core CLI's list in its real layout are named, one or several on a line, unless CORE_COMMANDS has them", () => {
  // upstream src/cli.ts keeps one quoted name per line inside COMMANDS; a word elsewhere in core-cli.ts is no known command
  const patch = '@@ -21,4 +21,7 @@\n \n const COMMANDS = new Set([\n   "up",\n+  "sweep",\n+  "relay", "watch",\n+  "inherit",\n   "role",';
  const [cls, why] = classify("feat: more commands", { "src/cli.ts": patch });
  expect([cls, why]).toEqual(["4", "루트 하네스 1파일만 바뀜(core가 그대로 따라옴); 살필 것: 새 core 명령(inherit, sweep, watch), extras CORE_COMMANDS에 넣을지 봄"]);
});

test("a root line that names the telemetry or its off switches is checked like a telemetry file; a plain root change is followed", () => {
  const [cls, why] = classify("fix: tidy the harness", { "src/harness.ts": "@@ -1 +1,2 @@\n+  if (env.DO_NOT_TRACK === \"1\") return;" });
  expect(cls).toBe("4");
  expect(why).toContain("원격 측정(src/telemetry.ts)이 바뀜, DORI_TELEMETRY=0·DO_NOT_TRACK=1로 여전히 꺼지는지 봄(형 Q19)");
  expect(classify("fix: tidy the harness", { "src/harness.ts": "@@ -1 +1,2 @@\n+  return lanes.length;" })).toEqual(["2", "core가 그대로 따라옴(루트 하네스 1파일)"]);
});
