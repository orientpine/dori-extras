import type { FlowDeps } from "./done-flow-state.ts";
import { hasThread, type Lane } from "./registry.ts";

// What the close does in the lane's work thread: it posts nothing there (owner Q749: "닫을 때 글 안 올리고, 알릴 게 있으면
// 레인이나 리드가 직접"), and marks it done and archives it, unless another open lane, an open card or a standing thread holds
// it (holders). already: the lane's result post in the thread, if one is known, kept in the receipt. Steps taken go to
// cleanup, problems that never keep a finished lane open to warnings. It runs right before teardown, under the lane's
// lifecycle lock, so a close refused by a turn begun meanwhile has changed nothing (review 3 of #542).
export const postCloseThread = async (deps: FlowDeps, lane: Lane, already: string | undefined, holders: readonly string[], cleanup: string[], warnings: string[]): Promise<void> => {
  if (!hasThread(lane)) {
    // a missing or broken thread ref would leave the work thread open without a word; say so
    if (deps.config.hooks.threadDone) {
      warnings.push(`THREAD_MISSING ${lane.key} thread=${JSON.stringify(lane.thread ?? null)}; threadDone not run, close the thread by hand or set it with dori set-thread first`);
      cleanup.push("thread missing: threadDone not run");
    }
    return;
  }
  const quiet = already ? `result already posted (${already}), nothing posted` : "nothing posted";
  if (holders.length) {
    cleanup.push(`thread left open: ${holders.join("; ")}; ${quiet}`);
    return;
  }
  if (!deps.markThreadDone || !lane.thread.startsWith("discord:")) {
    // without a Discord token only the threadDone hook marks a thread done, and it posts a text: posting nothing wins
    warnings.push(`THREAD_DONE_WARN ${lane.key} ${lane.thread}: ${quiet} and no Discord token to mark the thread done without a post; mark it by hand`);
    cleanup.push(`${quiet}; thread not marked done`);
    return;
  }
  cleanup.push(quiet);
  try {
    await deps.markThreadDone(lane.thread);
    cleanup.push("thread set done and archived");
  } catch (e) {
    // the lane is finished either way; a thread that could not be renamed is the lead's to fix by hand
    const why = (e instanceof Error ? e.message : String(e)).slice(0, 200);
    warnings.push(`THREAD_DONE_WARN ${lane.key} ${lane.thread}: ${why}`);
    cleanup.push(`thread not set done: ${why}`);
  }
};
