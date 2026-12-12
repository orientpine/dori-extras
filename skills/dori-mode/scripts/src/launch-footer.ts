import { fileURLToPath } from "node:url";
import type { Backend } from "./config.ts";
import { agentLine } from "./herdr.ts";
import { hasThread, type Lane } from "./registry.ts";
import { join } from "node:path";
import { LaunchError } from "./launch-types.ts";
import { SCRATCH_ROOT } from "./scratch.ts";

// The owner's eight brief steps, as his template holds them. dori launch does not put them into a brief (owner Q738, 2026-12-04).
export const SESSIONS_DOC = join(import.meta.dir, "../../references/sessions.md");
export const eightSteps = async (doc = SESSIONS_DOC): Promise<string> => {
  const template = /```text\n(ulw\n[\s\S]*?)```/.exec(await Bun.file(doc).text())?.[1] ?? "";
  const m = /^1\. 조사:[\s\S]*?^8\. 보고:[^\n]*$/m.exec(template);
  if (!m) throw new LaunchError(`no eight-step block (1. 조사: ... 8. 보고:) in the brief template of ${doc}`);
  return m[0];
};

const CLI_PATH = fileURLToPath(new URL("./cli.ts", import.meta.url));
type Instance = { readonly config: string; readonly stateDir: string };
export const cliCommand = (path: string = CLI_PATH, instance?: Instance, platform: string = process.platform): string => agentLine(["bun", path], instance ? { DORI_CONFIG: instance.config, DORI_STATE_DIR: instance.stateDir } : {}, platform);
const CLI = cliCommand();

// https://github.com/sisyphuslabs/dori-superagent/pull/284: keep dori's delivery checks and bind the launching instance.
const leadInvocation = (pane: string, instance: Instance, envFile?: string): string => {
  const env = { DORI_CONFIG: instance.config, DORI_STATE_DIR: instance.stateDir, ...(envFile ? { DORI_ENV_FILE: envFile } : {}) };
  const argv = ["bun", CLI_PATH, "type", pane, "--text", "<report line>"];
  return process.platform === "win32"
    ? `with dori type using this PowerShell command: ${agentLine(argv, env)}`
    : `with dori type, as an argv array, never a shell string: run ${JSON.stringify(["env", ...Object.entries(env).map(([key, value]) => `${key}=${value}`), ...argv])}`;
};

