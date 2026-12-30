import { expect, test } from "bun:test";
import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DiscordReconnect } from "../../skills/dori-mode/scripts/src/messenger/discord-reconnect.ts";
import { runGateway } from "../src/discord/gateway.ts";
import { listen } from "../src/discord/listener.ts";
import { DiscordIntake } from "../src/discord/message.ts";
import type { IntakeConfig } from "../src/discord/message.ts";
import { DiscordRest } from "../src/discord/rest.ts";
import { DiscordState } from "../src/discord/state.ts";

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

/** A socket that says HELLO and closes with `code` at the identify, after READY when `ready`. */
class ClosingGateway extends EventTarget {
  constructor(private readonly code: number, private readonly ready: boolean) {
    super();
    queueMicrotask(() => this.packet({ op: 10, d: { heartbeat_interval: 60_000 } }));
  }
  private packet(data: unknown): void { this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(data) })); }
  send(data: string): void {
    if (JSON.parse(data).op !== 2) return;
    if (this.ready) this.packet({ op: 0, s: 1, t: "READY", d: { user: { id: "2" } } });
    this.close(this.code);
  }
  close(code = 1000): void { this.dispatchEvent(new CloseEvent("close", { code })); }
}

test("the intake counts its own identifies: the 20th drop within an hour waits 5 minutes", async () => {
  const rules = new DiscordReconnect(() => 0);
  const waits: number[] = [];
  const stop = new AbortController();
  await runGateway({
    token: "fake-only", signal: stop.signal, dispatch: () => {}, open: () => new ClosingGateway(4000, true),
    reconnect: {
      identified: () => rules.identified(), ready: () => rules.ready(),
      closed: code => {
        const next = rules.closed(code);
        if (waits.push(next.waitMs) === 20) stop.abort();
        return { ...next, waitMs: 0 };
      },
    },
  });
  expect(waits.slice(-2)).toEqual([1000, 5 * 60_000]);
});

test("a refusal the lead could not be told is told again until it arrives, then no more", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "dori-gateway-refused-"));
  using state = new DiscordState(dir.path, true);
  const config: IntakeConfig = { guild: "9", channel: "10", owner: "1", downloads: false, autoUnEye: true, stateDir: dir.path };
  const stop = new AbortController();
  const told: string[] = [];
  let tries = 0;
  const deps = {
    config, state, rest: new DiscordRest({ token: "fake-only", shadow: true }), warn: () => {},
    handoff: async (text: string) => {
      if (++tries < 3) throw new Error("the lead cannot be reached");
      told.push(text);
      setImmediate(() => stop.abort());
      return "QUEUED";
    },
  };
  await listen({
    ...deps, intake: new DiscordIntake(deps), token: "fake-only", shadow: true, signal: stop.signal, retryMs: 0,
    open: () => new ClosingGateway(4004, false),
  });
  expect(tries).toBe(3);
  expect(told).toEqual([expect.stringContaining("DORI_DISCORD_TOKEN")]);
});
