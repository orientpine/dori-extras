import { expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempDisposableSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { provision, run } from "../src/discord/lane-threads.ts";
import { DiscordRest } from "../src/discord/rest.ts";
import { overlap, terms } from "../src/discord/thread-match.ts";

const channel = "123456789012345678";
const guild = "223456789012345678";
const id = "323456789012345678";

type FakeThread = {
  id: string; name: string; parent_id?: string; type?: number; guild_id?: string;
  locked?: boolean; archivedAt?: number; first?: string; firstStatus?: number; patchStatus?: number;
};

const raw = (t: FakeThread) => ({
  id: t.id, name: t.name, parent_id: t.parent_id ?? channel, type: t.type ?? 11, guild_id: t.guild_id ?? guild,
  thread_metadata: { locked: t.locked ?? false, archived: t.archivedAt !== undefined,
    archive_timestamp: new Date(t.archivedAt ?? Date.now()).toISOString() },
});

function fake(mode?: "uncertain" | "rejected", threads: FakeThread[] = []) {
  const posts: { path: string; body: unknown }[] = [];
  const reads: string[] = [];
  const request: (...args: Parameters<typeof fetch>) => Promise<Response> = async (input, init) => {
    const url = new URL(String(input));
    const path = url.pathname.replace("/api/v10", "");
    if (init?.method === "GET") {
      reads.push(`${path}${url.search}`);
      if (path === `/channels/${channel}`) return Response.json({ id: channel, guild_id: guild, type: 0 });
      if (path === `/guilds/${guild}/threads/active`)
        return Response.json({ threads: threads.filter(t => t.archivedAt === undefined).map(raw) });
      if (path === `/channels/${channel}/threads/archived/public`)
        return Response.json({ threads: threads.filter(t => t.archivedAt !== undefined).map(raw), has_more: false });
      const thread = threads.find(t => path.startsWith(`/channels/${t.id}`));
      if (thread && path.endsWith("/messages")) {
        if (url.search !== `?after=${thread.id}&limit=1`) throw new Error("unexpected starter query");
        if (thread.firstStatus) return new Response(null, { status: thread.firstStatus });
        return Response.json(thread.first ? [{ content: thread.first }] : []);
      }
      if (thread) return Response.json(raw(thread));
      return new Response(null, { status: 404 });
    }
    const body: unknown = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    posts.push({ path, body });
    if (path === `/channels/${channel}/threads`) {
      if (mode === "uncertain") throw new Error("socket closed after write");
      if (mode === "rejected") return new Response(null, { status: 403 });
      return Response.json({ id, parent_id: channel, type: 11 });
    }
    if (path.endsWith("/messages")) return Response.json({ id: "423456789012345678" });
    const patched = threads.find(t => path === `/channels/${t.id}`);
    if (init?.method === "PATCH" && patched) return patched.patchStatus ? new Response(null, { status: patched.patchStatus }) : Response.json({});
    throw new Error("unexpected route");
  };
  const transport = Object.assign(request, { preconnect: fetch.preconnect });
  return { rest: new DiscordRest({ token: "fake", shadow: false }, transport), transport, posts, reads };
}

function lane(home: string, key: string, brief: string): void {
  mkdirSync(join(home, "lanes"), { recursive: true });
  mkdirSync(join(home, "briefs"), { recursive: true });
  writeFileSync(join(home, "lanes", `${key}.json`), JSON.stringify({ key, status: "working" }));
  writeFileSync(join(home, "briefs", `${key}.md`), brief);
}

function notes() {
  const sent: string[] = [];
  return { sent, notify: async (text: string) => { sent.push(text); return "QUEUED"; } };
}

const bound = (home: string, key: string): string =>
  JSON.parse(readFileSync(join(home, "lane-thread-map.json"), "utf8"))[key].threadId;

const old = "523456789012345678";
const other = "623456789012345678";

test("similarity: thread words found in the lane, Korean particles, generic words, two-word floor", () => {
  expect([...terms("KINS v3 덱 — 업무 확인 1500000000000000007")]).toEqual(["kins", "v3"]);
  expect(overlap(terms("kins-deck-v4 로컬 LLM 비교"), terms("로컬 LLM"))).toBe(1);
  expect(overlap(terms("연금을 수령해"), terms("연금 수령"))).toBe(1);
  expect(overlap(terms("통화 요금"), terms("통화"))).toBe(0);
  expect(overlap(terms("로컬 모델 통화"), terms("로컬 LLM 비교 테스트"))).toBe(0);
  expect(overlap(terms("cohere 통화 품질"), terms("통화 품질 개선 실험"))).toBe(0.5);
  expect(overlap(terms("업무 확인"), terms("업무 확인"))).toBe(0);
});

test("Thread line reopens that archived thread, posts nothing there and opens nothing", async () => {
  using home = mkdtempDisposableSync(join(tmpdir(), "lane-thread-"));
  lane(home.path, "kins-v4", `# KINS v4\nThread: ${old}\n\n목표: 덱을 고쳐.`);
  const { rest, posts } = fake(undefined, [{ id: old, name: "로컬 LLM", archivedAt: Date.now() - 86_400_000 }]);
  const { sent, notify } = notes();

  await provision({ home: home.path, channel, guild }, rest, undefined, notify);

  expect(posts).toEqual([{ path: `/channels/${old}`, body: { archived: false } }]);
  expect(bound(home.path, "kins-v4")).toBe(old);
  expect(sent).toEqual([]);
});

// 2026-12-10: an archived E7 thread under another channel of the guild was refused and a new thread was opened.
test.each([
  ["archived", Date.now() - 30 * 86_400_000, [`/channels/${old}`]],
  ["open", undefined, []],
] as const)("a Thread line naming an %s thread under another channel of the guild binds there", async (_state, archivedAt, paths) => {
  using home = mkdtempDisposableSync(join(tmpdir(), "lane-thread-"));
  lane(home.path, "e7-plan", `Thread: ${old}\n\n# E7 재개 계획\n목표: 다시 본다.`);
  const { rest, posts } = fake(undefined, [{ id: old, name: "✅ E7 강화학습", parent_id: other, archivedAt }]);
  const { sent, notify } = notes();
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    await provision({ home: home.path, channel, guild }, rest, undefined, notify);
    expect(log.mock.calls.map(call => String(call[0]))).toEqual([`LANE_THREAD_BOUND e7-plan ${old} via=thread-line`]);
  } finally {
    log.mockRestore();
  }
  expect(posts.map(post => post.path)).toEqual([...paths]);
  expect(bound(home.path, "e7-plan")).toBe(old);
  expect(sent).toEqual([]);
});

