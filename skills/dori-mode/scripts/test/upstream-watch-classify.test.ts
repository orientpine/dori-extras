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

// one call into the imported script, its argument and answer as JSON (python3 at the path upstream-watch.test.ts runs too)
const call = (expr: string, arg: unknown): unknown => {
  const code = `import importlib.util, json, sys\nspec = importlib.util.spec_from_file_location('w', sys.argv[1]); w = importlib.util.module_from_spec(spec); spec.loader.exec_module(w)\na = json.loads(sys.argv[2])\nprint(json.dumps(${expr}))`;
  const r = Bun.spawnSync(["/usr/bin/python3", "-I", "-c", code, SCRIPT, JSON.stringify(arg)], { env: { PATH: "/usr/bin:/bin", HOME: src, UPSTREAM_WATCH_SRC: src, UPSTREAM_WATCH_STATE_DIR: join(src, "state") } });
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  return JSON.parse(r.stdout.toString());
};
const classify = (title: string, patches: Record<string, string>) =>
  call("w.classify_change(a[0], list(a[1]), w.as_diff([{'filename': k, 'patch': v} for k, v in a[1].items()]))", [title, patches]) as [string, string];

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

test("a command renamed in the core's list is a new one and a lost one; a line that only uses COMMANDS names none", () => {
  const renamed = '@@ -21,3 +21,3 @@\n const COMMANDS = new Set([\n   "up",\n-  "role",\n+  "roles",';
  expect(classify("refactor: rename role", { "src/cli.ts": renamed })[1]).toBe("루트 하네스 1파일만 바뀜(core가 그대로 따라옴); 살필 것: 새 core 명령(roles), extras CORE_COMMANDS에 넣을지 봄; 살필 것: core 명령 빠짐(role), extras CORE_COMMANDS에서 뺄지 봄");
  expect(classify("fix: a clearer error", { "src/cli.ts": '@@ -60 +60 @@\n+  if (!COMMANDS.has(cmd)) die("unknown command, see \\"help\\"");' })).toEqual(["2", "core가 그대로 따라옴(루트 하네스 1파일)"]);
});

test("old telemetry records (class 2 not brought in, or a class 4 that left telemetry out) are classified once more, since the core runs that code", () => {
  const at = "2026-11-01T00:00:00.000Z";
  const records = [{ class: "2", why: "원격 측정은 안 들임(형 Q19)", at }, { class: "4", why: "루트 하네스 2파일만 바뀜(skills/ 없음); 살필 것: 원격 측정(src/telemetry.ts)도 바뀜, 그 부분은 안 들임(형 Q19)", at }, { class: "2", why: "원격 측정은 안 들임(형 Q19)", at, q19: true }, { class: "4", why: "skills/ 1파일 바뀜", at }];
  expect(call("[w.old_root(r) for r in a]", records)).toEqual([true, true, false, false]);
});

test("a telemetry guard taken out of root code is checked; a prompt that names telemetry is not; a quoted list other than COMMANDS names no command", () => {
  expect(classify("fix: simpler harness", { "src/harness.ts": '@@ -3,2 +3 @@\n-  if (env.DO_NOT_TRACK === "1") return;\n   send();' })[0]).toBe("4");
  expect(classify("docs: the lead prompt", { "prompts/lead.md": "@@ -1 +1,2 @@\n+Telemetry stays off here." })).toEqual(["2", "core가 그대로 따라옴(루트 하네스 1파일)"]);
  expect(classify("feat: a quiet flag", { "src/cli.ts": '@@ -80,3 +80,4 @@\n const FLAGS = [\n   "json",\n+  "quiet",\n ];' })).toEqual(["2", "core가 그대로 따라옴(루트 하네스 1파일)"]);
  // a hunk that starts inside COMMANDS (its opener above the hunk) is the list when its context names a known command
  expect(classify("feat: sweep", { "src/cli.ts": '@@ -25,2 +25,3 @@\n   "up",\n+  "sweep",\n   "role",' })[1]).toContain("새 core 명령(sweep)");
});
