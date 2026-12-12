import { expect, spyOn, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { koreanOwnerProblem, textWarning } from "../src/owner-text-warning.ts";
import { defaultConfig } from "../src/config.ts";
import { makeDiscordDeps } from "../src/cli-deps-discord.ts";
import type { FlowDeps } from "../src/done-flow.ts";
import { withState } from "./fakes.ts";

for (const text of ["Finished the work", "La tâche est finie", "作業完了"]) {
  test(`Korean owner prose warns: ${text}`, () => expect(koreanOwnerProblem(text, "ko-KR")).toBe("prose has no Hangul"));
}
for (const text of ["끝났어", "한글 and English", "`hello`", "```\nhello\n```", "> hello", '"hello"', "https://example.com", "123456789012345678 deadbeef TOKEN_ID", "$ git status", "bun test", "", "✅"]) {
  test(`non-prose or Korean stays clean: ${text}`, () => expect(koreanOwnerProblem(text, "ko-KR")).toBeUndefined());
}
test("non-Korean owner stays clean", () => expect(koreanOwnerProblem("Finished", "en-US")).toBeUndefined());

test("thread opens and renames warn without blocking, even through once()", async () => {
  const state = withState();
  const before = process.env["DORI_DISCORD_CHANNEL"];
  const api = process.env["DORI_DISCORD_API"];
  const error = console.error;
  const lines: string[] = [];
  const calls: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async (req) => {
    calls.push(req.method);
    return Response.json(req.method === "GET" ? { type: 11, parent_id: "owner" } : { id: "thread" });
  } });
  try {
    process.env["DORI_DISCORD_CHANNEL"] = "owner";
    process.env["DORI_DISCORD_API"] = `http://127.0.0.1:${server.port}`;
    console.error = (line: string) => { lines.push(line); };
    const defaults = defaultConfig();
    const config = { ...defaults, discord: { ...defaults.discord, locale: "ko-KR" }, watchLog: join(state.dir, "watch.log") };
    const dc = makeDiscordDeps({ config, deps: {} as FlowDeps }).ownDiscord("fake");
    expect(await dc.startThread("owner", undefined, "Finished")).toBe("thread");
    await dc.once().setThread("thread", { name: "Finished" });
    await dc.setThread("thread", { name: "끝났어" });
    expect(lines.length).toBe(2);
    expect(lines.every((line) => line.includes("OWNER_NOT_KOREAN thread name:") && line.includes("directive korean-discord"))).toBe(true);
    expect(calls).toEqual(["POST", "GET", "PATCH", "PATCH"]);
  } finally {
    console.error = error;
    if (before === undefined) delete process.env["DORI_DISCORD_CHANNEL"]; else process.env["DORI_DISCORD_CHANNEL"] = before;
    if (api === undefined) delete process.env["DORI_DISCORD_API"]; else process.env["DORI_DISCORD_API"] = api;
    server.stop(true);
    state.done();
  }
});

test("a watch log that cannot be written does not stop the warning's command: the warning and the failure go to stderr (review 1 of #497)", () => {
  const state = withState();
  const blocker = join(state.dir, "not-a-dir");
  writeFileSync(blocker, "a file where the log's folder would be");
  const err = spyOn(console, "error").mockImplementation(() => {});
  try {
    expect(() => textWarning(join(blocker, "watch.log"), "send discord", "OWNER_NOT_KOREAN", "korean-discord", "prose has no Hangul")).not.toThrow();
    const lines = err.mock.calls.map((c) => String(c[0]));
    expect(lines[0]).toStartWith("OWNER_NOT_KOREAN send discord: prose has no Hangul (directive korean-discord;");
    expect(lines[1]).toStartWith(`OWNER_NOT_KOREAN not written to the watch log ${join(blocker, "watch.log")}: `);
  } finally {
    err.mockRestore();
    state.done();
  }
});
