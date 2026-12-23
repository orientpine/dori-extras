import { readFileSync } from "node:fs";

import { captureTmux, listAoePanes, liveSessions, paneLife, sessionFor, target, tmuxPanePid, waitForPrompt } from "./aoe.ts";
import { sessionFile } from "./background.ts";
import type { Backend, DoriConfig } from "./config.ts";
import { herdrOk, herdrRef, herdrResult, herdrRuntime, isHerdrPane, shellInFrontName } from "./herdr.ts";
import { hcRead, hcType, isHcPane, listKeptSessions } from "./hc-pane.ts";
import { formatRef } from "./runtime/types.ts";
import { replacementOf } from "./frozen.ts";
import { type Clock, type Runner, runtimesOf } from "./run.ts";
import { procTable, topAgent } from "./session-id.ts";
import { isOmoExecutable } from "./executable.ts";
import { type PaneKeys, questionOpen, submitText, type Submitted } from "./submit.ts";
import { watchLog } from "./watch-log.ts";

export type Pane = {
  readonly pane_id: string;
  readonly workspace_id: string;
  readonly tab_id?: string;
  readonly agent?: string | undefined;
  readonly agent_status?: string;
  readonly title?: string;
  readonly cwd?: string;
};

// The sessions of the configured runtime and of the stored ones (as sessions.ts listSessions, upstream #154) as the pane rows the sweeps read; an aoe
// Dori lists its tmux sessions.
export const listPanes = async (run: Runner, config: Pick<DoriConfig, "backend" | "runtime"> & { readonly workspaces?: readonly string[] }): Promise<Pane[]> => {
  if (config.backend === "aoe") return listAoePanes(run);
  const rts = runtimesOf(run, config);
  const sessions = await listKeptSessions(rts);
  // hc lists no dori.group label unasked: each configured workspace is listed by its label, so a workspace filter keeps
  // the hc terminals of that group (review 1 of #404)
  const hcGroup = new Map<string, string>();
  if (config.workspaces?.length && sessions.some((s) => s.ref.runtime === "hc")) {
    const hcRt = rts.for({ runtime: "hc", id: "" });
    for (const group of config.workspaces) for (const s of await hcRt.list({ group }).catch(() => [])) hcGroup.set(s.ref.id, group);
  }
  return sessions.map((s) => ({
    // an hc terminal is "hc:t<n>" wherever the fork stores or reads a pane (hc-pane.ts); a herdr pane id stands alone
    pane_id: s.ref.runtime === "hc" ? formatRef(s.ref) : s.ref.id,
    workspace_id: s.ref.group ?? (s.ref.runtime === "hc" ? hcGroup.get(s.ref.id) : undefined) ?? "",
    ...(s.ref.container ? { tab_id: s.ref.container } : {}),
    agent: s.agent,
    ...(s.status && s.status !== "shell" ? { agent_status: s.status } : {}),
    ...(s.title ? { title: s.title } : {}),
    ...(s.cwd ? { cwd: s.cwd } : {}),
  }));
};

// a tmux name is read through tmux and a herdr pane id through herdr, whatever the config says (captureTmux dispatches on
// the pane id: only a herdr pane id holds ":")
export const readScreen = async (run: Runner, _backend: Backend, pane: string, lines?: number): Promise<string> => captureTmux(run, pane, lines);

// tmux refuses one send-keys argument much longer than 16 KB (2026-10-19: 15,000 bytes typed, 20,000 refused), so a long
// text (a directive block, a report) is typed in pieces of at most this many bytes, whole characters only, before the Enter.
export const SEND_CHUNK_BYTES = 4_000;

export const sendChunks = (text: string, max = SEND_CHUNK_BYTES): string[] => {
  const out: string[] = [];
  let part = "";
  let bytes = 0;
  for (const ch of text) {
    const n = Buffer.byteLength(ch);
    if (bytes + n > max && part) {
      out.push(part);
      [part, bytes] = ["", 0];
    }
    part += ch;
    bytes += n;
  }
  return part ? [...out, part] : out;
};

