import {
  chmodSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { isShadow } from "../inbox/contract.ts";
import { parseRef, record, refText, runtime } from "./runtime.ts";
import type { Ref, Run } from "./runtime.ts";
import { lastTurns, liveSession, stallNews } from "./stall.ts";

type Env = Readonly<Record<string, string | undefined>>;
type Check = {
  readonly env: Env;
  readonly run: Run;
  readonly now: () => number;
  readonly print: (line: string) => void;
  readonly dryRun?: boolean;
  /** Pids of live agent sessions whose working directory is `cwd`; default scans /proc. */
  readonly liveAgentsIn?: (cwd: string) => number[];
};

// An omo session's memory is chosen by its working directory, so a second lead there would write the same memory.
const AGENT_ARGV = /senpi\/dist\/bundle\/cli\.js|(^|\/)omo(\s|$)/;
export function procAgentsIn(cwd: string): number[] {
  const pids: number[] = [];
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      if (readlinkSync(`/proc/${entry}/cwd`) !== cwd) continue;
      if (AGENT_ARGV.test(readFileSync(`/proc/${entry}/cmdline`, "utf8").replaceAll("\0", " "))) pids.push(Number(entry));
    } catch {
      // A process that exited or belongs to another user is not this user's live agent.
    }
  }
  return pids;
}

type Outage = {
  readonly since: number;
  readonly attempts: number;
  readonly lastAttempt: number;
  readonly gaveUp: boolean;
  readonly pending?: { readonly replaces: string; readonly ref: string };
};

const shq = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
const date = (ms: number) => new Date(ms).toISOString();
const integer = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

function numberSetting(env: Env, key: string, fallback: number, scale = 1): number {
  const raw = env[key];
  const value = raw === undefined ? fallback : raw.trim() === "" ? NaN : Number(raw);
  if (value < 0 || !Number.isFinite(value * scale) || (scale === 1 && !integer(value))) {
    throw new Error(`invalid ${key}`);
  }
  return value * scale;
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    if (e instanceof Error && "code" in e && e.code === "ENOENT") return undefined;
    throw e;
  }
}

function readOutage(path: string): Outage | undefined {
  const raw = readJson(path);
  if (raw === undefined) return undefined;
  const values = record(raw);
  const since = values?.["since"];
  const attempts = values?.["attempts"];
  const lastAttempt = values?.["lastAttempt"];
  const gaveUp = values?.["gaveUp"];
  if (!integer(since) || !integer(attempts) || !integer(lastAttempt) || typeof gaveUp !== "boolean") {
    throw new Error("invalid keeper outage state");
  }
  if (values?.["pending"] === undefined) return { since, attempts, lastAttempt, gaveUp };
  const pending = record(values["pending"]);
  const replaces = refText(parseRef(pending?.["replaces"]));
  const ref = refText(parseRef(pending?.["ref"]));
  return { since, attempts, lastAttempt, gaveUp, pending: { replaces, ref } };
}

function leadRef(home: string): Ref | undefined {
  const roles = readJson(join(home, "roles.json"));
  if (roles === undefined) return undefined;
  const data = record(roles);
  if (!data) throw new Error("invalid roles.json");
  return data["lead"] === undefined ? undefined : parseRef(data["lead"]);
}

/**
 * The fork config's `leadPane` (its session watch and doriterm read it) follows the registered lead, so a lead the
 * keeper or anyone else replaced is not left pointing at the old pane. Only that key changes; the real file (a symlink
 * is followed, not replaced) is rewritten atomically, its temp copy never more permissive than the file's own mode.
 */
