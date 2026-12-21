import { expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Telegram } from "../src/messenger/telegram.ts";
import { realClock, run } from "../src/run.ts";
import { viaEnvFile, withState } from "./fakes.ts";

// Upstream test from https://github.com/sisyphuslabs/dori-superagent/pull/354 (commit 6fe0eca), fitted to extras' send:
// the services are one local server behind DORI_SLACK_API and DORI_DISCORD_API, and a repeat (send-dedupe) is covered.

setDefaultTimeout(60_000); // every step starts the dori CLI as a child process

// ok: a receipt; none: an answer without one; drop: the post is taken, then the answer is lost as a 5xx
type Mode = "ok" | "none" | "drop";

test("only a matching new post with a provider receipt publishes staged notes; a repeat leaves the draft staged", async () => {
  let mode: Mode = "ok";
  const posts: string[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (req) => {
      const path = new URL(req.url).pathname;
      const body = (await req.json().catch(() => ({}))) as { text?: string; content?: string; channel?: string };
      posts.push(path);
      if (mode === "drop") return new Response("upstream timeout", { status: 502 });
      if (path.endsWith("/chat.postMessage")) return Response.json(mode === "ok" ? { ok: true, channel: body.channel, ts: "123.456", message: { text: body.text } } : { ok: true });
      if (path.endsWith("/messages")) return Response.json(mode === "ok" ? { id: "900", content: body.content } : {});
      return Response.json({ ok: true });
    },
  });
  const state = withState();
  try {
    const config = join(state.dir, "config.json");
    writeFileSync(config, JSON.stringify({ stateDir: state.dir, defaultCwd: state.dir, hooks: {} }));
    const core = join(state.dir, "core-cli.ts");
    writeFileSync(core, 'console.log("CORE", process.argv.slice(2).join(" "));\n');
    const api = `http://127.0.0.1:${server.port}`;
    const call = (...args: string[]) =>
      run(viaEnvFile(["env", `DORI_CONFIG=${config}`, `DORI_STATE_DIR=${state.dir}`, `DORI_ENV_FILE=${join(state.dir, "dori.env")}`, `DORI_CORE_CLI=${core}`, "DORI_SLACK_TOKEN=xoxp-fake", `DORI_SLACK_API=${api}/api`, "DORI_DISCORD_TOKEN=fake", `DORI_DISCORD_API=${api}/api/v10`, process.execPath, join(import.meta.dir, "../src/cli.ts"), ...args]));
    const names = (await call("catalog")).out.split("\n");
    expect(names).toEqual(expect.arrayContaining(["catalog", "memory", "send", "up", "worklog"]));
    expect((await call("catalog", "memory")).out).toContain("memory stage");
    expect((await call("catalog", "catalog")).out).toContain("catalog [command]");
    expect((await call("catalog", "up")).out).toBe("CORE up --help");
    expect((await call("worklog", "find", "quote")).out).toContain('"count":0');
    expect((await call("memory", "bogus", "slack", "--to", "C1")).code).not.toBe(0);
    expect(existsSync(join(state.dir, "memory", "notes.sqlite"))).toBe(false);
    const file = join(state.dir, "a.txt");
    writeFileSync(file, "x");
    const stage = async (dest: string[], base = 0) => {
      const staged = await call("memory", "stage", ...dest, "--text", "reply", "--changes", JSON.stringify([{ key: "cost", base, note: "100" }]));
      expect(staged.code).toBe(0);
      return String(JSON.parse(staged.out).id);
    };
    const show = async (dest: string[]) => JSON.parse((await call("memory", "show", ...dest, "--title", "cost")).out).status;
    const status = async (dest: string[], draft: string) => JSON.parse((await call("memory", "status", ...dest, "--draft", draft)).out).state;
    for (const dest of [["slack", "--to", "C1"], ["discord", "--to", "123"]]) {
      const draft = await stage(dest);
      const send = (text: string, ...args: string[]) => call("send", ...dest, "--draft", draft, "--text", text, "--no-typing", ...args);
      const before = posts.length;
      expect((await send("other")).code).not.toBe(0);
      expect((await send("reply", "--edit", "7")).code).toBe(2);
      expect((await send("reply", "--file", file)).code).toBe(2);
      expect((await call("send", ...dest, "--draft", "", "--text", "reply", "--no-typing")).code).not.toBe(0);
      expect(posts.length).toBe(before);
      expect(await show(dest)).toBe("missing");
      const posted = await send("reply");
      expect(posted.out).toStartWith("SENT ");
      expect(posted.err).toContain(`MEMORY ${draft} committed`);
      expect(await show(dest)).toBe("ok");
      expect(JSON.parse((await call("memory", "list", ...dest)).out)).toEqual([{ key: "cost", revision: 1, erased: false }]);
      expect(JSON.parse((await call("memory", "history", ...dest, "--title", "cost")).out)).toEqual([{ revision: 1, requestId: draft }]);
      expect((await send("reply", "--again")).code).not.toBe(0);
      expect(posts.length).toBe(before + 1);
      // the same text again is the place's last post: nothing goes out, and a new draft for it stays staged
      const repeat = await stage(dest, 1);
      const duplicate = await call("send", ...dest, "--draft", repeat, "--text", "reply", "--no-typing");
      expect(duplicate.code).toBe(3);
      expect(await status(dest, repeat)).toBe("staged");
      expect(JSON.parse((await call("memory", "discard", ...dest, "--draft", repeat)).out).state).toBe("discarded");
      expect(posts.length).toBe(before + 1);
    }
    for (const [platform, to, lost] of [["discord", "456", "none"], ["discord", "789", "drop"], ["slack", "C9", "drop"]] as const) {
      mode = lost;
      const dest = [platform, "--to", to];
      const draft = await stage(dest);
      const before = posts.length;
      const uncertain = await call("send", ...dest, "--draft", draft, "--text", "reply", "--no-typing");
      expect(uncertain.code).not.toBe(0);
      expect(uncertain.err).toContain("delivery uncertain");
      expect(uncertain.out).toBe("");
      // one request: a post whose answer was lost is never sent again
      expect(posts.length).toBe(before + 1);
      expect(await status(dest, draft)).toBe("sending");
      expect(JSON.parse((await call("memory", "recover", ...dest, "--draft", draft)).out).state).toBe("sending");
      expect(await show(dest)).toBe("missing");
    }
  } finally {
    server.stop(true);
    state.done();
  }
});

test("a Telegram client made with once() sends a post whose answer was lost exactly one time", async () => {
  let calls = 0;
  const tg = new Telegram(async () => {
    calls++;
    return { status: 502, headers: {}, body: "" };
  }, realClock, "fake").once();
  await expect(tg.post({ chatId: 1 }, "reply")).rejects.toThrow();
  expect(calls).toBe(1);
});
