import { expect, test } from "bun:test";
import { mkdirSync, mkdtempDisposableSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { doneName } from "../src/discord/lane-close.ts";
import { run } from "../src/discord/lane-threads.ts";

const channel = "123456789012345678";
const guild = "223456789012345678";
const owner = "923456789012345678";
const bot = "823456789012345678";
const hour = 3_600_000;

type Thread = {
  id: string; name: string; last?: string; parent?: string; patch?: number; read?: number; gone?: boolean; locked?: boolean;
};

function world(threads: Thread[], list: { status?: number } = {}) {
  const patches: { id: string; body: unknown }[] = [];
  const posts: string[] = [];
  const request = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const path = new URL(String(input)).pathname.replace("/api/v10", "");
    if (path === `/guilds/${guild}/threads/active`) {
      if (list.status) return Response.json({ retry_after: 600 }, { status: list.status });
      return Response.json({ threads: threads.filter(t => !t.gone).map(t => ({ id: t.id, name: t.name,
        parent_id: t.parent ?? channel, type: 11, thread_metadata: { archived: false, locked: t.locked ?? false } })) });
    }
    const thread = threads.find(t => path.startsWith(`/channels/${t.id}`));
    if (init?.method === "GET" && thread && path.endsWith("/messages"))
      return thread.read ? new Response(null, { status: thread.read })
        : Response.json([{ id: "1", author: { id: thread.last ?? bot } }]);
    if (init?.method === "PATCH" && thread) {
      patches.push({ id: thread.id, body: JSON.parse(String(init.body)) });
      if (thread.patch) return Response.json({ retry_after: 600 }, { status: thread.patch });
      return Response.json({});
    }
    if (init?.method === "POST") posts.push(path);
    throw new Error(`unexpected route ${init?.method} ${path}`);
  };
  return { transport: Object.assign(request, { preconnect: fetch.preconnect }), patches, posts };
}

function home(lanes: Record<string, { thread: string; status: string; doneAgo?: number; activeAgo?: number }>,
  cards: object[] = []) {
  const dir = mkdtempDisposableSync(join(tmpdir(), "lane-close-"));
  mkdirSync(join(dir.path, "lanes"));
  mkdirSync(join(dir.path, "state"));
  const map: Record<string, unknown> = {};
  for (const [key, lane] of Object.entries(lanes)) {
    map[key] = { threadId: lane.thread, name: key, createdAt: 1 };
    const log = lane.doneAgo === undefined ? [] : [{ kind: "done", at: Date.now() - lane.doneAgo, text: "closed by lead" }];
    writeFileSync(join(dir.path, "lanes", `${key}.json`), JSON.stringify({ key, status: lane.status, log,
      ...(lane.activeAgo === undefined ? {} : { lastActivityAt: Date.now() - lane.activeAgo }) }));
  }
  writeFileSync(join(dir.path, "lane-thread-map.json"), JSON.stringify(map));
  writeFileSync(join(dir.path, "state", "questions.json"), JSON.stringify({ next: 1, questions: cards }));
  return dir;
}

const env = (dir: string, keep = "") => ({ DORI_HOME: dir, DORI_DISCORD_TOKEN: "fake", DORI_DISCORD_CHANNEL: channel,
  DORI_DISCORD_GUILD: guild, DORI_DISCORD_OWNER: owner, DORI_DISCORD_STATE_DIR: join(dir, "state"),
  DORI_TOOLS_KEEP_THREADS: keep });

const a = "323456789012345671", b = "323456789012345672", c = "323456789012345673", d = "323456789012345674";

test("a thread whose lanes are all done half an hour ago is marked ✅ and archived without a post", async () => {
  using dir = home({ x: { thread: a, status: "done", doneAgo: hour }, y: { thread: a, status: "done", doneAgo: 2 * hour } });
  const w = world([{ id: a, name: "🔔 연금 승인 자료 준비" }]);
  await run(["check"], env(dir.path), w.transport);
  expect(w.patches).toEqual([{ id: a, body: { name: "✅ 연금 승인 자료 준비", archived: true } }]);
  expect(w.posts).toEqual([]);
  expect(Object.keys(JSON.parse(readFileSync(join(dir.path, "lane-thread-closed.json"), "utf8")).closed)).toEqual([a]);
  await run(["check"], env(dir.path), w.transport);
  expect(w.patches).toHaveLength(1);
});

