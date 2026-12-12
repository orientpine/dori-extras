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

test("Gateway dispatches the card callback while message handoff and history are still pending", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "dori-gateway-priority-"));
  using state = new DiscordState(dir.path, true);
  const config: IntakeConfig = { guild: "9", channel: "10", owner: "1", downloads: false,
    autoUnEye: false, stateDir: dir.path };
  const stop = new AbortController();
  const history = Promise.withResolvers<void>();
  const message = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<void>();
  const order: string[] = [];
  const warnings: string[] = [];
  const fake = async (input: RequestInfo | URL) => {
    if (new URL(String(input)).pathname.endsWith("/threads/active")) {
      order.push("history blocked");
      await history.promise;
      return Response.json({ threads: [] });
    }
    return Response.json([]);
  };
  const deps = {
    config, state, warn: (line: string) => { warnings.push(line); },
    rest: new DiscordRest({ token: "fake-only", shadow: true }, Object.assign(fake, { preconnect: fetch.preconnect })),
    handoff: async () => {
      order.push("handoff blocked");
      pending.resolve();
      await message.promise;
      return "QUEUED";
    },
  };
  let gateway: FakeGateway | undefined;
  const listener = listen({
    ...deps, intake: new DiscordIntake(deps), token: "fake-only", shadow: true, signal: stop.signal,
    cards: async (_ev, { callbackStatus }) => {
      order.push("card callback");
      callbackStatus?.(204);
      return true;
    },
    open: () => gateway = new FakeGateway(() => {
      gateway?.packet({ op: 0, t: "READY", s: 1, d: { user: { id: "2" } } });
      gateway?.packet({ op: 0, t: "MESSAGE_CREATE", s: 2, d: {
        id: "11", guild_id: "9", channel_id: "10", author: { id: "1" }, content: "owner message",
        timestamp: "2026-01-01T00:00:00.000Z",
      } });
    }),
  });
  try {
    await pending.promise;
    gateway?.packet({ op: 0, t: "INTERACTION_CREATE", s: 3, d: { id: "12", type: 3, token: "fake" } });
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(order).toHaveLength(3);
    expect(order.slice(0, 2).sort()).toEqual(["handoff blocked", "history blocked"]);
    expect(order[2]).toBe("card callback");
    expect(warnings).toEqual(["Discord card callback HTTP 204"]);
  } finally {
    history.resolve();
    message.resolve();
    stop.abort();
    await listener;
  }
});

test("Gateway delivers voice only from the owner webhook in an allowed channel and reacts there", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "dori-owner-hook-"));
  using state = new DiscordState(dir.path, false);
  const config = {
    guild: "9", channel: "10", owner: "1", ownerWebhook: "3", ownerWebhookChannels: ["40"],
    downloads: true, autoUnEye: true, stateDir: dir.path,
    transcribe: [process.execPath, "-e", 'console.log(await Bun.file(process.argv.at(-1)).text())'],
  };
  const stop = new AbortController();
  const rows: string[] = [];
  const requests: string[] = [];
  const warnings: string[] = [];
  const record = {
    guild_id: "9", channel_id: "40", author: { id: "3", bot: true }, webhook_id: "3",
    timestamp: "2026-01-01T00:00:00.000Z", type: 19, message_reference: { message_id: "99" },
    attachments: [{ filename: "voice.m4a", url: "https://cdn.discordapp.com/voice.m4a" }],
  };
  const fake = async (input: RequestInfo | URL, init?: RequestInit) => {
    const { pathname } = new URL(String(input));
    const request = `${init?.method} ${pathname.replace("/api/v10", "")}`;
    requests.push(request);
    switch (request) {
      case "GET /voice.m4a": return new Response("recording transcript");
      case "GET /guilds/9/threads/active": return Response.json({ threads: [] });
      case "POST /users/@me/channels": return Response.json({ id: "12", type: 1 });
      case "GET /channels/40":
      case "GET /channels/41": return Response.json({ id: pathname.split("/").at(-1), type: 0, guild_id: "9" });
      case "GET /channels/10/messages":
      case "GET /channels/12/messages":
      case "GET /channels/40/messages": return Response.json([]);
      default:
        if (request.startsWith("PUT ")) return new Response(null, { status: 204 });
        throw new Error(`unexpected HTTP request ${request}`);
    }
  };
  const deps = {
    config, state, rest: new DiscordRest({ token: "fake-only", shadow: false }, Object.assign(fake, { preconnect: fetch.preconnect })),
    handoff: async (text: string) => { rows.push(text); return "sent"; },
    warn: (event: string) => { warnings.push(event); },
  };
  await listen({
    ...deps, intake: new DiscordIntake(deps), token: "fake-only", shadow: false, signal: stop.signal,
    open: () => {
      const socket = new FakeGateway(() => {
        const gatewayMessages = [
          { ...record, id: "100" },
          { ...record, id: "101", webhook_id: "4", author: { id: "4", bot: true } },
          { ...record, id: "102", channel_id: "41" },
          { ...record, id: "103", webhook_id: undefined },
        ];
        socket.packet({ op: 0, t: "READY", s: 1, d: { user: { id: "2" } } });
        for (const [index, d] of gatewayMessages.entries())
          socket.packet({ op: 0, t: "MESSAGE_CREATE", s: index + 2, d });
        setImmediate(() => stop.abort());
      });
      return socket;
    },
  });
  expect(rows).toEqual([
    `[OWNER discord ch=40 msg=100 via=voice reply=99] recording transcript\n(files: ${join(dir.path, "files", "100", "0-voice.m4a")})`,
  ]);
  expect(requests.filter(request => request === "GET /voice.m4a" || request.startsWith("PUT "))).toEqual([
    `PUT /channels/40/messages/100/reactions/${encodeURIComponent("👀")}/@me`, "GET /voice.m4a",
  ]);
  expect(warnings).toEqual([]);
});

