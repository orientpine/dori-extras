import { expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { koreanOwnerProblem } from "../src/owner-text-warning.ts";
import { run } from "../src/run.ts";
import { viaEnvFile, withState } from "./fakes.ts";

// korean-discord refuses an owner post with no Hangul prose since the 2026-12-01 review (lane ledger-checks-promote).
// Ordinary owner posts that must not be refused (lead review of #544): a link alone, an attachment's name or path,
// numbers, clocks, units and zones, a code block, a quote of the owner's English, a Korean card with English options.
for (const text of ["https://example.com/a/b", "result_final.png", "img_edit_4MP_3x4_PEoff_P1_L0_batch_dcdf96ba_43.zip", "~/outbox/to-yoodori/a.md",
  "skills/dori-mode/SKILL.md", "19:30 KST", "7 PM", "12/01 19:30", "7GB, 5s, 300px", "```\nFinished\n```", "> Finished the work",
  "“Finished the work”", "어느 모델로 할까?\nopus-5.5\ngpt-6.2", "2026-11-30T19:30:00+09:00", "2026-11-30T10:30:00Z", "2026-11-30T10:30:00.123Z",
  "2026-11-30 19:30+0900", "10:30Z", "10:30:15Z", "10:30+09:00"]) {
  test(`an ordinary owner post is not English prose: ${text}`, () => expect(koreanOwnerProblem(text, "ko-KR")).toBeUndefined());
}
for (const text of ["ok", "see result_final.png", "Finished 3 of them", "done at 19:30 KST", "1 bug", "3 new", "2 of 5"]) {
  test(`English words around those still count: ${text}`, () => expect(koreanOwnerProblem(text, "ko-KR")).toBe("prose has no Hangul"));
}

// a file name with no extension or with a space is prose to the text check alone; only an attached file's own name is exempt
test("a bare name with no attachment still counts as prose", () => expect(koreanOwnerProblem("Dockerfile", "ko-KR")).toBe("prose has no Hangul"));

for (const [name, content] of [["result_final.png", "result\\_final.png"], ["Dockerfile", "Dockerfile"], ["result final.png", "result final.png"]] as const) {
test(`a real send of an attachment whose text is only its file name goes out (review of #544): ${name}`, async () => {
  const state = withState();
  try {
    const config = join(state.dir, "config.json");
    const watch = join(state.dir, "watch.log");
    const file = join(state.dir, name);
    writeFileSync(file, "png");
    writeFileSync(config, JSON.stringify({ stateDir: state.dir, watchLog: watch, discord: { locale: "ko-KR" } }));
    const http = join(state.dir, "http.json");
    const r = await run(viaEnvFile(["env", `DORI_CONFIG=${config}`, `DORI_STATE_DIR=${state.dir}`, `DORI_ENV_FILE=${join(state.dir, "test.env")}`,
      "DORI_DISCORD_TOKEN=fake", "DORI_DISCORD_CHANNEL=owner", "DORI_DISCORD_PAIR_CHANNEL=pair", `DORI_TEST_HTTP=${http}`,
      "bun", "--preload", join(import.meta.dir, "discord-cli-fake.ts"), join(import.meta.dir, "../src/cli.ts"),
      "send", "discord", "--to", "owner", "--text", name, "--file", file, "--no-typing"]));
    expect(r.code).toBe(0);
    expect(r.err).not.toContain("OWNER_NOT_KOREAN");
    const posted = JSON.parse(readFileSync(http, "utf8")).calls.filter((c: { method: string }) => c.method === "POST");
    expect(posted.map((c: { body: { content?: string }; files?: { name: string }[] }) => [c.body.content, c.files?.map((f) => f.name)])).toEqual([[content, [name]]]); // the post escapes an underscore (discord-markdown.ts)
  } finally { state.done(); }
});
}

test("a real thread reply of an attachment whose text is only its file name goes out (review round 3 of #544)", async () => {
  const state = withState();
  try {
    const config = join(state.dir, "config.json");
    const file = join(state.dir, "Dockerfile");
    writeFileSync(file, "FROM scratch");
    writeFileSync(config, JSON.stringify({ stateDir: state.dir, watchLog: join(state.dir, "watch.log"), discord: { locale: "ko-KR" } }));
    const http = join(state.dir, "http.json");
    const cli = (text: string, files: string[]) => run(viaEnvFile(["env", `DORI_CONFIG=${config}`, `DORI_STATE_DIR=${state.dir}`, `DORI_ENV_FILE=${join(state.dir, "test.env")}`,
      "DORI_DISCORD_TOKEN=fake", "DORI_DISCORD_CHANNEL=owner", "DORI_DISCORD_PAIR_CHANNEL=pair", "DORI_TEST_THREAD_PARENT=owner", `DORI_TEST_HTTP=${http}`,
      "bun", "--preload", join(import.meta.dir, "discord-cli-fake.ts"), join(import.meta.dir, "../src/cli.ts"),
      "thread", "reply", "discord:300000000000000003", text, ...files]));
    const bare = await cli("Dockerfile", []);
    expect([bare.code, bare.err.includes("OWNER_NOT_KOREAN thread reply")]).toEqual([2, true]);
    const attached = await cli("Dockerfile", ["--file", file]);
    expect([attached.code, attached.err.includes("OWNER_NOT_KOREAN")]).toEqual([0, false]);
    expect(attached.out).toContain("POSTED 900");
    const posts = JSON.parse(readFileSync(http, "utf8")).calls.filter((c: { method: string; path: string }) => c.method === "POST" && c.path.endsWith("/messages"));
    expect(posts.map((c: { body: { content?: string }; files?: { name: string }[] }) => [c.body.content, c.files?.map((f) => f.name)])).toEqual([["Dockerfile", ["Dockerfile"]]]);
  } finally { state.done(); }
});

// review round 4 of #544: overlapping attached names in either order, and a bare UTC clock that only warns about KST
const sendOwner = (dir: string, args: string[]) => run(viaEnvFile(["env", `DORI_CONFIG=${join(dir, "config.json")}`, `DORI_STATE_DIR=${dir}`, `DORI_ENV_FILE=${join(dir, "test.env")}`,
  "DORI_DISCORD_TOKEN=fake", "DORI_DISCORD_CHANNEL=owner", "DORI_DISCORD_PAIR_CHANNEL=pair", `DORI_TEST_HTTP=${join(dir, "http.json")}`,
  "bun", "--preload", join(import.meta.dir, "discord-cli-fake.ts"), join(import.meta.dir, "../src/cli.ts"), "send", "discord", "--to", "owner", "--no-typing", ...args]));
for (const [caption, order] of [["Dockerfile.prod", ["Dockerfile", "Dockerfile.prod"]], ["Dockerfile.prod", ["Dockerfile.prod", "Dockerfile"]],
  ["plan b.png", ["b.png", "plan b.png"]], ["plan b.png", ["plan b.png", "b.png"]]] as const) {
  test(`a caption naming the longer of two overlapping attachments goes out: ${order.join(" then ")}`, async () => {
    const state = withState();
    try {
      writeFileSync(join(state.dir, "config.json"), JSON.stringify({ stateDir: state.dir, watchLog: join(state.dir, "watch.log"), discord: { locale: "ko-KR" } }));
      for (const name of order) writeFileSync(join(state.dir, name), name);
      const r = await sendOwner(state.dir, ["--text", caption, ...order.flatMap((name) => ["--file", join(state.dir, name)])]);
      expect([r.code, r.err.includes("OWNER_NOT_KOREAN")]).toEqual([0, false]);
    } finally { state.done(); }
  });
}
test("attached names are removed only whole: files do and ne leave the caption done refused", async () => {
  const state = withState();
  try {
    writeFileSync(join(state.dir, "config.json"), JSON.stringify({ stateDir: state.dir, watchLog: join(state.dir, "watch.log"), discord: { locale: "ko-KR" } }));
    for (const name of ["do", "ne"]) writeFileSync(join(state.dir, name), name);
    const r = await sendOwner(state.dir, ["--text", "done", "--file", join(state.dir, "do"), "--file", join(state.dir, "ne")]);
    expect([r.code, r.err.includes("OWNER_NOT_KOREAN send")]).toEqual([2, true]);
  } finally { state.done(); }
});
for (const text of ["10:30Z", "10:30Z / 19:30 KST"]) {
  test(`a clock-only owner post goes out: ${text}`, async () => {
    const state = withState();
    try {
      writeFileSync(join(state.dir, "config.json"), JSON.stringify({ stateDir: state.dir, watchLog: join(state.dir, "watch.log"), discord: { locale: "ko-KR" } }));
      const r = await sendOwner(state.dir, ["--text", text]);
      expect([r.code, r.err.includes("OWNER_NOT_KOREAN")]).toEqual([0, false]);
    } finally { state.done(); }
  });
}

for (const [text, locale, pair, refuse] of [["Finished", "ko-KR", false, true], ["끝났어", "ko-KR", false, false], ["Finished", "en-US", false, false], ["Finished", "ko-KR", true, false]] as const) {
  test(`real send without Hangul to the owner is refused=${refuse}, and logged: ${text} ${locale} pair=${pair}`, async () => {
    const state = withState();
    try {
      const config = join(state.dir, "config.json");
      const watch = join(state.dir, "watch.log");
      writeFileSync(config, JSON.stringify({ stateDir: state.dir, watchLog: watch, discord: { locale } }));
      const http = join(state.dir, "http.json");
      const r = await run(viaEnvFile(["env", `DORI_CONFIG=${config}`, `DORI_STATE_DIR=${state.dir}`, `DORI_ENV_FILE=${join(state.dir, "test.env")}`,
        "DORI_DISCORD_TOKEN=fake", "DORI_DISCORD_CHANNEL=owner", "DORI_DISCORD_PAIR_CHANNEL=pair", `DORI_TEST_HTTP=${http}`,
        "bun", "--preload", join(import.meta.dir, "discord-cli-fake.ts"), join(import.meta.dir, "../src/cli.ts"),
        "send", "discord", "--to", pair ? "pair" : "owner", "--text", text, "--no-typing"]));
      expect(r.code).toBe(refuse ? 2 : 0);
      expect(r.out.includes("SENT 900")).toBe(!refuse);
      expect(r.err.includes("OWNER_NOT_KOREAN send: prose has no Hangul (directive korean-discord; refused)")).toBe(refuse);
      expect(r.err.includes("한국어로 고쳐 다시 보내")).toBe(refuse);
      expect(existsSync(watch) ? readFileSync(watch, "utf8").includes("send OWNER_NOT_KOREAN send: prose has no Hangul (directive korean-discord; refused)") : false).toBe(refuse);
      const posted = existsSync(http) ? JSON.parse(readFileSync(http, "utf8")).calls.filter((c: { method: string }) => c.method === "POST") : [];
      expect(posted.map((c: { body: { content?: string } }) => c.body.content)).toEqual(refuse ? [] : [text]);
    } finally { state.done(); }
  });
}