test("done names: status marks give way to ✅, other marks stay, 100 characters at most", () => {
  expect(doneName("🔄 ⏳ ❗️ ⚠️ 일")).toBe("✅ 일");
  expect(doneName("✅ ✉️ 대관 문의")).toBe("✅ ✉️ 대관 문의");
  expect([...doneName("가".repeat(120))]).toHaveLength(100);
  expect(doneName("🔄 ")).toBe("✅");
});

test("a finished thread first seen archived is ledgered, so the owner reopening it keeps it open", async () => {
  using dir = home({ x: { thread: a, status: "done", doneAgo: hour } });
  const threads: Thread[] = [{ id: a, name: "✅ A", gone: true }];
  const w = world(threads);
  await run(["check"], env(dir.path), w.transport);
  expect(Object.keys(JSON.parse(readFileSync(join(dir.path, "lane-thread-closed.json"), "utf8")).closed)).toEqual([a]);
  threads[0]!.gone = false;
  await run(["check"], env(dir.path), w.transport);
  expect(w.patches).toEqual([]);
});

test("a locked or other-channel thread stays; a done lane with no done entry uses its last activity", async () => {
  using dir = home({ x: { thread: a, status: "done", doneAgo: hour }, y: { thread: b, status: "done", doneAgo: hour },
    z: { thread: c, status: "done", activeAgo: hour } });
  const w = world([{ id: a, name: "A", locked: true }, { id: b, name: "B", parent: "723456789012345678" }, { id: c, name: "C" }]);
  await run(["check"], env(dir.path), w.transport);
  expect(w.patches.map(p => p.id)).toEqual([c]);
});

test("a rate limit on the thread list rests the pass; a server error there or a missing owner closes nothing", async () => {
  using dir = home({ x: { thread: a, status: "done", doneAgo: hour } });
  const limited = world([{ id: a, name: "A" }], { status: 429 });
  await run(["check"], env(dir.path), limited.transport);
  expect(JSON.parse(readFileSync(join(dir.path, "lane-thread-closed.json"), "utf8")).restUntil).toBeGreaterThan(Date.now());
  writeFileSync(join(dir.path, "lane-thread-closed.json"), JSON.stringify({ closed: {} }));
  const broken = world([{ id: a, name: "A" }], { status: 503 });
  await run(["check"], env(dir.path), broken.transport);
  expect(JSON.parse(readFileSync(join(dir.path, "lane-thread-closed.json"), "utf8"))).toEqual({ closed: {} });
  const w = world([{ id: a, name: "A" }]);
  await run(["check"], { ...env(dir.path), DORI_DISCORD_OWNER: "" }, w.transport);
  expect(w.patches).toEqual([]);
  await run(["check"], env(dir.path), w.transport);
  expect(w.patches.map(p => p.id)).toEqual([a]);
});

test("a reopened ✅ thread closes again only when another of its lanes finishes, archived without a rename", async () => {
  using dir = home({ x: { thread: a, status: "done", doneAgo: 2 * hour }, y: { thread: a, status: "working" } });
  writeFileSync(join(dir.path, "lane-thread-closed.json"), JSON.stringify({ closed: { [a]: Date.now() - 3 * hour } }));
  const w = world([{ id: a, name: "✅ 로컬 LLM" }]);
  await run(["check"], env(dir.path), w.transport);
  expect(w.patches).toEqual([]);
  writeFileSync(join(dir.path, "lanes", "y.json"), JSON.stringify({ key: "y", status: "done", log: [{ kind: "done", at: Date.now() - hour }] }));
  await run(["check"], env(dir.path), w.transport);
  expect(w.patches).toEqual([{ id: a, body: { archived: true } }]);
});

test("a refused thread is not tried again, a server error ends the pass for a later run, an unreadable thread is passed over", async () => {
  using dir = home({ p: { thread: a, status: "done", doneAgo: 4 * hour }, q: { thread: b, status: "done", doneAgo: 3 * hour },
    r: { thread: c, status: "done", doneAgo: 2 * hour }, s: { thread: d, status: "done", doneAgo: hour } });
  const threads: Thread[] = [{ id: a, name: "A", read: 403 }, { id: b, name: "B", patch: 403 }, { id: c, name: "C", patch: 503 }, { id: d, name: "D" }];
  const w = world(threads);
  await run(["check"], env(dir.path), w.transport);
  expect(w.patches.map(p => p.id)).toEqual([b, c]);
  threads[2]!.patch = undefined;
  await run(["check"], env(dir.path), w.transport);
  expect(w.patches.map(p => p.id)).toEqual([b, c, c, d]);
  expect(Object.keys(JSON.parse(readFileSync(join(dir.path, "lane-thread-closed.json"), "utf8")).closed).sort()).toEqual([a, b, c, d]);
});