for (const [why, thread] of [
  ["locked", { id: old, name: "잠긴 스레드", locked: true }],
  ["another server's", { id: old, name: "다른 서버", guild_id: "923456789012345678" }],
  ["private", { id: old, name: "비공개", type: 12, parent_id: other }],
  ["non-thread channel's", { id: old, name: "일반", type: 0, parent_id: other }],
  ["missing", { id: other, name: "없는 스레드" }],
] as const) {
  test(`a ${why} Thread line is refused and the lane falls back to a new thread`, async () => {
    using home = mkdtempDisposableSync(join(tmpdir(), "lane-thread-"));
    lane(home.path, "job", `# 새 도구\nThread: ${old}\n목표: 검증해.`);
    const { rest, posts } = fake(undefined, [thread]);
    const { sent, notify } = notes();

    await provision({ home: home.path, channel, guild }, rest, undefined, notify);

    expect(posts.map(post => post.path)).toEqual([`/channels/${channel}/threads`, `/channels/${id}/messages`]);
    expect(sent).toEqual([`[REPORT] lane-threads: new lane thread ${id} for job (no related thread found)`]);
  });
}

test.each([
  ["reopen", { patchStatus: 403, archivedAt: Date.now() - 86_400_000 }, "cannot reopen", [`/channels/${old}`]],
] as const)("a named thread that refuses the %s falls through to a new thread and leaves no pending write", async (_step, refusal, why, tried) => {
  using home = mkdtempDisposableSync(join(tmpdir(), "lane-thread-"));
  lane(home.path, "job", `# 새 도구\nThread: ${old}\n목표: 검증해.`);
  const { rest, posts } = fake(undefined, [{ id: old, name: "읽기 전용", parent_id: other, ...refusal }]);
  const { notify } = notes();
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    await provision({ home: home.path, channel, guild }, rest, undefined, notify);
    expect(log.mock.calls.map(call => String(call[0]))).toEqual([
      `LANE_THREAD_LINE_REJECTED job ${old} ${why}`, `LANE_THREAD_BOUND job ${id} via=new`,
    ]);
  } finally {
    log.mockRestore();
  }
  expect(posts.map(post => post.path)).toEqual([...tried, `/channels/${channel}/threads`, `/channels/${id}/messages`]);
  expect(bound(home.path, "job")).toBe(id);
  expect(existsSync(join(home.path, "lane-thread-map.json.pending"))).toBe(false);
});