// The session's transcript holds the text as a user message at or after since (ms). A long text is matched by its first
// line, which omo keeps as typed; a paste-folded text shows up whole in the transcript.
export const transcriptHas = (transcript: string, text: string, since: number): boolean => {
  const head = (text.split("\n")[0] ?? "").trim().slice(0, 80);
  if (!head) return false;
  return transcript.split("\n").some((line) => {
    if (!line.includes('"user"')) return false;
    try {
      const o = JSON.parse(line) as { timestamp?: string; message?: { role?: string; content?: unknown } };
      if (o.message?.role !== "user" || !(Date.parse(o.timestamp ?? "") >= since)) return false;
      const c = o.message.content;
      const said = typeof c === "string" ? c : Array.isArray(c) ? c.map((p: { text?: string }) => p.text ?? "").join("\n") : "";
      return said.includes(head);
    } catch {
      return false;
    }
  });
};

export const paneTranscript = async (run: Runner, sessionsDir: string, pane: string): Promise<string | undefined> => {
  const cwd = sessionFor(await liveSessions(run), pane)?.path;
  return cwd ? (await sessionFile(run, sessionsDir, pane, cwd))?.path : undefined;
};

export const paneTranscriptHas = async (run: Runner, sessionsDir: string, pane: string, text: string, since: number): Promise<boolean> => {
  const path = await paneTranscript(run, sessionsDir, pane).catch(() => undefined);
  try {
    return !!path && transcriptHas(readFileSync(path, "utf8"), text, since);
  } catch {
    return false;
  }
};

// Whether an aoe pane's omo session recorded the text since the send; the transcript file is looked up once per send.
const transcriptCheck = (run: Runner, clock: Clock, sessionsDir: string, pane: string, text: string): (() => Promise<boolean>) => {
  const since = clock.now() - 1_000;
  let file: Promise<string | undefined> | undefined;
  return async () => {
    file ??= paneTranscript(run, sessionsDir, pane).catch(() => undefined);
    const path = await file;
    if (!path) return false;
    try {
      return transcriptHas(readFileSync(path, "utf8"), text, since);
    } catch {
      return false;
    }
  };
};

// A stopped agent (SIGSTOP or native Windows suspension, state T) reads nothing, while its screen keeps whatever it showed, a
// running turn included, so the screen would pass a text typed there as taken. Its pid when stopped, else undefined.
export const stoppedAgent = async (run: Runner, pane: string): Promise<number | undefined> => {
  const shell = await tmuxPanePid(run, pane);
  if (!shell) return undefined;
  const table = await procTable(run);
  // the pane's own process counts too: a pane started with the agent as its command has no shell above it
  const agent = topAgent(table, shell);
  return agent?.stat?.startsWith("T") ? agent.pid : undefined;
};

// An agent left a background job of its shell (running, no "+" in its ps state: another process group holds its tty) reads
// nothing either: the shell does, and its screen keeps a stale ❯ prompt. ps on Windows has no such mark.
const backgroundAgent = async (run: Runner, pane: string): Promise<number | undefined> => {
  if (process.platform === "win32") return undefined;
  const shell = await tmuxPanePid(run, pane);
  const agent = shell ? topAgent(await procTable(run), shell) : undefined;
  return agent?.stat && !agent.stat.startsWith("T") && !agent.stat.includes("+") ? agent.pid : undefined;
};

// An aoe session, and a herdr pane (an id with ":", herdr.ts) of a Dori that runs omo there, get the same checks: a gone,
// dead or frozen pane is named and nothing is typed, the text waits for omo's ❯ prompt, and the session's transcript is
// evidence of delivery. A herdr Dori whose agentCommand is no omo keeps the bare herdr keys.
// Whether dori drives omo in this session the aoe way: every tmux session (also under a herdr config while the Dori
// moves), and the herdr panes of a Dori whose agentCommand is omo.
export const omoSession = (config: Pick<DoriConfig, "backend" | "agentCommand">): boolean => config.backend === "aoe" || isOmoExecutable(config.agentCommand[0] ?? "");
export const omoPane = (config: Pick<DoriConfig, "backend" | "agentCommand">, pane: string): boolean => !isHerdrPane(pane) || omoSession(config);

