import { expect, test } from "bun:test";
import { mkdtempDisposableSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listen } from "../src/discord/listener.ts";
import { DiscordIntake } from "../src/discord/message.ts";
import type { IntakeConfig } from "../src/discord/message.ts";
import { DiscordRest } from "../src/discord/rest.ts";
import { DiscordState } from "../src/discord/state.ts";

class FakeGateway extends EventTarget {
  readonly operations: number[] = [];
  constructor(onIdentify: () => void) {
    super();
    this.addEventListener("identify", onIdentify);
    queueMicrotask(() => this.packet({ op: 10, d: { heartbeat_interval: 60_000 } }));
  }
  packet(data: unknown): void {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(data) }));
  }
  send(data: string): void {
    const packet = JSON.parse(data);
    this.operations.push(packet.op);
    if (packet.op === 2) this.dispatchEvent(new Event("identify"));
    if (packet.op === 1) this.packet({ op: 11 });
  }
  close(code = 1000): void {
    this.dispatchEvent(new CloseEvent("close", { code }));
  }
}

test("Gateway READY scans saved cursors and lane floors, forwards interactions, and blocks shadow writes", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "dori-gateway-"));
  const laneFile = join(dir.path, "lanes.json");
  const openedAt = 1_420_070_401_000;
  const laneFloor = "4194304000";
  writeFileSync(laneFile, JSON.stringify({ "12": openedAt }));
  const config: IntakeConfig = {
    guild: "9", channel: "10", owner: "1", downloads: false,
    autoUnEye: true, stateDir: dir.path, laneFile,
  };
  const requests: string[] = [];
  const texts: string[] = [];
  const interactions: string[] = [];
  const sockets: FakeGateway[] = [];
  const handoff = async (text: string) => { texts.push(text); return "SHADOW"; };
  const message = (id: string, channel_id: string) => ({
    id, channel_id, author: { id: "1" }, content: "recovered", timestamp: new Date(openedAt + 1).toISOString(),
  });

  for (const restart of [false, true]) {
    using state = new DiscordState(dir.path, true);
    const stop = new AbortController();
    const fake = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const path = url.pathname.replace("/api/v10", "");
      requests.push(`${init?.method} ${path}${url.search}`);
      if (path === "/guilds/9/threads/active") return Response.json({ threads: [
        { id: "11", type: 11, parent_id: "10", guild_id: "9" },
      ] });
      if (path === "/channels/12") return Response.json({ id: "12", type: 11, parent_id: "14", guild_id: "9" });
      if (path === "/channels/12/messages") {
        stop.abort();
        return Response.json(restart ? [] : [message("4194304001", "12")]);
      }
      if (path === "/channels/11/messages") return Response.json([]);
      if (path === "/channels/10/messages") return Response.json(restart ? [message("22", "10")] : [message("21", "10"), message("20", "10")]);
      throw new Error("unexpected HTTP request");
    };
    const rest = new DiscordRest({ token: "fake-only", shadow: true }, Object.assign(fake, { preconnect: fetch.preconnect }));
    const warn = (event: string) => { throw new Error(event); };
    const intake = new DiscordIntake({ config, state, rest, handoff, warn });
    await listen({
      config, state, rest, handoff, warn, intake, token: "fake-only", shadow: true, signal: stop.signal,
      cards: async (interaction, deps) => {
        if (deps.shadow && deps.owner === "1") interactions.push(interaction.id);
        return false;
      },
      open: () => {
        const gateway = new FakeGateway(() => {
          gateway.packet({ op: 0, t: "READY", s: 1, d: { user: { id: "2" } } });
          gateway.packet({ op: 1 });
          gateway.packet({ op: 0, t: "INTERACTION_CREATE", s: 2, d: { id: restart ? "31" : "30", type: 2, token: "fake" } });
          if (!restart) gateway.packet({ op: 0, t: "MESSAGE_CREATE", s: 3, d: { ...message("60", "10"), guild_id: "9" } });
        });
        sockets.push(gateway);
        return gateway;
      },
    });
  }

  expect(sockets.map(socket => socket.operations)).toEqual([[2, 1], [2, 1]]);
  expect(interactions).toEqual(["30", "31"]);
  expect(texts).toEqual([
    "[OWNER discord ch=10 msg=60] recovered",
    "[OWNER discord ch=10 msg=20] recovered",
    "[OWNER discord ch=10 msg=21] recovered",
    "[OWNER discord ch=14 thread=12 msg=4194304001] recovered",
    "[OWNER discord ch=10 msg=22] recovered",
  ]);
  expect(requests.filter(request => request.includes("/messages?"))).toEqual([
    "GET /channels/10/messages?after=0&limit=100",
    "GET /channels/11/messages?after=0&limit=100",
    `GET /channels/12/messages?after=${laneFloor}&limit=100`,
    "GET /channels/10/messages?after=21&limit=100",
    "GET /channels/11/messages?after=0&limit=100",
    "GET /channels/12/messages?after=4194304001&limit=100",
  ]);
  expect([...new Set(requests.map(request => request.split(" ")[0]))]).toEqual(["GET"]);
});