test("Thread: new: a related open thread name is reused instead of opening one", async () => {
  using home = mkdtempDisposableSync(join(tmpdir(), "lane-thread-"));
  lane(home.path, "kins-v3", "Thread: new\n# KINS v3 로컬 LLM 비교\n목표: 덱을 만들어.");
  const { rest, posts } = fake(undefined, [
    { id: other, name: "통화" },
    { id: old, name: "로컬 LLM" },
  ]);
  const { sent, notify } = notes();

  await provision({ home: home.path, channel, guild }, rest, undefined, notify);

  expect(posts).toEqual([]);
  expect(bound(home.path, "kins-v3")).toBe(old);
  expect(sent).toEqual([]);
});

test("a Thread: none lane is never bound or posted, even beside a related thread; a normal lane still binds", async () => {
  using home = mkdtempDisposableSync(join(tmpdir(), "lane-thread-"));
  lane(home.path, "fix-mail-triage-watch-12091200",
    `Placement: none\nThread: none\n\n# 노드 고장 고치기: 정기 작업 'mail-triage-watch'\n\n## 목표\n원인을 찾아 고침 PR까지 낸다.`);
  const { rest, posts, reads } = fake(undefined, [{ id: old, name: "노드 고장 고치기 mail-triage-watch" }]);
  const { sent, notify } = notes();

  await provision({ home: home.path, channel, guild }, rest, undefined, notify);

  expect(posts).toEqual([]);
  expect(reads).toEqual([]);
  expect(sent).toEqual([]);
  expect(() => statSync(join(home.path, "lane-thread-map.json"))).toThrow();

  lane(home.path, "kins-v4", `# KINS v4\nThread: ${old}\n\n목표: 덱을 고쳐.`);
  await provision({ home: home.path, channel, guild }, rest, undefined, notify);

  expect(posts).toEqual([]);
  expect(Object.keys(JSON.parse(readFileSync(join(home.path, "lane-thread-map.json"), "utf8")))).toEqual(["kins-v4"]);
});

// 2026-12-14: models-omo-check and weekly-econ-20261213 had no Thread line and each got an empty "새 작업" thread.
test("no Thread line: no request, no binding, even beside a related thread", async () => {
  using home = mkdtempDisposableSync(join(tmpdir(), "lane-thread-"));
  lane(home.path, "models-omo-check", "Placement: none\n\n[목표] omo 기본 모델로 도는지 확인해.");
  lane(home.path, "kins-v3", "# KINS v3 로컬 LLM 비교\n목표: 덱을 만들어.");
  const { rest, posts, reads } = fake(undefined, [{ id: old, name: "로컬 LLM" }]);
  const { sent, notify } = notes();

  const lines = await logged("log", () => provision({ home: home.path, channel, guild }, rest, undefined, notify));

  expect([posts, reads, lines, sent]).toEqual([[], [], [], []]);
  expect(existsSync(join(home.path, "lane-thread-map.json"))).toBe(false);
});

test.each([
  ["no Thread line", "", undefined],
  ["Thread: new", "Thread: new\n", id],
  ["a real thread id", `Thread: ${old}\n`, old],
  ["a mentioned thread id", `Thread: <#${old}>\n`, old],
  ["the lane channel id", `Thread: ${channel}\n`, undefined],
] as const)("%s decides the lane's thread", async (_case, line, thread) => {
  using home = mkdtempDisposableSync(join(tmpdir(), "lane-thread-"));
  lane(home.path, "job", `${line}# 시험 도구\n목표: 검증해.`);
  const { rest, posts } = fake(undefined, [{ id: old, name: "다른 일" }]);

  await provision({ home: home.path, channel, guild }, rest, undefined, notes().notify);

  expect(existsSync(join(home.path, "lane-thread-map.json")) ? bound(home.path, "job") : undefined).toBe(thread);
  expect(posts.filter(post => post.path.endsWith("/threads"))).toHaveLength(thread === id ? 1 : 0);
});