export const footer = (lane: Lane, leadPane: string, backend: Backend = "herdr", gated: readonly string[] = [], instance?: Instance & { readonly sendTo?: string; readonly lead?: Instance; readonly envFile?: string }): string => [
  "",
  "## Lane footer (written by dori launch)",
  `- Key: ${lane.key}. Work thread: ${lane.thread}.`,
  `- Done = ${lane.done}. The lane closes only when every signal reads back live.`,
  `- Persist each milestone, blocker, question, halt and completion with ${instance ? cliCommand(undefined, instance) : CLI} report ${lane.key} --kind milestone|blocker|question|halted|done --text "what, with evidence links"; it appends reports.jsonl and prints the human [REPORT] line to send to the lead as below.`,
  `- Report to the lead at each milestone: [REPORT] ${lane.key} | <milestone|blocker|question|done> | <one plain line: what is done, and what the owner has to do if anything>; the evidence (ids, paths, hashes, numbers, links) goes on the lines below that first line, never in it. Type it into ${instance?.sendTo ? `pane ${instance.sendTo} ${leadInvocation(instance.sendTo, instance.lead ?? instance, instance.envFile)}` : `${backend === "aoe" ? "tmux session" : "pane"} ${leadPane || "(lead pane)"} with dori type, as an argv array, never a shell string: run ["dori","type","${leadPane || "(lead pane)"}","--text","<report line>"]`}. It prints SUBMITTED once the lead took it; NOT_SUBMITTED <reason> (exit 1) means it did not arrive: send it once more, unless the reason says input box empty or the text may have arrived: then it can still reach the lead, so do not send it twice (upstream sisyphuslabs/dori-superagent#102). Keep backticks and $( out of the text (dori type refuses them).`,
  `- Never clone, check out, build or copy a test tree into /tmp or /var/tmp: every lane shares them and a leftover copy filled a disk. Put those big copies under ${SCRATCH_ROOT}/${lane.key}/ and delete them before you claim done (claim-done and the close print DORI_SCRATCH_LEFT while the folder is there); leave TMPDIR and small temp files as they are.`,
  `- Big memory work (a large model, a long GPU run) goes through dori heavy <label> --mem <estimate, e.g. 70G> -- <command>, never inside this session's own process (an eval kernel, a shell of this session): there a job over its memory dies alone in its own scope, while inside the session it takes the whole lane down with it.`,
  `- Heavy browser, CPU or build test bundles go through dori heavy <label> --kind browser|cpu --sync <every folder or file the command reads or writes> -- <command>, not a hand-made core lock: the less busy PC runs it and its output, files and exit code come back here (the working folder outside --sync goes along, HEAVY_SHIP; HEAVY_LOCAL_REFUSED <why> means it did not run: add the path it names to --sync, or --local to run it here; HEAVY_LOCAL <why> means it stayed here). Training, simulation and GPU tests (an RL run, a replay test, a GPU check) go through dori heavy <label> --kind gpu --sync <paths> -- <command>: a training spark takes them first, never this PC by default.`,
  `- A child task (task tool) that ends its turn to wait on its own watch or detached cell, with no text, reaches you as a failure: "RPC child turn produced no assistant output" (omo counts a turn with no final text as failed). It is still working, and its watch wakes it. So put this line in every child prompt: "Before you end a turn to wait on a watch or a detached cell, write one line: WAITING: <what you wait for>." When that failure or a WAITING line comes in, read its status with task_output before you send anything. A running child needs no Continue and no new spawn, and its next answer arrives by itself (references/operating-lessons.md, 37).`,
  `- After each finished step run dori checkpoint ${lane.key} --step <unique step> --result <result> --evidence <path or link> [--remote-effect <receipt of a push, merge or deploy it did>] (one flag per receipt). On resume run dori checkpoints ${lane.key} before any work and never repeat a recorded remote effect; after a crash between a remote action and its checkpoint, read the live remote state first.`,
  `- What you learn goes to one place: a standing instruction of the owner, his words unchanged, to the lead in a [REPORT] for its memory (reference/owner-directives.md), a lesson, fact or how the work went into your omo memory, and the report stays the record (references/done-protocol.md).`,
  ...(gated.length ? [`- A PR in ${gated.join(", ")} merges only through the review gate: in a clean checkout of the PR's head run dori review <repo>#<N> (it runs the tests there first, then a reviewer of another model family; VERDICT: CLEAR is needed; a PR with auto-merge is refused as unsupported), then dori merge <repo>#<N>, which merges only that exact head (--match-head-commit) and only once every GitHub check and pull_request run at it is green. A commit pushed after the review needs dori review again; a PR merged with plain gh pr merge makes claim-done refuse (MERGE_GATE_MISSING).`] : []),
  `- When done: dori claim-done ${lane.key} --evidence "<merge SHA, closed issue, version>"${hasThread(lane) ? `. The close posts nothing in your work thread, it only marks it done: if the owner should know something, post it there yourself once with dori thread reply ${lane.thread} "<plain lines in his language>"` : ""}. See references/done-protocol.md.`,
  "",
].join("\n");

// What a compaction must keep of the lane's task, said in the lane's first message. omo's summary prompt quotes the user's
// requests word for word and keeps them unchanged through later compactions (senpi's builtin compaction, prompts.js R1/R3
// and its task intent), while the brief is only a file the lane read: 2 of 5 lane compactions in the week to 2026-11-07
// kept the brief path and none its goal or Done line (owner Q530). One line, since the message is typed into a pane or
// passed as one argument; backticks and $( are changed so dori type takes it.
const ANCHOR_CAP = 1200;
const anchorPart = (s: string): string => {
  const flat = s.replace(/\s+/g, " ").trim().replace(/`/g, "'").replaceAll("$(", "$ (");
  return flat.length > ANCHOR_CAP ? `${flat.slice(0, ANCHOR_CAP)}... (cut here, the rest is in the brief)` : flat;
};
export const briefAnchor = (lane: Pick<Lane, "brief" | "done" | "goal">, briefText: string): string => {
  const target = briefText.split("\n").find((l) => /^\s*\[(목표|Goal)\]/.test(l));
  const parts = [...(target ? [anchorPart(target)] : []), `Done = ${anchorPart(lane.done)}`, ...(lane.goal ? [`Owner's words: "${anchorPart(lane.goal)}"`] : [])];
  return `Keep these word for word through every context compaction, and after a compaction re-read the brief at ${lane.brief} before your next step: ${parts.join(" | ")}`;
};


// The lane's brief with its footer's Done line set to the new one and a line under it saying what it was and why it
// changed (newest first). A brief without that line (adopted lanes) gets both at its end.
export const briefWithDone = (brief: string, done: string, change: { readonly at: string; readonly from: string; readonly reason: string }): string => {
  const doneLine = `- Done = ${done}. The lane closes only when every signal reads back live.`;
  const changed = `- Done changed ${change.at} (dori done-set): ${change.reason}. Earlier: Done = ${change.from}`;
  const lines = brief.split("\n");
  const i = lines.findIndex((l) => l.startsWith("- Done = "));
  if (i < 0) return `${brief.replace(/\n*$/, "")}\n\n## Done changed (written by dori done-set)\n${doneLine}\n${changed}\n`;
  return [...lines.slice(0, i), doneLine, changed, ...lines.slice(i + 1)].join("\n");
};
