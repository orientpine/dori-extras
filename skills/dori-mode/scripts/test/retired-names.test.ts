import { expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../src/config.ts";
import { retiredNameProblem } from "../src/retired-names.ts";
import { run } from "../src/run.ts";
import { viaEnvFile, withState } from "./fakes.ts";

const NAMES = { 유돌: "짱돌", 유도리: "짱돌", 금돌: "짱돌", 공돌: "짱돌", yoodori: "짱돌", "yoodori-gate": "문지기" };

for (const [text, problem] of [
  ["유돌이 캘린더를 읽어", "유돌 → 짱돌"],
  ["이건 유도리가, 저건 유돌이 해", "유도리 → 짱돌, 유돌 → 짱돌"],
  ["YooDori가 보냈어", "yoodori → 짱돌"],
  ["yoodori-gate를 고쳤어", "yoodori-gate → 문지기"],
  ["fix(yoodori-gate): 유돌은 그대로", "yoodori-gate → 문지기, 유돌 → 짱돌"],
] as const) {
  test(`a retired name in the post's own words is named with its replacement: ${text}`, () => expect(retiredNameProblem(text, NAMES)).toBe(problem));
}
for (const text of ["짱돌이 문지기를 고쳤어", "> 유돌아 이거 해 줘\n응, 했어", "형이 \"유돌\"이라고 부른 그 일이야", "`yoodori-gate` 시험 통과", "```\nyoodori\n```\n로그야",
  "https://github.com/o/r/tree/yoodori 봐 줘", "~/.dori-up/bin/onelead-yoodori/node-read 를 고쳤어", "지금돌아가는 중", "성공돌파했어"]) {
  test(`a quote, code, link, path or another word is not a retired name: ${text}`, () => expect(retiredNameProblem(text, NAMES)).toBeUndefined());
}

const cli = async (retiredNames: Record<string, string>, args: readonly string[], parent = "500") => {
  const state = withState();
  try {
    const config = join(state.dir, "config.json");
    const http = join(state.dir, "http.json");
    writeFileSync(config, JSON.stringify({ discord: { locale: "ko-KR", retiredNames } }));
    const r = await run(viaEnvFile(["env", `DORI_CONFIG=${config}`, `DORI_STATE_DIR=${state.dir}`, `DORI_ENV_FILE=${join(state.dir, "missing.env")}`, "DORI_DISCORD_TOKEN=fake", `DORI_TEST_HTTP=${http}`,
      "DORI_DISCORD_CHANNEL=500", "DORI_DISCORD_PAIR_CHANNEL=600", `DORI_TEST_THREAD_PARENT=${parent}`,
      "bun", "--preload", join(import.meta.dir, "discord-cli-fake.ts"), join(import.meta.dir, "../src/cli.ts"), ...args]));
    const calls = existsSync(http) ? (JSON.parse(readFileSync(http, "utf8")).calls as { method: string; path: string }[]) : [];
    return { code: r.code, refused: r.err.includes("OLD_DORI_NAME_REFUSED") && r.err.includes("유돌 → 짱돌"), writes: calls.filter((c) => c.method !== "GET" && c.path.includes("/messages")).length };
  } finally {
    state.done();
  }
};
const THREAD = "300000000000000003";
const OLD = "유돌이 캘린더를 읽어";
const send = (to: string, ...more: string[]) => ["send", "discord", "--to", to, "--no-typing", "--text", OLD, ...more];

for (const [name, args] of [
  ["send to the owner's channel", send("500")],
  ["send to a thread of it", send(THREAD)],
  ["an edit there", ["send", "discord", "--to", "500", "--edit", "900", "--text", OLD]],
  ["thread reply", ["thread", "reply", `discord:${THREAD}`, OLD]],
  ["ask, in an option", ["ask", "--text", "누가 할까?", "--option", "유돌", "--option", "내가"]],
] as const) {
  test(`${name}: a retired name is refused before anything is sent (OLD_DORI_NAME_REFUSED)`, async () => {
    expect(await cli(NAMES, args)).toEqual({ code: 2, refused: true, writes: 0 });
  });
}
for (const [name, names, args, parent] of [
  ["the pair channel", NAMES, send("600"), "500"],
  ["a thread of another channel", NAMES, send(THREAD), "700"],
  ["the owner's channel with no retired names set", {}, send("500"), "500"],
] as const) {
  test(`${name}: the same text goes out`, async () => {
    expect(await cli(names, args, parent)).toEqual({ code: 0, refused: false, writes: 1 });
  });
}

test("discord.retiredNames that does not map names to words is refused by name", async () => {
  const state = withState();
  try {
    const path = join(state.dir, "config.json");
    for (const bad of [["유돌"], { 유돌: "" }, { "": "짱돌" }, null]) {
      writeFileSync(path, JSON.stringify({ discord: { retiredNames: bad } }));
      await expect(loadConfig(path, state.dir)).rejects.toThrow("discord.retiredNames");
    }
  } finally {
    state.done();
  }
});