test("first message of a recently archived thread matches; week-old archives are ignored", async () => {
  using home = mkdtempDisposableSync(join(tmpdir(), "lane-thread-"));
  lane(home.path, "cohere-eval", "Thread: new\n# Cohere 음성 평가\n목표: 비교해.");
  const { rest, posts } = fake(undefined, [
    { id: other, name: "Cohere 음성", archivedAt: Date.now() - 8 * 86_400_000 },
    { id: old, name: "통화", archivedAt: Date.now() - 3_600_000, first: "Cohere 음성 시험" },
  ]);

  await provision({ home: home.path, channel, guild }, rest, undefined, notes().notify);

  expect(posts).toEqual([{ path: `/channels/${old}`, body: { archived: false } }]);
  expect(bound(home.path, "cohere-eval")).toBe(old);
});

test("a matched archived thread that refuses the reopen is skipped for a new thread", async () => {
  using home = mkdtempDisposableSync(join(tmpdir(), "lane-thread-"));
  lane(home.path, "cohere-eval", "Thread: new\n# Cohere 음성 평가\n목표: 비교해.");
  const { rest, posts } = fake(undefined, [
    { id: old, name: "Cohere 음성", archivedAt: Date.now() - 3_600_000, patchStatus: 403 },
  ]);

  await provision({ home: home.path, channel, guild }, rest, undefined, notes().notify);

  expect(posts.map(post => post.path)).toEqual([`/channels/${old}`, `/channels/${channel}/threads`, `/channels/${id}/messages`]);
  expect(bound(home.path, "cohere-eval")).toBe(id);
});

test("a thread that refused the reopen is not tried again by a later lane of the same run", async () => {
  using home = mkdtempDisposableSync(join(tmpdir(), "lane-thread-"));
  lane(home.path, "cohere-a", "Thread: new\n# Cohere 음성 평가\n목표: 비교해.");
  lane(home.path, "cohere-b", "Thread: new\n# Cohere 음성 품질 비교\n목표: 비교해.");
  const { rest, posts } = fake(undefined, [
    { id: old, name: "Cohere 음성 품질", archivedAt: Date.now() - 3_600_000, patchStatus: 403 },
  ]);

  await provision({ home: home.path, channel, guild }, rest, undefined, notes().notify);

  expect(posts.map(post => post.path)).toEqual([`/channels/${old}`, `/channels/${channel}/threads`, `/channels/${id}/messages`]);
  expect([bound(home.path, "cohere-a"), bound(home.path, "cohere-b")]).toEqual([id, id]);
});

test("a Thread line naming a thread that already refused the reopen in this run is not patched again", async () => {
  using home = mkdtempDisposableSync(join(tmpdir(), "lane-thread-"));
  lane(home.path, "cohere-a", "Thread: new\n# Cohere 음성 품질\n목표: 비교해.");
  lane(home.path, "cohere-b", `# 다른 일\nThread: ${old}\n목표: 해.`);
  const { rest, posts } = fake(undefined, [
    { id: old, name: "Cohere 음성 품질", archivedAt: Date.now() - 3_600_000, patchStatus: 403 },
  ]);

  const lines = await logged("log", () => provision({ home: home.path, channel, guild }, rest, undefined, notes().notify));

  expect(posts.filter(post => post.path === `/channels/${old}`)).toHaveLength(1);
  expect(lines).toContain(`LANE_THREAD_LINE_REJECTED cohere-b ${old} cannot reopen`);
});

test("a thread reopened for one lane is not reopened again for the next lane of the same run", async () => {
  using home = mkdtempDisposableSync(join(tmpdir(), "lane-thread-"));
  lane(home.path, "cohere-a", "Thread: new\n# Cohere 음성 평가\n목표: 비교해.");
  lane(home.path, "cohere-b", "Thread: new\n# Cohere 음성 품질 비교\n목표: 비교해.");
  const { rest, posts } = fake(undefined, [{ id: old, name: "Cohere 음성 품질", archivedAt: Date.now() - 3_600_000 }]);

  await provision({ home: home.path, channel, guild }, rest, undefined, notes().notify);

  expect(posts).toEqual([{ path: `/channels/${old}`, body: { archived: false } }]);
  expect([bound(home.path, "cohere-a"), bound(home.path, "cohere-b")]).toEqual([old, old]);
});

