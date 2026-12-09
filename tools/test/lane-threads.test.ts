import { expect, test } from "bun:test";
import { mkdirSync, mkdtempDisposableSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { provision } from "../src/discord/lane-threads.ts";
import { DiscordRest } from "../src/discord/rest.ts";

const channel = "123456789012345678";
const guild = "223456789012345678";
const id = "323456789012345678";

function fake(mode?: "uncertain" | "rejected") {
  const posts: { path: string; body: unknown }[] = [];
  const request: (...args: Parameters<typeof fetch>) => Promise<Response> = async (input, init) => {
    const path = new URL(String(input)).pathname.replace("/api/v10", "");
    if (init?.method === "GET" && path === `/channels/${channel}`)
      return Response.json({ id: channel, guild_id: guild, type: 0 });
    const body: unknown = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    posts.push({ path, body });
    if (path === `/channels/${channel}/threads`) {
      if (mode === "uncertain") throw new Error("socket closed after write");
      if (mode === "rejected") return new Response(null, { status: 403 });
      return Response.json({ id, parent_id: channel, type: 11 });
    }
    if (path === `/channels/${id}/messages`) return Response.json({ id: "423456789012345678" });
    throw new Error("unexpected route");
  };
  return { rest: new DiscordRest({ token: "fake", shadow: false }, Object.assign(request, {
    preconnect: fetch.preconnect,
  })), posts };
}

test("discovers open lane, publishes only the goal's first sentence, and leaves intake map alone on rerun", async () => {
  using home = mkdtempDisposableSync(join(tmpdir(), "lane-thread-"));
  mkdirSync(join(home.path, "lanes"));
  mkdirSync(join(home.path, "briefs"));
  const intake = join(home.path, "lane-threads.json");
  writeFileSync(intake, `{"${id}":100}`);
  for (const [key, status] of [["new-work", "working"], ["finished", "done"], ["missing", "lost"]]) {
    writeFileSync(join(home.path, "lanes", `${key}.json`), JSON.stringify({ key, status }));
  }
  writeFileSync(join(home.path, "briefs", "new-work.md"), "# 새 도구\n\n## [목표]\n검증을 추가해. 이 문장은 올리지 마.\n");
  const dest = { home: home.path, channel, guild };
  const { rest, posts } = fake();

  await provision(dest, rest);
  await provision(dest, rest);

  const map = join(home.path, "lane-thread-map.json");
  expect(posts).toEqual([
    { path: `/channels/${channel}/threads`, body: { type: 11, name: "새 도구" } },
    { path: `/channels/${id}/messages`, body: { content: "새 도구 — 검증을 추가해.", allowed_mentions: { parse: [] }, flags: 4 } },
  ]);
  expect(JSON.parse(readFileSync(map, "utf8"))).toEqual({
    "new-work": { threadId: id, name: "새 도구", createdAt: expect.any(Number) },
  });
  expect(statSync(map).mode & 0o777).toBe(0o600);
  expect(readFileSync(intake, "utf8")).toBe(`{"${id}":100}`);
});

test("sensitive raw title and goal never reach either Discord request", async () => {
  using home = mkdtempDisposableSync(join(tmpdir(), "lane-thread-"));
  mkdirSync(join(home.path, "lanes"));
  mkdirSync(join(home.path, "briefs"));
  writeFileSync(join(home.path, "lanes/job.json"), '{"key":"job","status":"ready"}');
  writeFileSync(join(home.path, "briefs/job.md"), "# 비공개 연금 123456\n목표: 고객 이름 예시를 확인해.");
  const { rest, posts } = fake();

  await provision({ home: home.path, channel, guild }, rest);

  expect(posts.map(entry => entry.body)).toEqual([
    { type: 11, name: "재정 업무 확인" },
    { content: "재정 일: 재정 업무 확인", allowed_mentions: { parse: [] }, flags: 4 },
  ]);
});

test("reviewed group shares one binding and receives only one opener with an unexpanded old link", async () => {
  using home = mkdtempDisposableSync(join(tmpdir(), "lane-thread-"));
  const dest = { home: home.path, channel, guild };
  const link = `https://discord.com/channels/${guild}/${channel}`;
  const jobs = [{ keys: ["legacy-a", "legacy-b"], name: "회사 업무", line: "회사 일: 업무 확인", link }];
  const { rest, posts } = fake();

  await provision(dest, rest, jobs);

  const stored = JSON.parse(readFileSync(join(home.path, "lane-thread-map.json"), "utf8"));
  expect(Object.keys(stored)).toEqual(jobs[0].keys);
  expect(stored["legacy-a"]).toEqual(stored["legacy-b"]);
  expect(posts.filter(post => post.path.endsWith("/messages")).map(post => post.body)).toEqual([
    { content: `회사 일: 업무 확인 <${link}>`, allowed_mentions: { parse: [] }, flags: 4 },
  ]);
});

test("ambiguous creation is not retried on the next run", async () => {
  using home = mkdtempDisposableSync(join(tmpdir(), "lane-thread-"));
  const dest = { home: home.path, channel, guild };
  const jobs = [{ keys: ["legacy"], name: "새 작업", line: "시작해." }];
  const { rest, posts } = fake("uncertain");

  await expect(provision(dest, rest, jobs)).rejects.toThrow("socket closed");
  await expect(provision(dest, rest, jobs)).rejects.toThrow("reconcile");

  expect(posts).toHaveLength(1);
});

test("an explicit rejected create can retry without a duplicate", async () => {
  using home = mkdtempDisposableSync(join(tmpdir(), "lane-thread-"));
  const dest = { home: home.path, channel, guild };
  const jobs = [{ keys: ["legacy"], name: "새 작업", line: "시작해." }];

  await expect(provision(dest, fake("rejected").rest, jobs)).rejects.toThrow("(403)");
  await provision(dest, fake().rest, jobs);

  expect(JSON.parse(readFileSync(join(home.path, "lane-thread-map.json"), "utf8")).legacy.threadId).toBe(id);
});
