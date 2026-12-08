import { expect, test } from "bun:test";
import { mkdtempDisposableSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { shadowHandoff } from "../src/inbox/contract.ts";
import { DiscordIntake } from "../src/discord/message.ts";
import type { DiscordMessage, IntakeConfig } from "../src/discord/message.ts";
import { DiscordRest } from "../src/discord/rest.ts";
import { DiscordState } from "../src/discord/state.ts";

const owner = { id: "1" };
const bot = { id: "2", bot: true };
const openedAt = Date.UTC(2026, 0, 1);
const message = (id: string, extra: Partial<DiscordMessage> = {}): DiscordMessage => ({
  id, channel_id: "10", guild_id: "9", author: owner, content: "hello",
  timestamp: new Date(openedAt).toISOString(), ...extra,
});

function fixture(dir: string, options: Partial<IntakeConfig> & { shadow?: boolean } = {}) {
  const laneFile = join(dir, "lanes.json");
  writeFileSync(laneFile, JSON.stringify({ "12": openedAt, "11": openedAt + 1000 }));
  const config: IntakeConfig = {
    guild: "9", channel: "10", owner: owner.id, ownerWebhook: "3",
    downloads: true, autoUnEye: true, stateDir: dir, laneFile, ...options,
  };
  const shadow = options.shadow ?? true;
  const requests: { method: string; url: URL; auth: string | null }[] = [];
  const channels: Record<string, unknown> = {
    "11": { id: "11", type: 11, guild_id: "9", parent_id: "10" },
    "12": { id: "12", type: 12, guild_id: "9", parent_id: "14" },
    "13": { id: "13", type: 1 },
    "14": { id: "14", type: 0, guild_id: "9", parent_id: "10" },
  };
  const fake = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    requests.push({ method, url, auth: new Headers(init?.headers).get("Authorization") });
    if (method === "PUT" || method === "DELETE") return new Response(null, { status: 204 });
    if (url.hostname === "cdn.discordapp.com") return new Response("downloaded-bytes");
    const id = url.pathname.match(/^\/api\/v10\/channels\/(\d+)$/)?.[1];
    if (id && channels[id]) return Response.json(channels[id]);
    throw new Error(`Unexpected fake request ${method} ${url.pathname}`);
  };
  const output = join(dir, "output.jsonl");
  const handoff = shadowHandoff(output, () => 42);
  const rest = new DiscordRest({ token: "fake-only", shadow }, Object.assign(fake, { preconnect: fetch.preconnect }));
  const state = new DiscordState(dir, shadow);
  const intake = new DiscordIntake({ state, config, rest, handoff, warn: event => { throw new Error(event); } });
  intake.ready(bot.id);
  return {
    intake, state, requests,
    texts: (): string[] => readFileSync(output, "utf8").trim().split("\n").map(line => JSON.parse(line).text),
  };
}

test.each([
  ["owner channel", message("20"), "[OWNER discord ch=10 msg=20] hello"],
  ["other user", message("20", { author: { id: "4" } }), undefined],
  ["bot claiming owner ID", message("20", { author: { id: owner.id, bot: true } }), undefined],
  ["own-channel thread, regardless of lane open time", message("20", { channel_id: "11" }), "[OWNER discord ch=10 thread=11 msg=20] hello"],
  ["REST DM", message("20", { channel_id: "13", guild_id: undefined }), "[OWNER discord ch=13 msg=20] hello"],
  ["mention in another channel", message("20", { channel_id: "14", mentions: [bot] }), "[OWNER discord ch=14 msg=20] hello"],
  ["reply calling the bot", message("20", { channel_id: "14", type: 19, referenced_message: { author: bot }, message_reference: { message_id: "19" } }), "[OWNER discord ch=14 msg=20 reply=19] hello"],
  ["ordinary channel with a parent, no mention", message("20", { channel_id: "14" }), undefined],
  ["registered owner webhook", message("20", { author: { id: "3", bot: true }, webhook_id: "3" }), "[OWNER discord ch=10 msg=20 via=owner-webhook] hello"],
  ["unregistered webhook", message("20", { webhook_id: "4" }), undefined],
  ["mention from another guild", message("20", { guild_id: "8", mentions: [bot] }), undefined],
] as const)("routes %s", async (_name, input, expected) => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "dori-discord-"));
  const f = fixture(dir.path);
  using state = f.state;
  await f.intake.receive(message("19"), "rest");
  await f.intake.receive(input, "rest");
  expect(f.texts().slice(1)).toEqual(expected ? [expected] : []);
});

test("lane openedAt rejects older messages even if they mention the bot", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "dori-discord-"));
  const f = fixture(dir.path);
  using state = f.state;
  await f.intake.receive(message("20", {
    channel_id: "12", timestamp: new Date(openedAt - 1).toISOString(), mentions: [bot],
  }), "rest");
  await f.intake.receive(message("21", { channel_id: "12" }), "rest");
  await f.intake.receive(message("22", { channel_id: "12", timestamp: new Date(openedAt + 1).toISOString() }), "rest");
  expect(f.texts()).toEqual([
    "[OWNER discord ch=14 thread=12 msg=21] hello",
    "[OWNER discord ch=14 thread=12 msg=22] hello",
  ]);
});

