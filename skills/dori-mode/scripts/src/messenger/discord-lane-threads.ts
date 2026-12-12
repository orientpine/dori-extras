import { hasThread, type Registry } from "../registry.ts";

const REFRESH_MS = 5_000;
const DISCORD_PREFIX = "discord:";
const DISCORD_EPOCH_MS = 1_420_070_400_000;

export const laneHistoryStart = (openedAt: number | undefined): string =>
  openedAt === undefined ? "0" : (BigInt(Math.max(0, openedAt - DISCORD_EPOCH_MS)) << 22n).toString();

export const cacheOpenDiscordLaneThreads = (registry: Pick<Registry, "open">, now: () => number, log: (line: string) => void) => {
  let cached: ReadonlyMap<string, number> = new Map();
  let expires = -Infinity;
  let pending: Promise<ReadonlyMap<string, number>> | undefined;
  return (): Promise<ReadonlyMap<string, number>> => {
    if (now() < expires) return Promise.resolve(cached);
    pending ??= registry.open().then((lanes) => {
      // Older lane records can still use "done" rather than the current terminal status "closed".
      const open = lanes.filter(({ status }: { readonly status?: string }) => status !== "done");
      const threads = new Map<string, number>();
      for (const lane of open) {
        if (!hasThread(lane) || !lane.thread.startsWith(DISCORD_PREFIX)) continue;
        const id = lane.thread.slice(DISCORD_PREFIX.length);
        const openedAt = Date.parse(lane.openedAt);
        if (Number.isFinite(openedAt)) threads.set(id, Math.min(openedAt, threads.get(id) ?? Infinity));
      }
      return threads;
    }).catch((error: unknown) => {
      log(`DISCORD_LANE_THREADS_FAIL ${(error instanceof Error ? error.message : String(error)).slice(0, 200)}`);
      return new Map<string, number>(); // Only the original scopes apply if the registry is unavailable.
    }).then((threads) => {
      cached = threads;
      expires = now() + REFRESH_MS;
      return cached;
    }).finally(() => { pending = undefined; });
    return pending;
  };
};
