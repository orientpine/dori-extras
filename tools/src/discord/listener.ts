import { cardFailure, handleInteraction } from "../cards/index.ts";
import type { Settle } from "../cards/settle.ts";
import type { Handoff } from "../inbox/contract.ts";
import { runGateway } from "./gateway.ts";
import { backfill } from "./history.ts";

type ListenerOptions = Omit<Parameters<typeof runGateway>[0], "dispatch" | "refused"> &
  Parameters<typeof backfill>[0] & {
    readonly handoff: Handoff;
    readonly shadow: boolean;
    readonly settle?: Settle;
    readonly cards?: typeof handleInteraction;
    /** First wait before a history scan retries a failed handoff; doubles per incomplete scan up to 5 minutes. */
    readonly retryMs?: number;
  };

const RETRY_MAX_MS = 300_000;

export async function listen(options: ListenerOptions): Promise<void> {
  const { intake, config, handoff, shadow, settle, warn, cards = handleInteraction, retryMs = 30_000 } = options;
  let scan = Promise.resolve();
  const outstanding = new Set<Promise<void>>();
  const track = (work: Promise<unknown>, onError: string): Promise<void> => {
    const task = work.then(() => {}, () => warn(onError)).finally(() => outstanding.delete(task));
    outstanding.add(task);
    return task;
  };
  // A failed handoff leaves the message unseen and its cursor behind, so a history scan delivers it (and puts the
  // eyes on it) once the lead is reachable again; without this only the next gateway reconnect would.
  let stopped = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let delay = retryMs;
  const rescan = (): void => {
    if (stopped || options.signal.aborted || retry !== undefined) return;
    retry = setTimeout(() => {
      retry = undefined;
      runScan("Discord retry scan failed");
    }, delay);
  };
  const backoff = (): void => {
    delay = Math.min(delay * 2, Math.max(retryMs, RETRY_MAX_MS));
    rescan();
  };
  const runScan = (onError: string): void => {
    scan = track(scan.then(() => {
      // This scan covers what a pending retry would; a handoff failing from here on schedules a fresh one.
      clearTimeout(retry);
      retry = undefined;
      return backfill(options);
    }).then(complete => {
      if (complete) delay = retryMs;
      else backoff();
    }, (error: unknown) => {
      backoff();
      throw error;
    }), onError);
  };
  // A refusal is told once, but a lead that cannot be reached right then must still hear it: tried again until it is
  // handed over or a connection works.
  let untold: string | undefined;
  let telling: ReturnType<typeof setTimeout> | undefined;
  const tellRefused = (wait: number): void => {
    clearTimeout(telling);
    const note = untold;
    if (note === undefined || stopped) return;
    track(handoff(`[REPORT] discord listener: ${note}`, "discord").then(() => {
      if (untold === note) untold = undefined;
    }, (error: unknown) => {
      if (!stopped) telling = setTimeout(() => tellRefused(Math.min(wait * 2, Math.max(retryMs, RETRY_MAX_MS))), wait);
      throw error;
    }), "Discord refusal notice failed; tried again");
  };
  try {
    await runGateway({
      ...options,
      refused(note) {
        warn(note);
        untold = note;
        tellRefused(retryMs);
      },
      dispatch(event) {
        switch (event.t) {
          case "READY":
            intake.ready(event.d.user.id);
            untold = undefined;
            runScan("Discord backfill failed");
            if (!shadow) track(intake.reconcilePairEyes(), "Discord pair eyes cleanup failed");
            break;
          case "GUILD_CREATE":
            if (event.d.id === config.guild) {
              for (const thread of event.d.threads ?? []) intake.remember({ ...thread, guild_id: config.guild });
            }
            break;
          case "THREAD_CREATE":
          case "THREAD_UPDATE":
            intake.remember(event.d);
            break;
          case "MESSAGE_CREATE":
            track(intake.receive(event.d, "gateway").catch((error: unknown) => {
              rescan();
              throw error;
            }), "Discord message intake failed; history cursor not advanced, a history scan retries it");
            break;
          case "INTERACTION_CREATE":
            track(Promise.resolve().then(() => cards(event.d, {
              handoff, shadow, settle, owner: config.owner, signal: options.signal,
              callbackStatus: status => warn(`Discord card callback HTTP ${status}`),
            })).catch((error: unknown) => warn(`Discord card handling failed: ${cardFailure(error)}`)),
            "Discord card failure logging failed");
            break;
        }
      },
    });
  } finally {
    stopped = true;
    clearTimeout(retry);
    clearTimeout(telling);
    await Promise.all(outstanding);
  }
}
