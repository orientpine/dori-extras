import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { refusals, runSocket, slackWatchOptions, startWatch } from "../../setups/discord-aoe/slack-watch.ts";

const APP = ["xapp", "1", "fake"].join("-");
const BOT = ["xoxb", "1", "fake"].join("-");

// A fake Slack that refuses one method for its first calls, then works; the waits are recorded and skipped.
const refusing = async (methods: readonly ("auth.test" | "apps.connections.open")[], error: string, times: number) => {
  const left = new Map<string, number>(methods.map((m) => [`/api/${m}`, times]));
  const server = Bun.serve({
    port: 0,
    fetch: (req, srv) => {
      const path = new URL(req.url).pathname;
      if (path === "/ws") return srv.upgrade(req) ? undefined : new Response("no", { status: 400 });
      const n = left.get(path) ?? 0;
      if (n > 0) {
        left.set(path, n - 1);
        return Response.json({ ok: false, error });
      }
      return Response.json({ ok: true, user_id: "UBOT", url: `ws://localhost:${srv.port}/ws` });
    },
    websocket: { open: (ws) => { ws.send(JSON.stringify({ type: "hello" })); }, message: () => {} },
  });
  const dir = mkdtempSync(join(tmpdir(), "slack-refused-"));
  const o = slackWatchOptions({ DORI_SLACK_APP_TOKEN: APP, DORI_SLACK_TOKEN: BOT, DORI_SLACK_API: `http://localhost:${server.port}/api` }, dir);
  const waits: number[] = [];
  const stop = { stopped: false };
  const ready = Promise.withResolvers<void>();
  const done = startWatch(o, (line) => { if (line === "SLACK_WATCH_READY") ready.resolve(); }, stop, 30_000, 3000, async (ms) => { waits.push(ms); });
  await ready.promise;
  stop.stopped = true;
  server.stop(true);
  await done;
  const rows = readFileSync(o.inbox, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { kind: string; content: string });
  rmSync(dir, { recursive: true, force: true });
  return { waits, rows };
};

test.each(["auth.test", "apps.connections.open"] as const)("tokens Slack refuses at %s are tried slowly, told once, and work again by themselves", async (method) => {
  const { waits, rows } = await refusing([method], "token_revoked", 5);
  expect(waits.slice(0, 5)).toEqual([5, 10, 20, 40, 60].map((min) => min * 60_000));
  expect(rows).toEqual([expect.objectContaining({ kind: "slack-refused", content: expect.stringContaining("token_revoked") })]);
});

test("an app token refused after the bot token recovered is a new problem: told again, from the first wait", async () => {
  const { waits, rows } = await refusing(["auth.test", "apps.connections.open"], "invalid_auth", 2);
  expect(waits.slice(0, 4)).toEqual([5, 10, 5, 10].map((min) => min * 60_000));
  expect(rows.map((r) => r.kind)).toEqual(["slack-refused", "slack-refused"]);
});

test("an outage is no refusal, and a refusal after a working connection is told again", () => {
  const told: string[] = [];
  const refused = refusals((note) => { told.push(note); });
  expect(refused.wait(new Error("slack auth.test: 503"))).toBeUndefined();
  expect(refused.wait(new Error("slack auth.test: ratelimited"))).toBeUndefined();
  refused.wait(new Error("slack auth.test: invalid_auth"));
  refused.over();
  expect(refused.wait(new Error("slack auth.test: invalid_auth"))).toBe(5 * 60_000);
  expect(told).toHaveLength(2);
});

test("connections that end before Slack's hello back off to 60 s instead of a new one every second", async () => {
  const waits: number[] = [];
  const stop = { stopped: false };
  await runSocket({
    connect: async () => "wss://fake",
    open: (_url, on) => { queueMicrotask(() => on.close()); return { send: () => {}, close: () => {}, ping: () => {} }; },
    handle: async () => {}, log: () => {}, pingMs: 30_000,
    sleep: async (ms) => { if (waits.push(ms) === 8) stop.stopped = true; },
  }, stop);
  expect(waits).toEqual([1, 2, 4, 8, 16, 32, 60, 60].map((s) => s * 1000));
});
