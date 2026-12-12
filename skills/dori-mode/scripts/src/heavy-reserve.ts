// How long a running job's --mem counts as loading when its own process tree shows almost none of it. 2026-12-11:
// kins-llm (dori heavy kins-llm --mem 78G) runs its model in a docker container, so its own process tree (the docker
// client, 14M) never showed the 78G it loaded within three minutes; three hours later its whole estimate still counted as
// coming, beside the MemAvailable it had already taken, and an 8G job waited at -58% free.
export const LOAD_WINDOW_MS = 30 * 60_000;
// past the window, a tree showing less than this share of its --mem holds its memory elsewhere (a container, a GPU driver)
const OUTSIDE_TREE_SHARE = 0.1;

// memKb: what the job said it needs; usedKb: what its process tree uses now; since: when it took its slot; claimAvailKb:
// the host's MemAvailable then less what running jobs still held for loading (absent in a slot an older dori took)
export type LoadingJob = { readonly memKb: number; readonly usedKb: number; readonly since: number; readonly claimAvailKb?: number | undefined };

// What running jobs said they need and do not use yet: each job's --mem less its process tree. Nothing is held when every
// such job recorded its baseline and, for each of them, MemAvailable fell since its claim by at least all that it and the
// jobs claimed after it said (they have loaded, wherever their memory sits). A smaller fall gives no credit: memory another
// process took meanwhile, or before a later job's claim, must not pass for a job's load (reviews of #637). A job past the loading window whose tree shows almost none of its
// estimate holds nothing either: whatever it took is in MemAvailable by then.
export const loadingReserveKb = (jobs: readonly LoadingJob[], availNowKb: number, now: number): number => {
  // since 0: the slot's claim time could not be read (heavy-slot-store.ts holders), so it may still be loading
  const held = jobs.filter((j) => j.memKb > 0 && (j.since <= 0 || now - j.since < LOAD_WINDOW_MS || j.usedKb >= j.memKb * OUTSIDE_TREE_SHARE));
  const byTree = held.reduce((a, j) => a + Math.max(0, j.memKb - j.usedKb), 0);
  // every running job claimed since k, held or not, took its share of the fall since k's claim
  const saidFrom = (k: LoadingJob) => jobs.filter((j) => j.memKb > 0 && j.since >= k.since).reduce((a, j) => a + Math.max(j.memKb, j.usedKb), 0);
  const loadedAll = held.every((k) => k.claimAvailKb !== undefined && k.claimAvailKb - availNowKb >= saidFrom(k));
  return loadedAll ? 0 : byTree;
};