// upstream #69: the states herdr reports for a pane whose agent is running (its others: unknown, or none over a shell)
export const ALIVE_STATUSES: ReadonlySet<string> = new Set(["idle", "working", "blocked", "done"]);

// a stopped agent, or one left a background job of its shell, reads nothing whatever its screen shows
const heldAgent = async (run: Runner, pane: string): Promise<string | undefined> => {
  const stopped = await stoppedAgent(run, pane);
  if (stopped) return `the agent in the pane is stopped (pid ${stopped}, frozen): nothing would read the text, so it was not typed`;
  const behind = await backgroundAgent(run, pane);
  return behind ? `the agent in the pane is a background job of its shell (pid ${behind}): its shell, not omo, would read the text, so it was not typed` : undefined;
};

const paneKeys = (run: Runner, clock: Clock, config: DoriConfig, pane: string, text: string): PaneKeys => {
  // an hc terminal: hc send types the text and its Enter at once (hc-pane.ts hcType), so the Enter here is nothing
  if (isHcPane(pane)) return { type: async (t) => (await heldAgent(run, pane)) ?? hcType(run, pane, t), enter: async () => {}, read: () => hcRead(run, pane), delivered: transcriptCheck(run, clock, config.sessionsDir, pane, text), runsOmoCommands: true };
  const herdr = isHerdrPane(pane);
  if (!omoPane(config, pane))
    return {
      // upstream #66/#70: a pane whose agent ended leaves its shell, which would run the text as a command, and an agent
      // herdr reports blocked shows a confirmation the text would answer; neither gets anything
      type: async (text) => {
        const got = (await herdrResult(run, ["pane", "get", pane]))?.["pane"] as { agent?: string; agent_status?: string } | undefined;
        if (!got) return `PANE_GONE: there is no herdr pane ${pane}; nothing was typed`;
        if (!got.agent) return `PANE_DEAD: no agent runs in ${pane} (only its shell, which would run the text); nothing was typed`;
        if (got.agent_status === "blocked") return `PANE_BLOCKED: the agent in ${pane} waits on a confirmation the text would answer; nothing was typed`;
        // upstream #69 (https://github.com/sisyphuslabs/dori-superagent/pull/69): only an agent herdr reports in a running
        // state reads the text, and herdr keeps calling an agent suspended with Ctrl+Z idle while its shell is in front
        if (!ALIVE_STATUSES.has(got.agent_status ?? "")) return `the agent in ${pane} is in state ${got.agent_status ?? "none"}, not idle, working, blocked or done, so it may not be reading; nothing was typed`;
        const info = await herdrResult(run, ["pane", "process-info", "--pane", pane]);
        if (!info) return `herdr pane process-info could not be read for ${pane}, so a shell in front cannot be ruled out; nothing was typed`;
        const shell = shellInFrontName(info["process_info"]);
        if (shell === "") return `herdr pane process-info shows nothing readable in front of ${pane}, so a shell in front cannot be ruled out; nothing was typed`;
        if (shell !== undefined) return `the agent in ${pane} is not in front: a shell (${shell}) is, after the agent exited or was suspended with Ctrl+Z, or as its child, and it could run the text; nothing was typed`;
        return (await herdrOk(run, ["pane", "send-text", pane, text])) ? undefined : "herdr send-text failed";
      },
      enter: () => herdrRuntime(run).keys(herdrRef(pane), ["enter"]).catch(() => undefined),
      read: () => readScreen(run, config.backend, pane),
    };
  // a herdr pane through the session runtime (herdr.ts): Enter is its key, text and ctrl+u go through its herdr CLI
  const send = async (part: string) => (herdr ? ((await herdrOk(run, ["pane", "send-text", pane, part])) ? { code: 0 } : { code: 1 }) : run(["tmux", "send-keys", "-t", target(pane), "-l", "--", part]));
  const key = async (name: "enter" | "clear") => (herdr ? (name === "enter" ? herdrRuntime(run).keys(herdrRef(pane), ["enter"]).catch(() => undefined) : herdrOk(run, ["pane", "send-keys", pane, "ctrl+u"])) : run(["tmux", "send-keys", "-t", target(pane), name === "enter" ? "Enter" : "C-u"]));
  const where = herdr ? `herdr pane ${pane}` : `tmux session ${pane}`;
  return {
    type: async (text) => {
      // named, so a lead does not read a missing pane as a busy one (the prompt check below would say "no ❯ prompt")
      const life = await paneLife(run, pane);
      if (!life.live) return life.how === "gone" ? `PANE_GONE: there is no ${where} (it ended, or the name is wrong); nothing was typed` : `PANE_DEAD: the program in ${pane} exited (${life.status < 0 ? "no agent runs in it" : `status ${life.status}`}); nothing was typed`;
      const stopped = await stoppedAgent(run, pane);
      if (stopped) return `the agent in the pane is stopped (pid ${stopped}, frozen): nothing would read the text, so it was not typed`;
      const behind = await backgroundAgent(run, pane);
      if (behind) return `the agent in the pane is a background job of its shell (pid ${behind}): its shell, not omo, would read the text, so it was not typed`;
      // upstream #70: an omo question open in a herdr pane would take the text as its answer
      if (herdr && questionOpen(await captureTmux(run, pane))) return `PANE_BLOCKED: a question is open in ${pane} (Ask user); the text would answer it, so nothing was typed`;
      if (!(await waitForPrompt(run, clock, pane, 10, 1_000))) return "no ❯ prompt in the pane";
      for (const part of sendChunks(text)) if ((await send(part)).code !== 0) return herdr ? "herdr send-text failed" : "tmux send-keys failed";
      return undefined;
    },
    enter: async () => { await key("enter"); },
    read: () => captureTmux(run, pane),
    clear: async () => { await key("clear"); },
    delivered: transcriptCheck(run, clock, config.sessionsDir, pane, text),
    runsOmoCommands: true,
  };
};