test("two related lanes in one run share the thread the first one opened", async () => {
  using home = mkdtempDisposableSync(join(tmpdir(), "lane-thread-"));
  lane(home.path, "deck-a", "Thread: new\n# KINS 발표 수정\n목표: 고쳐.");
  lane(home.path, "deck-b", "Thread: new\n# KINS 발표 그림\n목표: 그려.");
  const { rest, posts } = fake();
  const { sent, notify } = notes();

  await provision({ home: home.path, channel, guild }, rest, undefined, notify);

  expect(posts.filter(post => post.path.endsWith("/threads"))).toHaveLength(1);
  expect([bound(home.path, "deck-a"), bound(home.path, "deck-b")]).toEqual([id, id]);
  expect(sent).toHaveLength(1);
});

test("a finance lane joins its related thread like any other lane", async () => {
  using home = mkdtempDisposableSync(join(tmpdir(), "lane-thread-"));
  lane(home.path, "fin-a", "Thread: new\n# 연금 수령\n목표: 확인해.");
  const { rest, posts } = fake(undefined, [{ id: old, name: "재정 업무 확인" }, { id: other, name: "연금 수령" }]);

  await provision({ home: home.path, channel, guild }, rest, undefined, notes().notify);

  expect(posts).toEqual([]);
  expect(bound(home.path, "fin-a")).toBe(other);
});

test("category-named threads are never candidates, even when their first message overlaps", async () => {
  using home = mkdtempDisposableSync(join(tmpdir(), "lane-thread-"));
  lane(home.path, "deck", "Thread: new\n# KINS 발표 자료\n목표: 고쳐.");
  const { rest, posts } = fake(undefined, [{ id: old, name: "회사 업무 정리", first: "KINS 발표 자료" }]);

  await provision({ home: home.path, channel, guild }, rest);

  expect(posts.map(post => post.path)).toEqual([`/channels/${channel}/threads`, `/channels/${id}/messages`]);
});

test("a refused first message scores nothing and the scan goes on", async () => {
  using home = mkdtempDisposableSync(join(tmpdir(), "lane-thread-"));
  lane(home.path, "cohere", "Thread: new\n# Cohere 음성 평가\n목표: 비교해.");
  const { rest, posts } = fake(undefined, [
    { id: other, name: "지워진 스레드", firstStatus: 403 },
    { id: old, name: "통화", first: "Cohere 음성 시험" },
  ]);

  await provision({ home: home.path, channel, guild }, rest);

  expect(posts).toEqual([]);
  expect(bound(home.path, "cohere")).toBe(old);
});

test("a server error on a first message stops the run before any write", async () => {
  using home = mkdtempDisposableSync(join(tmpdir(), "lane-thread-"));
  lane(home.path, "cohere", "Thread: new\n# Cohere 음성 평가\n목표: 비교해.");
  const { rest, posts } = fake(undefined, [{ id: old, name: "통화", firstStatus: 503 }]);

  await expect(provision({ home: home.path, channel, guild }, rest)).rejects.toThrow("(503)");
  expect(posts).toEqual([]);
});

test("first-message lookups stop at 30 per run, newest threads first", async () => {
  using home = mkdtempDisposableSync(join(tmpdir(), "lane-thread-"));
  lane(home.path, "deck", "Thread: new\n# KINS 발표 자료\n목표: 고쳐.");
  const many = Array.from({ length: 35 }, (_, i) => ({ id: `7234567890123456${String(i).padStart(2, "0")}`, name: `스레드${i}` }));
  const { rest, reads } = fake(undefined, many);

  await provision({ home: home.path, channel, guild }, rest);

  const looked = reads.filter(read => read.includes("/messages"));
  expect(looked).toHaveLength(30);
  expect(looked[0]).toStartWith(`/channels/${many[34]?.id}/`);
});

async function logged(stream: "log" | "error", body: () => Promise<void>): Promise<string[]> {
  const lines: string[] = [];
  const spy = spyOn(console, stream).mockImplementation((...args: unknown[]) => { lines.push(args.join(" ")); });
  try { await body(); } finally { spy.mockRestore(); }
  return lines;
}

test("a one-word thread name or first message does not capture an unrelated lane", async () => {
  using home = mkdtempDisposableSync(join(tmpdir(), "lane-thread-"));
  lane(home.path, "rename", "Thread: new\n# 통화 녹음 파일 이름 바꾸기\n목표: 바꿔.");
  const { rest, posts } = fake(undefined, [{ id: old, name: "통화", first: "통화" }]);

  await provision({ home: home.path, channel, guild }, rest);

  expect(posts.map(post => post.path)).toEqual([`/channels/${channel}/threads`, `/channels/${id}/messages`]);
});

