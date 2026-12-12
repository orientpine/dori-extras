import { afterEach, beforeEach } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readdirSync, renameSync, rmSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// shared by the dori-agy tests: the tool and its wrapper live in setups/agy (README.md there); the fake agy below stands in for the real one
export const TOOL = join(import.meta.dir, "../../../setups/agy/dori-agy");
// one fresh folder per test: the fake agy, its records (fake/), the tool's state (state/) and prompt files
export const t = { dir: "", state: "", fakeDir: "" };
// the account folder beside the login file: the lock, HALTED, QUOTA_STOP and agy's own home
export const acct = (...parts: string[]): string => join(t.dir, ".gemini/dori-agy", ...parts);
export const useAgyDirs = (): void => {
  beforeEach(() => {
    t.dir = mkdtempSync(join(tmpdir(), "dori-agy-test-"));
    t.state = join(t.dir, "state");
    t.fakeDir = join(t.dir, "fake");
    Bun.spawnSync(["mkdir", "-p", t.fakeDir]);
  });
  afterEach(() => rmSync(t.dir, { recursive: true, force: true }));
};

// The tool hands agy a fixed environment, so the fake's behaviour is written into the script itself.
// picture: the bytes generate_image saves, as agy does, into the artifact folder of the main conversation (c-1), of its
// image subagent (s-1), or into the work folder; response: agy's answer text (no quotes); gate: after "started", wait for
// a line on the FIFO "gate" (an outside command, after which bash reads on in its script), then touch "resumed"
export const fake = (opts: { sleep?: number; mode?: "ok" | "ban" | "error" | "empty" | "quota"; child?: boolean; geminiLeft?: string; geminiFiveLeft?: string; claudeLeft?: string; errorText?: string; usageFail?: boolean; rewriteToken?: string;
  picture?: Buffer; pictureName?: string; pictureIn?: "main" | "sub" | "work"; response?: string; gate?: boolean } = {}): string => {
  const path = join(t.dir, "agy");
  const answer = `printf '%s\\n' '{"event":"init","conversation_id":"c-1","init":{}}' '{"event":"result","result":{"conversation_id":"c-1","status":"SUCCESS","response":"${opts.response ?? "ANSWER-SECRET-42\\n"}","usage":{"total_tokens":42}}}'`;
  const brain = `"$HOME/.gemini/antigravity-cli/brain"`;
  const pictureDir = opts.pictureIn === "work" ? `"$PWD"` : opts.pictureIn === "sub" ? `${brain}/s-1` : `${brain}/c-1`;
  const save = opts.picture ? `${opts.pictureIn === "sub" ? `mkdir -p ${brain}/c-1/.system_generated/subagents && echo '{}' > ${brain}/c-1/.system_generated/subagents/s-1.json` : ":"}
mkdir -p ${pictureDir} && echo ${opts.picture.toString("base64")} | base64 -d > ${pictureDir}/${opts.pictureName ?? "pic_1.png"}` : "";
  const ban = `printf '%s\\n' '{"event":"result","result":{"conversation_id":"","status":"ERROR","error":"403 This service has been disabled in this account for violation of Terms of Service."}}'; exit 1`;
  const error = `printf '%s\\n' '{"event":"result","result":{"conversation_id":"","status":"ERROR","error":"${opts.errorText ?? "internal error"}"}}'; exit 1`;
  const quota = `printf '%s\\n' '{"event":"result","result":{"conversation_id":"","status":"ERROR","error":"429 RESOURCE_EXHAUSTED: You have exhausted your capacity on this model."}}'; exit 1`;
  const usage = `printf '%s\\n' '{"status":"SUCCESS","response":"Gemini Models\\tWeekly Limit Remaining\\t${opts.geminiLeft ?? "50%"}\\t2026-12-12T22:22:15Z\\nGemini Models\\tFive Hour Limit Remaining\\t${opts.geminiFiveLeft ?? "90%"}\\t2026-12-08T02:31:49Z\\nClaude and GPT models\\tWeekly Limit Remaining\\t${opts.claudeLeft ?? "100%"}\\t2026-12-13T01:00:00Z\\n"}'; touch "$D/usage.$$"; exit 0`;
  // 2026-11-26 82af13ee: the model asked for a tool, print mode soft-denied it and the turn ended with no text
  const empty = `printf '%s\\n' '{"event":"result","result":{"conversation_id":"c-2","status":"SUCCESS","response":"","usage":{"total_tokens":13761}}}'`;
  // bash reads its script as it runs it: a fake rewritten in place under one still running (a call that outlives its
  // supervisor) would carry that one on with the new lines, so write a new file and rename it over the old one
  const tmp = `${path}.${crypto.randomUUID()}`;
  writeFileSync(tmp, `#!/bin/bash
D=${t.fakeDir}
if [ "$1" = usage ]; then ${opts.usageFail ? `echo usage down >&2; touch "$D/usage.$$"; exit 1` : usage}; fi
printf '%s\\n' "$@" > "$D/argv.$$"
pwd > "$D/cwd.$$"
ls -A > "$D/ls.$$"
${save}
${opts.rewriteToken ? `printf %s ${opts.rewriteToken} > "$HOME/.gemini/antigravity-cli/token.tmp" && mv "$HOME/.gemini/antigravity-cli/token.tmp" "$HOME/.gemini/antigravity-cli/antigravity-oauth-token"` : ""}
env > "$D/env.$$"
cat > "$D/stdin.$$"
echo $$ > "$D/pid"
date +%s%N >> "$D/start"
touch "$D/started"
${opts.gate ? `cat "$D/gate" > /dev/null
touch "$D/resumed"` : ""}
${opts.child ? `sleep 300 & echo $! > "$D/childpid"` : ""}
${opts.sleep ? `sleep ${opts.sleep}` : ""}
date +%s%N >> "$D/end"
${opts.mode === "ban" ? ban : opts.mode === "error" ? error : opts.mode === "quota" ? quota : opts.mode === "empty" ? empty : answer}
`);
  chmodSync(tmp, 0o755);
  renameSync(tmp, path);
  return path;
};

export const promptFile = (text = "PROMPT-SECRET-7 please answer"): string => {
  const p = join(t.dir, `ask-${crypto.randomUUID()}.txt`);
  writeFileSync(p, text);
  return p;
};

export const ask = (file = promptFile(), data = "public"): string[] => ["-f", file, "--data", data];

export const run = (bin: string, args: string[], extra: Record<string, string> = {}) =>
  Bun.spawn([TOOL, ...args], { env: { ...process.env, DORI_AGY_BIN: bin, DORI_AGY_STATE: t.state, HOME: t.dir, ANTHROPIC_API_KEY: "LEAK-CANARY", ...extra }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });

export const finish = async (p: ReturnType<typeof run>) => ({ code: await p.exited, out: await new Response(p.stdout).text(), err: await new Response(p.stderr).text() });

export const calls = (): number => readdirSync(t.fakeDir).filter((f) => f.startsWith("argv.") && !existsSync(join(t.fakeDir, f.replace("argv.", "usage.")))).length;

export const waitFor = (file: string, ms = 10_000): Promise<void> => new Promise((resolve, reject) => {
  if (existsSync(file)) return resolve();
  const w = watch(t.fakeDir, () => { if (existsSync(file)) { w.close(); clearTimeout(timer); resolve(); } });
  const timer = setTimeout(() => { w.close(); reject(new Error(`${file} did not appear`)); }, ms);
});

export const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };

