import { expect, test } from "bun:test";
import { DiscordReconnect } from "../../skills/dori-mode/scripts/src/messenger/discord-reconnect.ts";
import { runGateway } from "../src/discord/gateway.ts";

test("a refused token keeps the intake up: it is told once, waits longer each time, and connects by itself once Discord accepts", async () => {
  // A fake Discord gateway: HELLO, then close 4004 for the first three identifies and READY after that.
  let identifies = 0;
  using server = Bun.serve({
    port: 0,
    fetch: (req, srv) => (srv.upgrade(req) ? undefined : new Response("no", { status: 400 })),
    websocket: {
      open(ws) { ws.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 60_000 } })); },
      message(ws, data) {
        if (JSON.parse(String(data)).op !== 2) return;
        if (++identifies <= 3) ws.close(4004, "Authentication failed.");
        else ws.send(JSON.stringify({ op: 0, s: 1, t: "READY", d: { user: { id: "2" } } }));
      },
    },
  });
  const rules = new DiscordReconnect(Date.now);
  const waits: number[] = [];
  const notes: string[] = [];
  const stop = new AbortController();
  await runGateway({
    token: "fake-only", signal: stop.signal,
    open: () => new WebSocket(`ws://127.0.0.1:${server.port}`),
    refused: note => notes.push(note),
    // the real rules, with their waits recorded and skipped
    reconnect: {
      identified: () => rules.identified(), ready: () => rules.ready(),
      closed: code => {
        const next = rules.closed(code);
        waits.push(next.waitMs);
        return { ...next, waitMs: 0 };
      },
    },
    dispatch: event => { if (event.t === "READY") stop.abort(); },
  });
  expect(identifies).toBe(4);
  expect(waits).toEqual([5, 10, 20].map(min => min * 60_000));
  expect(notes).toEqual([expect.stringContaining("DORI_DISCORD_TOKEN")]);
});