test("Gateway puts the eyes on an owner message at once and retries its failed handoff through a history scan", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "dori-gateway-retry-"));
  using state = new DiscordState(dir.path, false);
  const config: IntakeConfig = { guild: "9", channel: "10", owner: "1", downloads: false, autoUnEye: true, stateDir: dir.path };
  const stop = new AbortController();
  const owner = { id: "50", channel_id: "10", author: { id: "1" }, content: "owner message", timestamp: "2026-01-01T00:00:00.000Z" };
  const eyes = `PUT /channels/10/messages/50/reactions/${encodeURIComponent("👀")}/@me`;
  const delivered = Promise.withResolvers<void>();
  const requests: string[] = [];
  const warnings: string[] = [];
  const handed: string[] = [];
  const order: string[] = [];
  let failed = false;
  let scans = 0;
  const fake = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const request = `${init?.method} ${url.pathname.replace("/api/v10", "")}`;
    requests.push(request);
    if (request === eyes) {
      order.push("eyes");
      return new Response(null, { status: 204 });
    }
    switch (request) {
      case "GET /guilds/9/threads/active": return Response.json({ threads: [] });
      case "POST /users/@me/channels": return Response.json({ id: "12", type: 1 });
      case "GET /channels/12/messages": return Response.json([]);
      // The READY scan sees nothing new; only a later scan can recover the message whose handoff failed.
      case "GET /channels/10/messages": return Response.json(scans++ > 0 ? [owner] : []);
      default: throw new Error(`unexpected HTTP request ${request}`);
    }
  };
  const deps = {
    config, state, rest: new DiscordRest({ token: "fake-only", shadow: false }, Object.assign(fake, { preconnect: fetch.preconnect })),
    handoff: async (text: string) => {
      if (!failed) {
        failed = true;
        order.push("handoff failed");
        throw new Error("send lead exited 1: pane hc:t1 is gone");
      }
      order.push("handoff");
      handed.push(text);
      delivered.resolve();
      return "QUEUED";
    },
    warn: (event: string) => { warnings.push(event); },
  };
  let gateway: FakeGateway | undefined;
  const listener = listen({
    ...deps, intake: new DiscordIntake(deps), token: "fake-only", shadow: false, signal: stop.signal, retryMs: 0,
    open: () => gateway = new FakeGateway(() => {
      gateway?.packet({ op: 0, t: "READY", s: 1, d: { user: { id: "2" } } });
      gateway?.packet({ op: 0, t: "MESSAGE_CREATE", s: 2, d: { ...owner, guild_id: "9" } });
    }),
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([delivered.promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("not delivered by the retry scan")), 2_000);
    })]);
  } finally {
    clearTimeout(timer);
    stop.abort();
    await listener;
  }
  expect(handed).toEqual(["[OWNER discord ch=10 msg=50] owner message"]);
  // The eyes came before the failed handoff and were put again (idempotently) by the retry.
  expect(order).toEqual(["eyes", "handoff failed", "eyes", "handoff"]);
  expect(state.hasSeen("50")).toBe(true);
  expect(warnings).toEqual(["Discord message intake failed; history cursor not advanced, a history scan retries it"]);
});