// 2026-12-14: portal-approvals-1214 named the lane channel in its Thread line and got an empty "회사 업무 정리" thread.
test("a Thread line naming the lane channel, or `channel`, opens no thread and posts nothing", async () => {
  using home = mkdtempDisposableSync(join(tmpdir(), "lane-thread-"));
  lane(home.path, "portal-approvals", `Placement: none\nThread: ${channel}\n\n[목표] 포털 결재함 확인해.`);
  lane(home.path, "job", `# 새 도구\nThread: channel\n목표: 검증해.`);
  lane(home.path, "mention", `# 새 도구 둘\nThread: <#${channel}>\n목표: 검증해.`);
  lane(home.path, "later-none", `# 새 도구 셋\nThread: ${old}\nThread: none\n목표: 검증해.`);
  const { rest, posts, reads } = fake(undefined, [{ id: old, name: "새 도구 검증" }]);
  const { sent, notify } = notes();

  const lines = await logged("log", () => provision({ home: home.path, channel, guild }, rest, undefined, notify));

  expect(posts).toEqual([]);
  expect(reads).toEqual([]);
  expect(lines).toEqual([]);
  expect(sent).toEqual([]);
  expect(() => statSync(join(home.path, "lane-thread-map.json"))).toThrow();
});

// 2026-12-11: binding cyto-mail-cancel-state ("메일" in its brief) posted "개인 일: 개인 업무 정리" into the owner's thread.
test("a sensitive lane with a valid Thread line binds to that thread and posts nothing", async () => {
  using home = mkdtempDisposableSync(join(tmpdir(), "lane-thread-"));
  lane(home.path, "cyto-mail", `Placement: none\nThread: ${old}\n\n# cytoplasm: 취소된 메일 카드\n목표: 고쳐.`);
  const { rest, posts } = fake(undefined, [{ id: old, name: "일원화", parent_id: other }]);

  const lines = await logged("log", () => provision({ home: home.path, channel, guild }, rest));

  expect(posts).toEqual([]);
  expect(lines).toEqual([`LANE_THREAD_BOUND cyto-mail ${old} via=thread-line`]);
  expect(bound(home.path, "cyto-mail")).toBe(old);
});

test("a failed lead notice keeps the new binding and logs LANE_THREAD_NOTIFY_ERROR", async () => {
  using home = mkdtempDisposableSync(join(tmpdir(), "lane-thread-"));
  lane(home.path, "job", "Thread: new\n# 새 도구\n목표: 검증해.");
  const { rest } = fake();

  const lines = await logged("error", () => provision({ home: home.path, channel, guild }, rest, undefined,
    async () => { throw new Error("send lead exited 1"); }));

  expect(lines).toEqual([`LANE_THREAD_NOTIFY_ERROR job ${id} send lead exited 1`]);
  expect(bound(home.path, "job")).toBe(id);
});

test("the entry point provisions without lead-handoff configuration", async () => {
  using home = mkdtempDisposableSync(join(tmpdir(), "lane-thread-"));
  lane(home.path, "job", "Thread: new\n# 새 도구\n목표: 검증해.");
  const { transport, posts } = fake();
  const env = { DORI_HOME: home.path, DORI_DISCORD_TOKEN: "fake", DORI_DISCORD_CHANNEL: channel, DORI_DISCORD_GUILD: guild };

  const lines = await logged("error", () => run(["check"], env, transport));

  expect(bound(home.path, "job")).toBe(id);
  expect(posts).toHaveLength(2);
  expect(lines).toHaveLength(1);
  expect(lines[0]).toStartWith(`LANE_THREAD_NOTIFY_ERROR job ${id} set DORI_HOME and DORI_UPSTREAM_CLI`);
});

test("reviewed openers keep the old path: no matching, one new thread per group", async () => {
  using home = mkdtempDisposableSync(join(tmpdir(), "lane-thread-"));
  const jobs = [{ keys: ["legacy"], name: "로컬 LLM", line: "로컬 LLM 일." }];
  const { rest, posts, reads } = fake(undefined, [{ id: old, name: "로컬 LLM" }]);

  await provision({ home: home.path, channel, guild }, rest, jobs);

  expect(posts.map(post => post.path)).toEqual([`/channels/${channel}/threads`, `/channels/${id}/messages`]);
  expect(reads).toEqual([`/channels/${channel}`]);
});

