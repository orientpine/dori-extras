import { expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../src/config.ts";
import { releaseAskProblem } from "../src/release-ask.ts";
import { run } from "../src/run.ts";
import { viaEnvFile, withState } from "./fakes.ts";

const WHERE = "gate card, POST /_gate/ask with meanings";

for (const [question, options] of [
  ["PR #360 릴리스할까?", ["응", "나중에"]],
  ["PR #360 준비됐어. 어떻게 할까?", ["응, 릴리스해 (추천)", "나중에"]],
  ["고쳤어. 다음은?", ["응, 지금 릴리스", "안 함"]],
  ["시험 통과했어.", ["머지·릴리스 (추천)", "아직 보류"]],
  ["Release v2 now?", ["Yes", "No"]],
  ["Release v2.1.0 now?", ["Yes", "No"]],
  ["PR #360 릴리스해도 될까?", ["응", "나중에"]],
  ["PR #360 릴리스 진행할까?", ["응", "나중에"]],
  ["이번 판 릴리스를 할까?", ["응", "나중에"]],
  ["The build passed. Next?", ["Yes, release", "Wait"]],
  ["시험 통과했어. 다음은?", ["머지하고 릴리스해", "아직 보류"]],
] as const) {
  test(`a card that asks for a release is refused where another way is set: ${question} ${options[0]}`, () => {
    expect(releaseAskProblem(question, options, false, WHERE)).toContain(WHERE);
    expect(releaseAskProblem(question, options, false, "")).toBeUndefined();
  });
}
for (const [question, options] of [
  ["PR #347 머지할까?", ["응, 머지해", "보류"]],
  ["서명 앞 빈칸을 줄일까?", ["줄이기 (추천, 릴리스 필요)", "그대로 두기"]],
  ["릴리스 승인 카드를 어디에 둘까?", ["여기 그대로", "따로"]],
  ["PR을 받을까?", ["받기 — 다음 릴리스에서", "나중에"]],
  ["PR #347 머지할까?", ["응, 머지해", "릴리스만 보류"]],
  ["PR #347 어떻게 할까?", ["머지해", "릴리스 (나중에)"]],
  ["Which log should I read?", ["Release notes", "Build log"]],
] as const) {
  test(`a card that only mentions a release is not: ${question}`, () => expect(releaseAskProblem(question, options, false, WHERE)).toBeUndefined());
}

const ask = async (releaseAsk: string, ...args: string[]) => {
  const state = withState();
  try {
    const config = join(state.dir, "config.json");
    const http = join(state.dir, "http.json");
    writeFileSync(config, JSON.stringify({ discord: { locale: "ko-KR", releaseAsk } }));
    const r = await run(viaEnvFile(["env", `DORI_CONFIG=${config}`, `DORI_STATE_DIR=${state.dir}`, `DORI_ENV_FILE=${join(state.dir, "missing.env")}`, "DORI_DISCORD_TOKEN=fake", `DORI_TEST_HTTP=${http}`,
      "DORI_DISCORD_CHANNEL=500", "DORI_DISCORD_OWNER=42", "DORI_TEST_THREAD_PARENT=500",
      "bun", "--preload", join(import.meta.dir, "discord-cli-fake.ts"), join(import.meta.dir, "../src/cli.ts"), "ask", "--thread", "discord:300000000000000003", ...args]));
    const calls = existsSync(http) ? (JSON.parse(readFileSync(http, "utf8")).calls as { method: string; path: string }[]) : [];
    return { code: r.code, refused: r.err.includes("RELEASE_ASK_REFUSED") && r.err.includes(WHERE), posts: calls.filter((c) => c.method === "POST" && c.path.includes("/messages")).length };
  } finally {
    state.done();
  }
};
const PLAIN = ["--text", "PR #360 릴리스할까?", "--option", "응", "--option", "나중에"];
const MARKED = ["--text", "이번 판 낼까?", "--option", "응", "--option", "아니", "--release-ask", "--meaning", "go", "--meaning", "no"];

for (const [name, args] of [["a plain card", PLAIN], ["--release-ask", MARKED]] as const) {
  test(`dori ask, ${name}: a release question posts nothing where another way is set, and posts where none is`, async () => {
    expect(await ask(WHERE, ...args)).toEqual({ code: 2, refused: true, posts: 0 });
    expect(await ask("", ...args)).toEqual({ code: 0, refused: false, posts: 1 });
  });
}

test("discord.releaseAsk that is not text is refused by name", async () => {
  const state = withState();
  try {
    const path = join(state.dir, "config.json");
    writeFileSync(path, JSON.stringify({ discord: { releaseAsk: true } }));
    await expect(loadConfig(path, state.dir)).rejects.toThrow("discord.releaseAsk");
  } finally {
    state.done();
  }
});
