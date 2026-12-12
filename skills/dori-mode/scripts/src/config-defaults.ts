import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { BackupSettings } from "./state-backup.ts";
import { defaultSupervision } from "./supervision.ts";
import type { DoriConfig } from "./config-types.ts";
import { defaultDiscordWords } from "./config-discord.ts";
import { DEFAULT_BRIDGE_PREFIX } from "./config-alert-bridge.ts";

// stateGit.backup defaults (src/state-backup.ts); here so loading the config does not load git or the backup code
export const BACKUP_DEFAULTS: BackupSettings = {
  repo: "",
  dirs: [],
  at: "06:00",
  retryMin: 30,
  until: "07:30",
  secretFiles: [],
  messageFiles: [],
  ownerMinChars: 30,
  ownerQuoteOk: ["directives.json", "owner-directives.md", "AGENTS.md", "HANDOFF*.md"],
};
// the remote stateGit.backup pushes its snapshots to (src/state-backup.ts); done-flow reads it too
export const BACKUP_REMOTE = "backup";

export const defaultConfig = (home = homedir()): DoriConfig => ({
  backend: "herdr",
  stateDir: join(home, ".dori", "state"),
  bridges: [],
  bridgeCommandPrefix: DEFAULT_BRIDGE_PREFIX,
  watchLog: join(home, ".dori", "state", "lanes.log"),
  update: { repo: resolve(import.meta.dir, "../../../.."), branch: "main", services: [], readyTimeoutSec: 60, alertPane: "", follow: [] },
  laneWorkspace: "",
  workspaces: [],
  ignorePanes: [],
  leadPane: "",
  defaultCwd: home,
  // no --model and no defaultModel: omo's own settings pick a lane's model and thinking (lane-model.ts laneModel)
  agentCommand: ["omo", "{prompt}"],
  launchKeywords: "ulw set goal and work",
  startupWaitSeconds: 180,
  launchEnv: {},
  sessionsDir: join(home, ".omo", "agent", "sessions"),
  nudgeAfterMin: 15,
  blockedWaitMin: 60,
  autoturnResumeMax: 3,
  autoturnLongTurns: 300,
  leadReviveMin: 2,
  postAfterMin: 20,
  closeAfterMin: 5,
  heavySlots: 1,
  // https://github.com/sisyphuslabs/dori-superagent/pull/264
  heavyJobMemGb: null,
  heavyMinSlots: 1,
  heavyMaxLoad: 80,
  heavyMaxSlots: 8,
  heavyHeadroomPct: 10,
  heavySettleSec: 120,
  heavyGpuFreeGb: 20,
  heavyShipMaxMb: 512,
  heavyNoShip: ["~/data"],
  heavyHoldDir: "/tmp/dori-heavy-hold",
  heavyQueue: { jobs: {}, helpers: [], queue: [], rl: true, jobDir: "/dev/shm/dori-heavy", exec: false, execMaxMin: 240, staleMin: 20, aliveSec: 60 },
  deadPanePatterns: ["has stopped", "no suitable jobs"],
  guard: { loadAlert: 150, loadOk: 80, memFreeMinPct: 20, diskFreeMinGb: 50, panesMax: 20 },
  hooks: {},
  discord: defaultDiscordWords,
  reviewers: {
    models: ["chatgpt-subscription/gpt-6-astra", "anthropic-subscription/claude-fable-5-1", "xai/grok-4.7", "chatgpt-subscription/gpt-6.1-sol", "anthropic-subscription/claude-opus-5-5", "xai/grok-4.6", "chatgpt-subscription/gpt-6-luna"],
    first: "chatgpt-subscription/gpt-6.1-sol",
    command: ["omo", "-p", "--no-session", "--no-tools", "--no-extensions", "--no-skills", "--no-context-files", "--omo-senpi-disabled", "--system-prompt", "{system}", "--model", "{model}", "{prompt}"],
    minutes: 4,
  },
  scorecard: {
    timeZone: "UTC",
    lanesLog: "",
    leadSessions: "",
    leadSendPattern: "send-keys\\W+-t\\W+={pane}:\\W+-l|send-text\\W+{pane}\\b|dori\\W+type\\W+{pane}\\b",
  },
  related: { recentH: 24, minScore: 0.2, max: 3 },
  explore: {
    modelsCommand: ["omo", "--list-models"],
    authCommand: ["omo", "auth", "check", "--provider", "{provider}", "--json"],
    challengeCommand: ["omo", "-p", "--no-session", "--tools", "read,grep,find,ls", "--no-extensions", "--no-skills", "--no-context-files", "--omo-senpi-disabled", "--system-prompt", "{system}", "--model", "{model}", "{prompt}"],
    challengeMinutes: 10,
  },
  handover: { frozenCloseH: 24, inbox: "" },
  stateGit: { dirs: [], everyMin: 10, maxFileKb: 512, timeoutSec: 60, timeZone: "", backup: BACKUP_DEFAULTS },
  mergeGate: { repos: {}, identities: {}, testCommand: ["bun", "test"], testDir: "skills/dori-mode/scripts", testMinutes: 20 },
  backlog: { enabled: false, everyMin: 60, maxLanes: 2, maxStarts: 1, hostMaxLanes: 3, hostDir: "/tmp/dori-backlog", pairRepairPattern: "", intakeDone: "file {stateDir}/backlog/reports/{id}.md", writeNeedsOwnerLink: false, feedCommand: [], orderKinds: [], dayReportAt: "", timeZone: "UTC" },
  supervision: defaultSupervision(),
  instances: [],
});
