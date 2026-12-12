import { StartRefused } from "./backlog.ts";
import type { BudgetLimits } from "./supervision.ts";

export type LaunchInput = {
  readonly key: string;
  readonly title: string;
  readonly brief: string;
  readonly done: string;
  // the work thread: <adapter>:<id> of the thread the work continues in, or NEW_THREAD for one launch opens in this Dori's channel
  readonly thread?: string | undefined;
  // lane caps over the config's (launch --wall-minutes N|none --token-limit N|none --cost-limit N|none) and extra activity files
  readonly budget?: BudgetLimits;
  readonly activityPaths?: readonly string[];
  // why the lane has no work thread (dori launch --no-thread "<reason>"): only a lane the owner did not ask for
  readonly noThread?: string | undefined;
  // why --thread new opens a new thread though related open threads were shown (dori launch --why-new "<reason>")
  readonly whyNew?: string | undefined;
  readonly model?: string | undefined;
  readonly cwd?: string | undefined;
  readonly tags?: readonly string[];
  // launch without the LAUNCH_DONE_WEAK warning
  readonly doneWeakOk?: boolean;
  // the owner's goal in their own words, shown in the thread's first message (discord.laneStartText {goal})
  readonly goal?: string | undefined;
  // the lane needs the GPU: its sessions start without config launchEnv
  readonly useGpu?: boolean;
  // started by the backlog pass (dori backlog), the only launch that may use a "bl-" key
  readonly backlog?: boolean;
};

export class LaunchError extends Error {}
// The session could not be opened (the terminal backend failed): worth another try, unlike every other LaunchError, which
// the launch input itself causes and which no retry changes.
export class LaunchFailed extends LaunchError {
  // the work thread this launch had already opened (--thread new): the next try continues there instead of opening another
  constructor(message: string, readonly thread?: string) {
    super(message);
  }
}

/** A launch error as the backlog pass sees it: a refusal holds the item at once, an operational failure is tried again. */
export const asStartFailure = (e: unknown): unknown => (e instanceof LaunchError && !(e instanceof LaunchFailed) ? new StartRefused(e.message) : e);

// --thread new: dori launch opens the lane's work thread in this Dori's own channel (deps.openThread), named for --title
export const NEW_THREAD = "new";

// A channel as the launch's thread, or related open threads to choose from: nothing was opened, written or registered.
export class ThreadMissingError extends LaunchError {}

// --thread new while related open threads exist and no --why-new: the LAUNCH_RELATED_THREAD lines; nothing was opened.
export class RelatedThreadError extends ThreadMissingError {}

