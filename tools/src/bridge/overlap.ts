/** One node fault a fix lane is working on, kept from its fault-open row until its fault-close. */
export type Fault = {
  readonly source: string; readonly origin: "cron" | "doctor"; readonly name: string; readonly summary: string;
  /** when the fault-open row was written, ms */
  readonly at: number;
  readonly lane: string;
};

// The doctor checks at :17 every hour and follows a failing job by 5-35 minutes (node ledger, 2026-12-14..23).
const WINDOW_MS = 2 * 60 * 60_000;
// What cytoplasm automation/cron_timer_run.py `trouble` writes when it knows no cause: equal text says nothing.
const NO_CAUSE = ["오류로 끝났어요", "자세한 내용은 작업 출력 기록에 남겼어요"];

/** doctor's `scheduled-jobs` check reports the scheduled jobs that failed, so it repeats a cron fault. */
const repeats = (doctor: Omit<Fault, "lane">, cron: Omit<Fault, "lane">): boolean =>
  doctor.origin === "doctor" && doctor.name === "scheduled-jobs" && cron.origin === "cron";

const sameCause = (a: Omit<Fault, "lane">, b: Omit<Fault, "lane">): boolean =>
  a.origin === "cron" && b.origin === "cron" && a.summary !== "" && a.summary === b.summary &&
  !NO_CAUSE.some(text => a.summary.endsWith(text));

/** Whether a new fault most likely has the cause a lane already works on: same node, within 2 h, overlapping cause. */
export const overlaps = (fresh: Omit<Fault, "lane">, known: Fault): boolean =>
  fresh.source === known.source && Math.abs(fresh.at - known.at) <= WINDOW_MS &&
  (repeats(fresh, known) || repeats(known, fresh) || sameCause(fresh, known));