test("discovers open lane, publishes only the goal's first sentence, and leaves intake map alone on rerun", async () => {
  using home = mkdtempDisposableSync(join(tmpdir(), "lane-thread-"));
  mkdirSync(join(home.path, "lanes"));
  mkdirSync(join(home.path, "briefs"));
  const intake = join(home.path, "lane-threads.json");
  writeFileSync(intake, `{"${id}":100}`);
  for (const [key, status] of [["new-work", "working"], ["finished", "done"], ["missing", "lost"]]) {
    writeFileSync(join(home.path, "lanes", `${key}.json`), JSON.stringify({ key, status }));
  }
  writeFileSync(join(home.path, "briefs", "new-work.md"), "Thread: new\n# 새 도구\n\n## [목표]\n검증을 추가해. 이 문장은 올리지 마.\n");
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

// 2026-12-24: the Discord link in xmas-dreamworld's goal made it "personal" and its thread was named "개인 업무 정리".
test.each([
  ["the owner's words, without the link and path",
    'Thread: new\n\n[목표] 형 지시(https://discord.com/channels/1/2/3, 그림 /home/a/b.png): "웹 기반 게임을 만들어줘. 누구나 주소만 있으면 돼."\n참고.',
    "웹 기반 게임을 만들어줘.", "웹 기반 게임을 만들어줘."],
  ["the title on the Thread line", "Thread: new 크리스마스 초현실 풍경 웹 게임\n\n[목표] 게임을 만들어. 끝.",
    "크리스마스 초현실 풍경 웹 게임", "크리스마스 초현실 풍경 웹 게임 — 게임을 만들어."],
  ["the lead's title, with a confidential goal kept out", "Thread: new 연금 표 고치기\n\n[목표] 고객 이름 예시를 확인해.",
    "연금 표 고치기", undefined],
  ["a lead's title that only ends like an old fixed name", "Thread: new 4분기 회사 업무 정리\n\n목표: 표를 고쳐.",
    "4분기 회사 업무 정리", "4분기 회사 업무 정리 — 표를 고쳐."],
  ["the goal without a quoted path", "Thread: new\n목표: `/home/a/b.png` 그림을 고쳐.", "그림을 고쳐.", "그림을 고쳐."],
  ["the goal without a short home path", "Thread: new\n목표: ~/notes.md 그림을 고쳐.", "그림을 고쳐.", "그림을 고쳐."],
  ["a goal that starts with a Markdown link, up to the next section", "Thread: new\n목표:\n[문서](https://example.com/a) 그림을 고쳐.\n[제약] 회사 이름 금지.",
    "[문서] 그림을 고쳐.", "[문서] 그림을 고쳐."],
  ["the lead's title, with the goal of a confidential heading kept out", "Thread: new 표 고치기\n# 고객 계좌 정리\n목표: 홍길동 번호를 고쳐.",
    "표 고치기", undefined],
  ["the goal under a level-one goal heading", "Thread: new\n# 목표\n게임을 만들어.", "게임을 만들어.", "게임을 만들어."],
  ["the goal without a Korean link or a path after a colon", "Thread: new\n목표: https://ko.wikipedia.org/wiki/크리스마스 그림:/home/a/b.png 을 고쳐.",
    "그림: 을 고쳐.", "그림: 을 고쳐."],
  ["the goal, not the note on its marker", "Thread: new\n## 목표 (한 줄)\n게임을 만들어.", "게임을 만들어.", "게임을 만들어."],
  ["the first goal line with words", "Thread: new\n목표: https://example.com/a\n그림을 고쳐.", "그림을 고쳐.", "그림을 고쳐."],
] as const)("a new thread is named by %s", async (_case, brief, name, line) => {
  using home = mkdtempDisposableSync(join(tmpdir(), "lane-thread-"));
  lane(home.path, "job", brief);
  const { rest, posts } = fake();

  await provision({ home: home.path, channel, guild }, rest);

  expect(posts.map(entry => entry.body)).toEqual([
    { type: 11, name },
    ...(line ? [{ content: line, allowed_mentions: { parse: [] }, flags: 4 }] : []),
  ]);
});

test.each([
  ["confidential", "Thread: new\n# 비공개 연금 123456\n목표: 고객 이름 예시를 확인해."],
  ["goal labelled in a later sentence, so its", "Thread: new\n목표: 홍길동 급여표를 고쳐. 비공개."],
  ["goal labelled before the quote, so its", 'Thread: new\n목표: 비공개 지시: "홍길동 급여표를 고쳐."'],
  ["goal labelled inside a link's brackets, so its", 'Thread: new\n목표: 형 지시(비공개, https://example.com/a): "홍길동 급여표를 고쳐."'],
  ["goal labelled right after a link, so its", 'Thread: new\n목표: 형 지시(https://example.com/a,비공개): "홍길동 급여표를 고쳐."'],
  ["goal with a confidential word before its quote, so its", 'Thread: new\n목표: 고객 요청: "홍길동 급여표를 고쳐."'],
  ["goal labelled on a link-only line, so its", "Thread: new\n목표: (비공개 https://example.com/a)\n홍길동 급여표를 고쳐."],
  ["heading over a goal line that starts with a label, so its", "Thread: new\n# 홍길동 급여표\n목표:\n[비공개] 급여표를 고쳐."],
  ["goal labelled on a later line, so its", "Thread: new\n목표: 홍길동 급여표를 고쳐.\n비공개."],
  ["heading over a goal of only a labelled link, so its", "Thread: new\n# 홍길동 급여표\n목표: (비공개 https://example.com/a)"],
  ["heading over a goal with a confidential word, so its", "Thread: new\n# 홍길동 급여표\n목표: 고객 계좌를 확인해."],
  ["heading over a goal of only a confidential link, so its", "Thread: new\n# 홍길동 급여표\n목표: (고객 https://example.com/a)"],
  ["heading over a labelled goal below a line that only starts like one, so its", "Thread: new\n# 홍길동 급여표\n목표일은 12월 30일\n[목표] 비공개. 표를 고쳐."],
  ["heading over a goal marker with a label, so its", "Thread: new\n# 홍길동 급여표\n## 목표 (비공개)\n급여표를 고쳐."],
  ["goal marker with a label, so its", "Thread: new\n목표(비공개): 홍길동 급여표를 고쳐."],
  ["heading over a goal that starts with a confidential bracket, so its", "Thread: new\n# 홍길동 급여표\n목표:\n[고객 A] 계좌를 고쳐."],
  ["goal whose quoted words also stand before a confidential word, so its", 'Thread: new\n목표: 표 정리, 고객 요청: "표 정리"'],
  ["heading that starts with 목표 over a labelled goal, so its", "Thread: new\n# 목표 달성률 홍길동 급여표\n[목표] 비공개. 표를 고쳐."],
  ["heading that starts with 목표 over a labelled goal section, so its", "Thread: new\n# 목표 달성률 홍길동 급여표\n## 목표\n비공개. 표를 고쳐."],
  ["heading over a labelled goal, so its", "Thread: new\n# 홍길동 급여표\n목표: 비공개. 표를 고쳐."],
  ["missing", "Thread: new\n\n본문만 있어."],
  ["only a link", "Thread: new\n목표: https://example.com/a"],
  ["a fixed category name", "Thread: new 개인 일: 개인 업무 정리\n목표: 확인해."],
])("a %s title opens no thread and tells the lead once per brief edit", async (_case, brief) => {
  using home = mkdtempDisposableSync(join(tmpdir(), "lane-thread-"));
  const dest = { home: home.path, channel, guild };
  lane(home.path, "job", brief);
  const { rest, posts } = fake();
  const { sent, notify } = notes();

  await logged("error", () => provision(dest, rest, undefined, async () => { throw new Error("send lead exited 1"); }));
  await provision(dest, rest, undefined, notify);
  await provision(dest, rest, undefined, notify);

  expect(posts).toEqual([]);
  expect(sent).toHaveLength(1);
  expect(sent[0]).toStartWith("[REPORT] lane-threads: no thread opened for job:");

  lane(home.path, "job", "Thread: new 새 도구 만들기\n목표: 검증해.");
  await provision(dest, rest, undefined, notify);

  expect(posts[0]?.body).toEqual({ type: 11, name: "새 도구 만들기" });
  expect(bound(home.path, "job")).toBe(id);
});

test("an untitled brief names its new thread by the goal's first sentence and posts that sentence", async () => {
  using home = mkdtempDisposableSync(join(tmpdir(), "lane-thread-"));
  lane(home.path, "job", "Thread: new\nPlacement: none\n\n[목표] 검증 도구를 추가해. 이 문장은 올리지 마.");
  const { rest, posts } = fake();

  await provision({ home: home.path, channel, guild }, rest);

  expect(posts.map(entry => entry.body)).toEqual([
    { type: 11, name: "검증 도구를 추가해." },
    { content: "검증 도구를 추가해.", allowed_mentions: { parse: [] }, flags: 4 },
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
