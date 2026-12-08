import { expect, test } from "bun:test";
import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backfill } from "../src/discord/history.ts";
import { DiscordRest } from "../src/discord/rest.ts";
import { DiscordState } from "../src/discord/state.ts";
import type { DiscordIntake, IntakeConfig } from "../src/discord/message.ts";

const hanging = (calls: string[]) =>
  Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push(new URL(String(input)).pathname);
    return new Promise<Response>((_, reject) => {
      if (init?.signal?.aborted) return reject(init.signal.reason);
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
    });
  }, { preconnect: fetch.preconnect });

test("stopping cancels an in-flight request at once instead of waiting for its timeout", async () => {
  const stop = new AbortController();
  const rest = new DiscordRest({ token: "fake-only", shadow: true, signal: stop.signal }, hanging([]));
  const pending = rest.get("/channels/10/messages");
  const started = performance.now();
  stop.abort();
  await expect(pending).rejects.toBeDefined();
  expect(performance.now() - started).toBeLessThan(1_000);
});

test("a stopped intake scans no channel history", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "dori-stop-"));
  const stop = new AbortController();
  stop.abort();
  const calls: string[] = [];
  const rest = new DiscordRest({ token: "fake-only", shadow: true, signal: stop.signal }, hanging(calls));
  using state = new DiscordState(dir.path, true);
  const config = { guild: "9", channel: "10", owner: "1", downloads: false, autoUnEye: false, stateDir: dir.path, laneFile: join(dir.path, "lanes.json") } as IntakeConfig;
  const intake = { remember: () => {}, channel: async () => undefined, receive: async () => {} } as unknown as DiscordIntake;
  await backfill({ config, rest, state, intake, warn: () => {} });
  expect(calls.filter(path => path.includes("/messages"))).toEqual([]);
});