test("an unreadable card file, a card held by channel or a malformed keep list closes nothing", async () => {
  using dir = home({ x: { thread: a, status: "done", doneAgo: hour }, y: { thread: b, status: "done", doneAgo: hour } },
    [{ id: "Q3", status: "open", channel: a }]);
  const w = world([{ id: a, name: "A" }, { id: b, name: "B" }]);
  await run(["check"], env(dir.path, b), w.transport);
  expect(w.patches).toEqual([]);
  await run(["check"], env(dir.path, `${b} thread-c`), w.transport);
  expect(w.patches).toEqual([]);
  writeFileSync(join(dir.path, "state", "questions.json"), "{");
  await run(["check"], env(dir.path), w.transport);
  expect(w.patches).toEqual([]);
});

test("an open lane, an open card, an owner's last word, 📌, the keep list, a fresh done or a lost lane record hold the thread", async () => {
  const ids = ["323456789012345681", "323456789012345682", "323456789012345683", "323456789012345684",
    "323456789012345685", "323456789012345686", "323456789012345687"];
  using dir = home({
    open: { thread: ids[0]!, status: "waiting" }, done0: { thread: ids[0]!, status: "done", doneAgo: hour },
    carded: { thread: ids[1]!, status: "done", doneAgo: hour },
    asked: { thread: ids[2]!, status: "done", doneAgo: hour },
    pinned: { thread: ids[3]!, status: "done", doneAgo: hour },
    kept: { thread: ids[4]!, status: "done", doneAgo: hour },
    fresh: { thread: ids[5]!, status: "done", doneAgo: 60_000 },
  }, [{ id: "Q1", status: "open", thread: ids[1] }, { id: "Q2", status: "answered", thread: ids[2] }]);
  const map = JSON.parse(readFileSync(join(dir.path, "lane-thread-map.json"), "utf8"));
  map.gone = { threadId: ids[6], name: "gone", createdAt: 1 };
  writeFileSync(join(dir.path, "lane-thread-map.json"), JSON.stringify(map));
  const w = world(ids.map((id, i) => ({ id, name: i === 3 ? "📌 H3 작업 알림" : `thread ${i}`, last: i === 2 ? owner : bot })));
  await run(["check"], env(dir.path, ids[4]), w.transport);
  expect(w.patches).toEqual([]);
});

test("two closes per run, oldest finish first; a rate limit rests the pass and a reopened thread stays open", async () => {
  using dir = home({ p: { thread: a, status: "done", doneAgo: 3 * hour }, q: { thread: b, status: "done", doneAgo: 4 * hour },
    r: { thread: c, status: "done", doneAgo: 2 * hour }, s: { thread: d, status: "done", doneAgo: hour } });
  const threads: Thread[] = [{ id: a, name: "A" }, { id: b, name: "B" }, { id: c, name: "C", patch: 429 }, { id: d, name: "D" }];
  const w = world(threads);
  await run(["check"], env(dir.path), w.transport);
  expect(w.patches.map(p => p.id)).toEqual([b, a]);
  await run(["check"], env(dir.path), w.transport);
  expect(w.patches.map(p => p.id)).toEqual([b, a, c]);
  await run(["check"], env(dir.path), w.transport);
  expect(w.patches.map(p => p.id)).toEqual([b, a, c]);
  const ledger = JSON.parse(readFileSync(join(dir.path, "lane-thread-closed.json"), "utf8"));
  expect(ledger.restUntil).toBeGreaterThan(Date.now());
  writeFileSync(join(dir.path, "lane-thread-closed.json"), JSON.stringify({ closed: ledger.closed }));
  threads[2]!.patch = undefined;
  await run(["check"], env(dir.path), w.transport);
  expect(w.patches.map(p => p.id)).toEqual([b, a, c, c, d]);
});