test("seen IDs survive a closed and reopened state database", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "dori-discord-"));
  {
    const first = fixture(dir.path);
    using state = first.state;
    await first.intake.receive(message("20"), "rest");
  }
  const resumed = fixture(dir.path);
  using state = resumed.state;
  await resumed.intake.receive(message("20", { content: "duplicate" }), "gateway");
  await resumed.intake.receive(message("21"), "gateway");
  expect(resumed.texts()).toEqual(["[OWNER discord ch=10 msg=20] hello", "[OWNER discord ch=10 msg=21] hello"]);
});

test("shadow transport sees only GETs, never eyes", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "dori-discord-"));
  const f = fixture(dir.path);
  using state = f.state;
  await f.intake.receive(message("20", { channel_id: "11" }), "gateway");
  await f.intake.receive(message("21", { channel_id: "11", author: bot }), "gateway");
  expect(f.requests.map(req => req.method)).toEqual(["GET"]);
  expect(f.requests.some(req => req.url.pathname.includes("/reactions/"))).toBe(false);
});

test.each([
  [true, ["PUT", "DELETE"]],
  [false, ["PUT"]],
] as const)("honors live auto-uneye=%s after a local bot reply", async (autoUnEye, methods) => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "dori-discord-"));
  const f = fixture(dir.path, { shadow: false, autoUnEye });
  using state = f.state;
  await f.intake.receive(message("20"), "gateway");
  await f.intake.receive(message("21", { author: { id: "4", bot: true } }), "gateway");
  await f.intake.receive(message("22", { author: bot, channel_id: "14" }), "gateway");
  await f.intake.receive(message("23", { author: bot }), "gateway");
  expect(f.requests.map(req => req.method)).toEqual([...methods]);
  expect(f.requests.every(req => req.url.pathname.endsWith("/20/reactions/%F0%9F%91%80/@me"))).toBe(true);
  expect(f.texts()).toEqual(["[OWNER discord ch=10 msg=20] hello"]);
});

test.each([
  ["photo.png", 0, undefined, "hello"],
  ["voice.bin", 1 << 13, undefined, "transcript: downloaded-bytes"],
  ["recording.m4a", 0, "video/mp4", "transcript: downloaded-bytes"],
] as const)("downloads and lists %s, transcribing audio", async (filename, flags, content_type, text) => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "dori-discord-"));
  const f = fixture(dir.path, {
    transcribe: [process.execPath, "-e", 'console.log("transcript: " + await Bun.file(process.argv.at(-1)).text())'],
  });
  using state = f.state;
  await f.intake.receive(message("20", {
    flags, attachments: [{ filename, url: `https://cdn.discordapp.com/attachments/10/99/${filename}`, content_type }],
  }), "rest");
  const file = join(dir.path, "files", "20", `0-${filename}`);
  expect(readFileSync(file, "utf8")).toBe("downloaded-bytes");
  expect(f.texts()).toEqual([`[OWNER discord ch=10 msg=20${text === "hello" ? "" : " via=voice"}] ${text}\n(files: ${file})`]);
  expect(f.requests.map(req => [req.method, req.auth])).toEqual([["GET", null]]);
});

test("replay CLI requires shadow and writes the contract queue offline", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "dori-discord-"));
  const input = join(dir.path, "fixture.jsonl");
  const output = join(dir.path, "queue.jsonl");
  writeFileSync(input, JSON.stringify(message("20", {
    guild_id: undefined,
    attachments: [{ filename: "photo.png", url: "https://cdn.discordapp.com/attachments/10/99/photo.png" }],
  })) + "\n");
  const args = [process.execPath, "--no-env-file", "src/discord/main.ts", "replay", input];
  const env = {
    PATH: process.env.PATH, DORI_DISCORD_GUILD: "9", DORI_DISCORD_CHANNEL: "10",
    DORI_DISCORD_OWNER: "1", DORI_TOOLS_STATE: dir.path,
  };
  const refused = Bun.spawn(args, { env, stderr: "pipe", stdin: "ignore" });
  expect(await new Response(refused.stderr).text()).toContain("replay requires DORI_TOOLS_SHADOW");
  expect(await refused.exited).toBe(1);
  const result = Bun.spawn(args, { env: { ...env, DORI_TOOLS_SHADOW: output }, stderr: "pipe", stdin: "ignore" });
  expect(await new Response(result.stderr).text()).toBe("");
  expect(await result.exited).toBe(0);
  expect(JSON.parse(readFileSync(output, "utf8"))).toEqual({
    at: expect.any(Number), from: "discord", text: "[OWNER discord ch=10 msg=20] hello\n(files: undownloaded:photo.png)",
  });
});

test("a voice note that is not downloaded is still named", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "dori-discord-"));
  const f = fixture(dir.path, { downloads: false });
  using state = f.state;
  await f.intake.receive(message("20", {
    content: "", flags: 1 << 13,
    attachments: [{ filename: "voice message.ogg", url: "https://cdn.discordapp.com/attachments/10/99/v.ogg", content_type: "audio/ogg" }],
  }), "rest");
  expect(f.texts()).toEqual(["[OWNER discord ch=10 msg=20] \n(files: undownloaded:voice_message.ogg)"]);
  expect(f.requests).toEqual([]);
});
