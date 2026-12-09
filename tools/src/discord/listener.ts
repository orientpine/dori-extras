import { cardFailure, handleInteraction } from "../cards/index.ts";
import type { Handoff } from "../inbox/contract.ts";
import { runGateway } from "./gateway.ts";
import { backfill } from "./history.ts";

type ListenerOptions = Omit<Parameters<typeof runGateway>[0], "dispatch"> &
  Parameters<typeof backfill>[0] & {
    readonly handoff: Handoff;
    readonly shadow: boolean;
    readonly cards?: typeof handleInteraction;
  };

export async function listen(options: ListenerOptions): Promise<void> {
  const { intake, config, handoff, shadow, warn, cards = handleInteraction } = options;
  let scan = Promise.resolve();
  const outstanding = new Set<Promise<void>>();
  const track = (work: Promise<unknown>, onError: string): Promise<void> => {
    const task = work.then(() => {}, () => warn(onError)).finally(() => outstanding.delete(task));
    outstanding.add(task);
    return task;
  };
  try {
    await runGateway({
      ...options,
      dispatch(event) {
        switch (event.t) {
          case "READY":
            intake.ready(event.d.user.id);
            scan = track(scan.then(() => backfill(options)), "Discord backfill failed");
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
            track(intake.receive(event.d, "gateway"), "Discord message intake failed; history cursor not advanced");
            break;
          case "INTERACTION_CREATE":
            track(Promise.resolve().then(() => cards(event.d, {
              handoff, shadow, owner: config.owner,
              callbackStatus: status => warn(`Discord card callback HTTP ${status}`),
            })).catch((error: unknown) => warn(`Discord card handling failed: ${cardFailure(error)}`)),
            "Discord card failure logging failed");
            break;
        }
      },
    });
  } finally {
    await Promise.all(outstanding);
  }
}