function followLead(env: Env, lead: Ref, print: (line: string) => void): void {
  const setting = env["KEEPER_FORK_CONFIG"];
  if (!setting) return;
  const path = realpathSync(setting);
  const text = readFileSync(path, "utf8");
  const config = record(JSON.parse(text));
  if (!config) throw new Error("invalid KEEPER_FORK_CONFIG");
  const ref = refText(lead);
  if (config["leadPane"] === ref) return;
  const mode = statSync(path).mode & 0o7777;
  const tmp = `${path}.keeper-${process.pid}-${Date.now()}.tmp`;
  try {
    // Created with the file's mode (the umask can only narrow it), then set to exactly that mode before the rename.
    writeFileSync(tmp, JSON.stringify({ ...config, leadPane: ref }, null, 2) + (text.endsWith("\n") ? "\n" : ""),
      { mode, flag: "wx" });
    chmodSync(tmp, mode);
    renameSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
  print(`KEEPER_LEADPANE ${typeof config["leadPane"] === "string" ? config["leadPane"] : "-"} -> ${ref}`);
}

function leadLaunch(env: Env, home: string, cli: string) {
  const upstream = dirname(dirname(cli));
  const dori = env["DORI_CMD"] ?? `DORI_HOME=${shq(home)} bun ${shq(cli)}`;
  const agent = env["DORI_AGENT_CMD"] ?? "omo";
  const source = join(env["DORI_PROMPTS_DIR"] || join(upstream, "prompts"), "lead.md");
  const rendered = readFileSync(source, "utf8").replace(/\{\{(\w+)\}\}/g, (match, key: string) =>
    key === "dori" ? dori : key === "qaBrief" ? join(upstream, "examples", "brief.md") : match,
  );
  return { rendered, agent };
}

/**
 * A live lead whose every model call fails looks healthy to the probe. Prints KEEPER_STALLED instead of KEEPER_OK then,
 * and with KEEPER_OWNER_POST set tells the owner once when it starts and once when the lead answers again.
 */
async function watchAnswers(env: Env, run: Run, pid: number, stateDir: string, shadow: boolean, print: (line: string) => void) {
  const session = liveSession(env["KEEPER_SESSIONS"] || join(homedir(), ".omo/agent/sessions"), pid);
  if (!session) {
    print(`KEEPER_SESSION_UNKNOWN pid=${pid}: cannot tell whether the lead answers`);
    print("KEEPER_OK");
    return;
  }
  const mark = resolve(stateDir, "lead-stall.json");
  const told = record(readJson(mark))?.["since"];
  if (told !== undefined && !integer(told)) throw new Error("invalid lead-stall.json");
  const { episode, text } = stallNews(lastTurns(session), told);
  print(episode === undefined ? "KEEPER_OK" : `KEEPER_STALLED since ${date(episode)}`);
  const post = env["KEEPER_OWNER_POST"];
  if (shadow) return;
  if (!post && episode === undefined) rmSync(mark, { force: true });
  if (!text || !post) return;
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const file = resolve(stateDir, "lead-stall.txt");
  writeFileSync(file, text, { mode: 0o600 });
  // Marked only after the post: a failed one is tried again at the next check, with the same text.
  const sent = await run(["bun", post, "lead-stall", "--text-file", file]);
  if (sent.code !== 0) throw new Error(`KEEPER_OWNER_POST exited ${sent.code}`);
  if (episode === undefined) rmSync(mark, { force: true });
  else writeFileSync(mark, JSON.stringify({ since: episode }) + "\n", { mode: 0o600 });
  print(`KEEPER_TOLD_OWNER ${episode === undefined ? "answering again" : "stalled"}`);
}

export async function check({ env, run, now, print, dryRun, liveAgentsIn = procAgentsIn }: Check): Promise<void> {
  const homeSetting = env["DORI_HOME"];
  const cliSetting = env["DORI_UPSTREAM_CLI"];
  const stateDir = env["DORI_TOOLS_STATE"];
  if (!homeSetting || !cliSetting || !stateDir) throw new Error("set DORI_HOME, DORI_UPSTREAM_CLI, and DORI_TOOLS_STATE");
  const home = resolve(homeSetting);
  const cli = resolve(cliSetting);
  const mark = resolve(stateDir, "keeper.json");
  const shadow = dryRun || isShadow(env);
  const grace = numberSetting(env, "KEEPER_GRACE_MIN", 2, 60_000);
  const retry = numberSetting(env, "KEEPER_RETRY_MIN", 10, 60_000);
  const max = numberSetting(env, "KEEPER_MAX", 3);
  const save = (outage: Outage) => {
    mkdirSync(dirname(mark), { recursive: true, mode: 0o700 });
    const tmp = `${mark}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(outage) + "\n", { mode: 0o600 });
    renameSync(tmp, mark);
  };
  const rt = runtime(run, env, home);
  const old = leadRef(home);
  const seen = old ? await rt.probe(old) : { alive: false };
  if (seen.alive && old) {
    if (!shadow) {
      rmSync(mark, { force: true });
      followLead(env, old, print);
    }
    if (seen.pid === undefined) print("KEEPER_OK");
    else await watchAnswers(env, run, seen.pid, stateDir, shadow, print);
    return;
  }

  const t = now();
  const previous = readOutage(mark);
  const outage = previous ?? { since: t, attempts: 0, lastAttempt: 0, gaveUp: false };
  print(`KEEPER_DOWN since ${date(outage.since)}`);
  if (!shadow && !previous) save(outage);

  const cwd = resolve(env["KEEPER_CWD"] || seen.cwd || process.cwd());
  const next = Math.max(outage.since + grace, outage.attempts ? outage.lastAttempt + retry : 0);
  const reason = !old ? "no registered lead ref"
    : outage.gaveUp || outage.attempts >= max ? "retry limit reached"
    : t < next ? `eligible at ${date(next)}` : "eligible now";
  if (shadow) {
    print(`KEEPER_PLAN ${old ? `start lead on ${old.runtime} in ${cwd}, then role lead <ref>` : "no restart"} (${reason})`);
    return;
  }
  if (!old || outage.gaveUp || t < next) return;
  if (outage.attempts >= max) {
    save({ ...outage, gaveUp: true });
    print("KEEPER_GAVE_UP");
    return;
  }

  const oldText = refText(old);
  const staged = outage.pending?.replaces === oldText ? parseRef(outage.pending.ref) : undefined;
  const candidate = staged && (await rt.probe(staged)).alive ? staged : undefined;
  // Check again after the probe, before consuming the attempt or launching.
  const current = () => {
    const registered = leadRef(home);
    return registered && refText(registered) === oldText;
  };
  if (!current()) throw new Error("lead registration changed during the check");
  const busy = candidate ? [] : liveAgentsIn(cwd);
  if (busy.length > 0) {
    print(`KEEPER_REFUSED live agent in ${cwd} pid=${busy.join(",")}: not starting a second lead on the same memory`);
    return;
  }
  const attempt = { ...outage, attempts: outage.attempts + 1, lastAttempt: now(), pending: undefined };
  save(attempt);
  let started = candidate;
  if (!started) {
    const { rendered, agent } = leadLaunch(env, home, cli);
    const prompt = resolve(stateDir, "lead.md");
    writeFileSync(prompt, rendered, { mode: 0o600 });
    started = await rt.open(old.runtime, { cwd, command: `${agent} --append-system-prompt ${shq(prompt)}` });
  }
  const ref = refText(started);
  save({ ...attempt, pending: { replaces: oldText, ref } });
  if (!current()) throw new Error(`lead registration changed before registering ${ref}`);
  const result = await run(["bun", cli, "role", "lead", ref]);
  if (result.code !== 0) throw new Error(`upstream role lead ${ref} exited ${result.code}`);
  save(attempt);
  print(`KEEPER_STARTED ${ref}`);
  followLead(env, started, print);
}

if (import.meta.main) {
  try {
    const [command, ...flags] = process.argv.slice(2);
    if (command !== "check" || (flags.length > 0 && (flags.length !== 1 || flags[0] !== "--dry-run"))) {
      throw new Error("usage: bun src/keeper/main.ts check [--dry-run]");
    }
    await check({
      env: process.env,
      dryRun: flags.length === 1,
      now: Date.now,
      print: console.log,
      run: async (argv) => {
        const child = Bun.spawn([...argv], {
          env: { ...process.env, DORI_HOME: resolve(process.env["DORI_HOME"] || ".") },
          signal: AbortSignal.timeout(30_000),
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
        });
        const [code, stdout, stderr] = await Promise.all([
          child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
        ]);
        return { code, stdout, stderr };
      },
    });
  } catch (e) {
    console.error(`KEEPER_ERROR ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  }
}