test("Gateway READY baselines new pair/watch channels and recovers only newer rows across restart, without writes", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "dori-peer-backfill-"));
  const config: IntakeConfig = {
    guild: "9", channel: "10", owner: "1", downloads: false, autoUnEye: true, stateDir: dir.path,
    pairChannel: "40", pairBots: ["4"], watchChannels: ["41"], watchBots: ["5"], watchMatch: /FAILED/,
  };
  const rows: string[] = [];
  const requests: string[] = [];
  const handoff = async (text: string) => { rows.push(text); return "SHADOW"; };
  const message = (id: string, channel_id: string, author: string, content: string) => ({
    id, channel_id, author: { id: author, bot: author !== "1" }, content, timestamp: "2026-01-01T00:00:00.000Z",
  });
  const oldPair = message("100", "40", "4", "old coordination");
  const pair = message("102", "40", "4", "ZzangDori, polish this");
  const oldWatch = message("201", "41", "5", "old FAILED");
  const alert = message("203", "41", "5", "new FAILED");
  const skipped = message("204", "41", "5", "healthy");

  for (const restart of [false, true]) {
    using state = new DiscordState(dir.path, true);
    const stop = new AbortController();
    const fake = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const path = url.pathname.replace("/api/v10", "");
      requests.push(`${init?.method} ${path}${url.search}`);
      switch (path) {
        case "/guilds/9/threads/active": return Response.json({ threads: [] });
        case "/channels/10/messages": return Response.json([]);
        case "/channels/40": return Response.json({ id: "40", type: 0, guild_id: "9" });
        case "/channels/41": return Response.json({ id: "41", type: 0, guild_id: "9" });
        case "/channels/40/messages":
          return Response.json(restart ? [pair, oldPair, message("101", "40", "4", "coordination")] : [oldPair]);
        case "/channels/41/messages":
          setImmediate(() => stop.abort());
          return Response.json(restart ? [skipped, oldWatch, alert] : [oldWatch]);
        default: throw new Error(`unexpected HTTP request ${path}`);
      }
    };
    const rest = new DiscordRest({ token: "fake-only", shadow: true }, Object.assign(fake, { preconnect: fetch.preconnect }));
    const warn = (event: string) => { throw new Error(event); };
    const deps = { config, state, rest, handoff, warn };
    await listen({
      ...deps, intake: new DiscordIntake(deps), token: "fake-only", shadow: true, signal: stop.signal,
      open: () => {
        const gateway = new FakeGateway(() => {
          gateway.packet({ op: 0, t: "READY", s: 1, d: { user: { id: "2" } } });
          if (restart) {
            gateway.packet({ op: 0, t: "MESSAGE_CREATE", s: 2, d: { ...pair, guild_id: "9" } });
            gateway.packet({ op: 0, t: "MESSAGE_CREATE", s: 3, d: { ...message("205", "41", "1", "ordinary owner post"),
              guild_id: "9", mentions: [{ id: "2" }] } });
          } else {
            // Enroll an already-live delivery in seen without jumping the first history baseline.
            gateway.packet({ op: 0, t: "MESSAGE_CREATE", s: 2, d: { ...pair, guild_id: "9" } });
          }
        });
        return gateway;
      },
    });
    expect(state.channels().filter(row => ["40", "41"].includes(row.channel)).sort((a, b) => a.channel.localeCompare(b.channel))).toEqual([
      { channel: "40", cursor: restart ? "102" : "100" },
      { channel: "41", cursor: restart ? "204" : "201" },
    ]);
  }
  expect(rows.map(line => { const { scope, id } = JSON.parse(line); return `${id} ${scope}`; }).sort()).toEqual([
    "101 pair-bot", "102 pair-bot", "203 watch", "205 mention",
  ]);
  expect(requests.filter(line => /\/4[01]\/messages/.test(line))).toEqual([
    "GET /channels/40/messages?limit=1", "GET /channels/41/messages?limit=1",
    "GET /channels/40/messages?after=100&limit=100", "GET /channels/41/messages?after=201&limit=100",
  ]);
  expect(requests.every(line => line.startsWith("GET "))).toBe(true);
});
