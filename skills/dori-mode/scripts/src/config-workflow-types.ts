import type { ArgvTemplate } from "./config-types.ts";

// Reviewer models of another family than the lane's, in order (best GPT, Claude, Grok, then a second model of each
// family): dori review (merge-gate) and the close summary each take the first callable one. first: the
// model id the close summary tries first (gpt-6.1-sol: on live Korean lane logs the cheaper gpt-6-luna
// misread a relayed order's scope); command: their argv template ({model}, {prompt}, {system}); minutes: their time limit per call.
export type Reviewers = { readonly models: readonly string[]; readonly first: string; readonly command: ArgvTemplate; readonly minutes: number };

// dori review / dori merge (src/merge-gate.ts). repos: "<owner>/<repo>" -> ISO time; claim-done refuses a lane whose done
// signal names a PR of that repo merged at or after that time without dori merge (empty: no repo is checked). testCommand
// runs in <checkout>/<testDir> for a PR with no GitHub checks, at most testMinutes.
// identities: "<owner>/<repo>" (any case) -> the name and email every PR commit's author and committer must have (dori review)
export type MergeGate = { readonly repos: Readonly<Record<string, string>>; readonly identities: Readonly<Record<string, { readonly name: string; readonly email: string }>>; readonly testCommand: readonly string[]; readonly testDir: string; readonly testMinutes: number };

// What the removed dori scorecard shared with other commands (owner Q740, 2026-12-04): timeZone (state-git times, the
// daily compaction rows), the lead's session folder and the lanes log that skill-check
// reads, and the pattern of a lead message to a lane.
export type Scorecard = {
  readonly timeZone: string;
  readonly lanesLog: string;
  readonly leadSessions: string;
  readonly leadSendPattern: string;
};

// The reviewer runs of dori review (merge-gate.ts). Before a review each reviewers.models id is checked against
// modelsCommand (the host's models) and authCommand ({provider}: is it logged in); an id the host cannot call is skipped or
// moved to a logged-in provider of the same model. challengeCommand: the reviewer's argv template ({model}, {prompt},
// {system}); challengeMinutes: its time limit. The names stay from the removed dori challenge (owner Q740), so configs keep working.
export type Explore = {
  readonly modelsCommand: ArgvTemplate;
  readonly authCommand: ArgvTemplate;
  readonly challengeCommand: ArgvTemplate;
  readonly challengeMinutes: number;
};


// Existing frozen records carry the close time set by this legacy setting.
export type Handover = { readonly frozenCloseH: number; readonly inbox: string };

// dori backlog: the list the dori-lanes freshness loop starts lanes from (src/backlog.ts); off unless a Dori turns it on
// hostMaxLanes counts every Dori's backlog lanes on this host (files in hostDir); writeNeedsOwnerLink turns an item added
// without --read-only and without a checked owner message link into a question for the owner
export type BacklogSettings = {
  readonly enabled: boolean;
  readonly everyMin: number;
  readonly maxLanes: number;
  readonly maxStarts: number;
  readonly hostMaxLanes: number;
  readonly hostDir: string;
  // the other Doris' #dori-pair posts that start a repair request (empty: off), a lane each at once: the owner's standing rule
  // fix-to-soodori is its approval; a reply is not taken
  readonly pairRepairPattern: string;
  // the Done line of an item the backlog made itself (a feed entry): {id} and {stateDir} are filled in
  readonly intakeDone: string;
  readonly writeNeedsOwnerLink: boolean;
  // a command printing a JSON list of the owner's todos (YooDori: the dashboard's todo-list --open --json), each
  // {todo_id|id, title, status, approved_at, auto_applied, ...}; run at each sweep. An entry the owner approved by card
  // (auto_applied false) works within its own scope, any other only reads and drafts and asks before it writes
  readonly feedCommand: readonly string[];
  // inbox row kinds that are the owner's own orders (YooDori: dashboard-order): each new row becomes an item at once; one about
  // a todo whose lane runs goes to the lead for that lane
  readonly orderKinds: readonly string[];
  // "HH:MM" in timeZone: once a day after it, one backlog-day row in the lead's inbox (done, started, waiting on the owner)
  readonly dayReportAt: string;
  readonly timeZone: string;
};
