import { expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../src/config.ts";
import { releaseAskProblem } from "../src/release-ask.ts";
import { run } from "../src/run.ts";
import { viaEnvFile, withState } from "./fakes.ts";

const WHERE = "gate card, POST /_gate/ask with meanings";

const flag = { releaseAsk: false, notRelease: false };
for (const words of [["PR #360 릴리스할까?", "응"], ["준비됐어. 어떻게 할까?", "릴리스하기 (추천)"], ["Should I release v2.1.0?", "Yes"], ["Next?", "Yes, release v2.1.0"], ["릴리즈 승인해 줄래?", "응"]]) {
  test(`where another way is set, a card that mentions a release is refused unless it says --not-release: ${words.join(" / ")}`, () => {
    expect(releaseAskProblem(words, flag, WHERE)).toContain("--not-release");
    expect(releaseAskProblem(words, { ...flag, notRelease: true }, WHERE)).toBeUndefined();
    expect(releaseAskProblem(words, flag, "")).toBeUndefined();
  });
}
test("a card about something else is not checked, and --not-release does not lift --release-ask", () => {
  expect(releaseAskProblem(["PR #347 머지할까?", "응, 머지해"], flag, WHERE)).toBeUndefined();
  expect(releaseAskProblem(["이번 판 낼까?", "응"], { releaseAsk: true, notRelease: true }, WHERE)).toContain(WHERE);
});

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

test("dori ask --not-release posts a card that only mentions a release", async () => {
  expect(await ask(WHERE, "--text", "릴리스 노트를 어디에 둘까?", "--option", "여기", "--option", "따로", "--not-release")).toEqual({ code: 0, refused: false, posts: 1 });
});

test("--release-ask with --not-release is refused, with or without the setting", async () => {
  for (const where of [WHERE, ""]) expect(await ask(where, ...MARKED, "--not-release")).toMatchObject({ code: 2, posts: 0 });
});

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