// A slash command (/goal pause) runs in omo itself and never becomes a user message of the transcript, so it cannot be
// confirmed the way submitToPane confirms a text; the caller reads its effect back instead. Typed into a live aoe pane
// only: undefined when typed and entered, else why not.
export const typeLine = async (run: Runner, clock: Clock, config: DoriConfig, pane: string, text: string): Promise<string | undefined> => {
  const keys = paneKeys(run, clock, config, pane, text);
  const why = await keys.type(text);
  if (why) return why;
  await clock.sleep(500);
  await keys.enter();
  return undefined;
};

// quoted text (a card, a report, an agent's words) with the two sequences submitToPane refuses made harmless
export const paneSafe = (text: string): string => text.replaceAll("`", "'").replaceAll("$(", "$ (");

// Every text the scripts type into a pane goes through here; NOT_SUBMITTED lands in the watch log for the lead. A pane a
// handover froze reads nothing, so the text goes to the session that replaced it (pane: where it went; FORWARDED in the
// watch log).
export const submitToPane = async (run: Runner, clock: Clock, config: DoriConfig, pane: string, text: string): Promise<Submitted & { readonly pane: string }> => {
  if (/`|\$\(/.test(text)) {
    const reason = "UNSAFE_TEXT the text contains a backtick or $(; nothing was typed; rewrite it without them";
    watchLog(config.watchLog, clock, { source: "submit", line: `NOT_SUBMITTED ${pane} ${reason}` });
    return { status: "NOT_SUBMITTED", reason, pane };
  }
  const to = replacementOf(config.stateDir, pane) ?? pane;
  if (to !== pane) watchLog(config.watchLog, clock, { source: "submit", line: `FORWARDED ${pane} -> ${to}: ${pane} was frozen by a handover; the text goes to the session that replaced it` });
  const result = await submitText(paneKeys(run, clock, config, to, text), clock, text);
  if (result.status === "NOT_SUBMITTED") watchLog(config.watchLog, clock, { source: "submit", line: `NOT_SUBMITTED ${to} ${result.reason}` });
  return { ...result, pane: to };
};

export const sendVerified = async (run: Runner, clock: Clock, config: DoriConfig, pane: string, text: string): Promise<boolean> =>
  (await submitToPane(run, clock, config, pane, text)).status === "SUBMITTED";