test("A history scan that throws is retried too, so the owner's message still gets through", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "dori-gateway-rescan-"));
  using state = new DiscordState(dir.path, false);
  const laneFile = join(dir.path, "lanes.json");
  writeFileSync(laneFile, "not json");
  const config: IntakeConfig = { guild: "9", channel: "10", owner: "1", downloads: false, autoUnEye: true, stateDir: dir.path, laneFile };
  const stop = new AbortController();
  const owner = { id: "50", channel_id: "10", author: { id: "1" }, content: "owner message", timestamp: "2026-01-01T00:00:00.000Z" };
  const eyes = `PUT /channels/10/messages/50/reactions/${encodeURIComponent("👀")}/@me`;
  const delivered = Promise.withResolvers<void>();
  const warnings: string[] = [];
  const handed: string[] = [];
  const order: string[] = [];
  const fake = async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = `${init?.method} ${new URL(String(input)).pathname.replace("/api/v10", "")}`;
    if (request === eyes) {
      order.push("eyes");
      return new Response(null, { status: 204 });
    }
    switch (request) {
      case "GET /guilds/9/threads/active": return Response.json({ threads: [] });
      case "POST /users/@me/channels": return Response.json({ id: "12", type: 1 });
      case "GET /channels/12/messages": return Response.json([]);
      case "GET /channels/10/messages": return Response.json([owner]);
      default: throw new Error(`unexpected HTTP request ${request}`);
    }
  };
  const deps = {
    config, state, rest: new DiscordRest({ token: "fake-only", shadow: false }, Object.assign(fake, { preconnect: fetch.preconnect })),
    handoff: async (text: string) => {
      order.push("handoff");
      handed.push(text);
      delivered.resolve();
      return "QUEUED";
    },
    warn: (event: string) => {
      warnings.push(event);
      // The operator repairs the lane map after the first failed scan.
      if (event === "Discord backfill failed") writeFileSync(laneFile, "{}");
    },
  };
  let gateway: FakeGateway | undefined;
  const listener = listen({
    ...deps, intake: new DiscordIntake(deps), token: "fake-only", shadow: false, signal: stop.signal, retryMs: 0,
    open: () => gateway = new FakeGateway(() => gateway?.packet({ op: 0, t: "READY", s: 1, d: { user: { id: "2" } } })),
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([delivered.promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("not delivered by the retry scan")), 2_000);
    })]);
  } finally {
    clearTimeout(timer);
    stop.abort();
    await listener;
  }
  expect(handed).toEqual(["[OWNER discord ch=10 msg=50] owner message"]);
  expect(order).toEqual(["eyes", "handoff"]);
  expect(warnings).toEqual(["Discord backfill failed"]);
});

test("Gateway READY baselines new pair/watch/webhook channels and recovers only newer rows across restart, without writes", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "dori-peer-backfill-"));
  const config: IntakeConfig = {
    guild: "9", channel: "10", owner: "1", downloads: false, autoUnEye: true, stateDir: dir.path,
    pairChannel: "40", pairBots: ["4"], watchChannels: ["41"], watchBots: ["5"], watchMatch: /FAILED/,
    ownerWebhook: "3", ownerWebhookChannels: ["42"],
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
  const oldHook = { ...message("300", "42", "3", "old recording"), webhook_id: "3" };
  const hook = { ...message("301", "42", "3", "new recording"), webhook_id: "3" };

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
        case "/channels/42": return Response.json({ id: "42", type: 0, guild_id: "9" });
        case "/channels/40/messages":
          return Response.json(restart ? [pair, oldPair, message("101", "40", "4", "coordination")] : [oldPair]);
        case "/channels/41/messages":
          return Response.json(restart ? [skipped, oldWatch, alert] : [oldWatch]);
        case "/channels/42/messages":
          setImmediate(() => stop.abort());
          return Response.json(restart ? [hook, oldHook] : [oldHook]);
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
    expect(state.channels().filter(row => ["40", "41", "42"].includes(row.channel)).sort((a, b) => a.channel.localeCompare(b.channel))).toEqual([
      { channel: "40", cursor: restart ? "102" : "100" },
      { channel: "41", cursor: restart ? "204" : "201" },
      { channel: "42", cursor: restart ? "301" : "300" },
    ]);
  }
  expect(rows.filter(line => line.startsWith("[OWNER"))).toEqual([
    "[OWNER discord ch=42 msg=301 via=owner-webhook] new recording",
  ]);
  expect(rows.filter(line => line.startsWith("{")).map(line => { const { scope, id } = JSON.parse(line); return `${id} ${scope}`; }).sort()).toEqual([
    "101 pair-bot", "102 pair-bot", "203 watch", "205 mention",
  ]);
  expect(requests.filter(line => /\/4[012]\/messages/.test(line))).toEqual([
    "GET /channels/42/messages?limit=1", "GET /channels/40/messages?limit=1", "GET /channels/41/messages?limit=1",
    "GET /channels/42/messages?after=300&limit=100", "GET /channels/40/messages?after=100&limit=100",
    "GET /channels/41/messages?after=201&limit=100",
  ]);
  expect(requests.every(line => line.startsWith("GET "))).toBe(true);
});
