import type { RuntimeChoice } from "./run.ts";
import type { BridgeConfig } from "./config-alert-bridge.ts";
import type { RelatedSettings } from "./related-thread.ts";
import type { StateGitSettings } from "./state-git.ts";
import type { SupervisionSettings } from "./supervision.ts";
import type { HeavyQueue } from "./config-heavy.ts";
import type { DiscordWords } from "./config-discord.ts";
import type { Reviewers, MergeGate, Scorecard, Explore, Handover, BacklogSettings } from "./config-workflow-types.ts";

// one of unit (a systemd user unit) or terminal (an hc label selector, e.g. dori.role=duty-loop); the other is ""
export type UpdateService = {
  readonly unit: string;
  readonly terminal: string;
  readonly paths: readonly string[];
  readonly log: string;
  readonly ready: string;
};
export type UpdateFollow = {
  readonly repo: string;
  readonly branch: string;
  readonly check: readonly (readonly string[])[];
  readonly checkTimeoutSec: number;
  readonly services: readonly UpdateService[];
};
export type UpdateConfig = {
  readonly repo: string;
  readonly branch: string;
  readonly services: readonly UpdateService[];
  readonly readyTimeoutSec: number;
  readonly alertPane: string;
  readonly follow: readonly UpdateFollow[];
};

export type ArgvTemplate = readonly string[];

export type Hooks = {
  readonly threadReply?: ArgvTemplate;
  readonly threadDone?: ArgvTemplate;
  readonly transcribe?: ArgvTemplate;
};

export type GuardThresholds = {
  readonly loadAlert: number;
  readonly loadOk: number;
  readonly memFreeMinPct: number;
  readonly diskFreeMinGb: number;
  readonly panesMax: number;
};

export type Backend = "herdr" | "aoe";

export type DoriConfig = BridgeConfig & {
  readonly backend: Backend;
  readonly runtime?: RuntimeChoice["kind"];
  // https://github.com/sisyphuslabs/dori-superagent/pull/284: identifies the runtime of the existing lead session.
  readonly leadRuntime?: RuntimeChoice["kind"];
  readonly stateDir: string;
  readonly watchLog: string;
  readonly update: UpdateConfig;
  readonly laneWorkspace: string;
  readonly workspaces: readonly string[];
  readonly ignorePanes: readonly string[];
  readonly leadPane: string;
  readonly defaultCwd: string;
  readonly agentCommand: ArgvTemplate;
  // a model every lane is told to start with, "<provider>/<model>[:<level>]"; unset (the default): omo's settings pick
  readonly defaultModel?: string | undefined;
  readonly launchKeywords: string;
  // how long launch waits, from the lane prompt, for an agent slow to come up: its ❯ prompt and its first turn (#202)
  readonly startupWaitSeconds: number;
  // variables every lane session starts with (aoe backend), e.g. {"CUDA_VISIBLE_DEVICES": ""} on a training node; a lane
  // launched with --use-gpu starts without them
  readonly launchEnv: Readonly<Record<string, string>>;
  readonly sessionsDir: string;
  readonly nudgeAfterMin: number;
  // freshness: background work a quiet lane started longer ago than this (a server left running) does not keep it from STALLED
  readonly blockedWaitMin: number;
  // dori watch: how many [LEAD] messages may lift one session's omo auto-turn pause (LANE_AUTOTURN_PAUSED) in 24 hours;
  // past it the pause is only reported, so omo's guard against an endless self-driven run still holds (0: never resume)
  readonly autoturnResumeMax: number;
  // dori watch: LANE_AUTOTURN_LONG each time a session has started this many more turns on its own since the last user
  // (or lead) message, only reported, never stopped; with engineTurns.maxPerUserInput 0 omo no longer pauses (0: off)
  readonly autoturnLongTurns: number;
  // dori watch: minutes the lead's tmux session may be gone (or its pane dead) before dori watch starts it again in the same
  // conversation (lead-down.ts; 0: never)
  readonly leadReviveMin: number;
  readonly postAfterMin: number;
  readonly closeAfterMin: number;
  readonly heavySlots: number;
  // https://github.com/sisyphuslabs/dori-superagent/pull/264
  readonly heavyJobMemGb: number | null;
  readonly heavyMinSlots: number;
  readonly heavyMaxLoad: number;
  // dori heavy beside the first heavySlots jobs: up to heavyMaxSlots at once, a job only when GPU use, GPU (or unified)
  // memory, CPU and memory each keep heavyHeadroomPct percent free with it added, and none while a job taken less than
  // heavySettleSec ago has not shown its load. Owner 2026-10-16 20:52 KST: "한 번에 하나의 작업을 돌리라고 하긴 했지만 이렇게
  // 리소스가 30% 정도로 넉넉하게 남으면 한꺼번에 돌려도 돼" (speech-to-text wrote 리소스 as 리수 수). Owner 2026-10-22 02:15 KST lowered 30% to 10%: "30프로 여유 규칙 더 줄여 10%해".
  readonly heavyMaxSlots: number;
  readonly heavyHeadroomPct: number;
  readonly heavySettleSec: number;
  // GB of free memory a GPU job (the GPU line, plain dori heavy, --kind gpu) gets made before it starts: under a quarter of it, page
  // cache is pushed out within MemAvailable over the heavyHeadroomPct floor (heavy-mem.ts gpuRoom; 0: never). On a
  // unified-memory GPU (GB10) the driver fails a CUDA context when cache has left almost nothing free (2026-11-02).
  readonly heavyGpuFreeGb: number;
  // dori heavy --kind: a working folder or job file outside --sync goes along up to heavyShipMaxMb, never one that is, holds or
  // links into a heavyNoShip path (~ is this home; default ~/data, gongdori's raw data, 2026-11-14), else HEAVY_LOCAL_REFUSED (heavy-ship.ts)
  readonly heavyShipMaxMb: number;
  readonly heavyNoShip: readonly string[];
  readonly heavyQueue: HeavyQueue;
  // dori heavy hold-local: the directory every account on this host keeps its hold in (1777, sticky; heavy-hold.ts)
  readonly heavyHoldDir: string;
  readonly deadPanePatterns: readonly string[];
  readonly guard: GuardThresholds;
  readonly hooks: Hooks;
  readonly discord: DiscordWords;
  readonly reviewers: Reviewers;
  readonly mergeGate: MergeGate;
  readonly scorecard: Scorecard;
  readonly explore: Explore;
  readonly handover: Handover;
  // dori launch --thread new: related open threads shown first (src/related-thread.ts)
  readonly related: RelatedSettings;
  // dori state-git: this Dori's state in local git, committed by dori-lanes (src/state-git.ts)
  readonly stateGit: StateGitSettings;
  readonly backlog: BacklogSettings;
  // lane caps, hung calls and the cost record (src/supervision.ts): caps off by default, a cap or a hung call is told to the lead
  readonly supervision: SupervisionSettings;
  readonly instances: readonly InstanceRef[];
};

// from/until: ISO times; the trial runs while from <= now < until (until empty: off). atK: the early arm's point, in
// thousands of tokens of context. exclude: a regular expression over "<key> <tags>"; a matching lane joins no arm.
// allLanes: every lane exclude does not match compacts at atK, with no arm drawn (owner Q680).


// Another Dori on this host: its config file (whose defaultCwd marks its directory) and its dori.env (default: next to
// that config). A dori command run without DORI_CONFIG and DORI_ENV_FILE inside that directory acts as that Dori.
export type InstanceRef = { readonly config: string; readonly envFile?: string };
