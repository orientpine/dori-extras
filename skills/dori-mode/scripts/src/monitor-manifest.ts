import { closeSync, constants, existsSync, fstatSync, openSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { sessionDirFor } from "./session-id.ts";
import { watchOnly } from "./monitor-watch.ts";
import { foregroundOnly } from "./monitor-watch-foreground.ts";
import { shellScripts } from "./monitor-scripts.ts";

export type Launch = { readonly why: string; readonly writes: readonly string[]; readonly detached?: boolean };
export type MonitorSpec = { readonly description: string; readonly command?: string; readonly filter?: string; readonly path?: string; readonly event?: string; readonly persistent: boolean; readonly launch?: Launch; readonly ended?: string; readonly pid?: number };

type ManifestEntry = {
  readonly description?: string;
  readonly command?: string;
  readonly filter?: string;
  readonly path?: string;
  readonly event?: string;
  readonly persistent?: boolean;
  readonly suspended?: boolean;
  // omo writes null for a monitor that is not persistent: it has no expiry
  readonly expiresAt?: number | null;
  readonly runtime?: { readonly pid?: number; readonly startedAtMs?: number };
};

// omo keeps each session's monitors in <session dir>/extensions/terminal/<session id>.json
export const manifestPath = (sessionsDir: string, cwd: string, session: string): string => join(sessionDirFor(sessionsDir, cwd), "extensions", "terminal", `${session}.json`);

export const readManifest = (file: string): ManifestEntry[] => {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { monitors?: ManifestEntry[] };
    return Array.isArray(parsed.monitors) ? parsed.monitors : [];
  } catch {
    return [];
  }
};

const spec = (e: ManifestEntry): MonitorSpec => ({
  description: e.description ?? "",
  ...(e.command ? { command: e.command } : {}),
  ...(e.filter ? { filter: e.filter } : {}),
  ...(e.path ? { path: e.path } : {}),
  ...(e.event ? { event: e.event } : {}),
  persistent: !!e.persistent, ...(e.runtime?.pid !== undefined ? { pid: e.runtime.pid } : {}),
});

const running = (e: ManifestEntry, now: number): boolean => !e.suspended && (e.expiresAt == null || e.expiresAt > now) && !!(e.command || e.path);

// What a monitor command starts besides watching: a job (nohup, setsid, a lone &, systemd-run, dori heavy, tmux, screen,
// docker, sbatch, a script fed to a shell: bash -s < ci.sh, here or over ssh, port-hc-runtime's 4eae ci 2026-11-08 22:35Z) or a change (a dori command that posts or moves, kill, rm, mv, git push/commit). Armed again in a new
// session such a command starts its work again: GongDori's E7 chain watch (2026-10-20) ran "if pgrep ...; else nohup setsid
// bash bs_chain_mn.sh 400 > logs/bs_chain.out 2>&1 &; fi; tail -F logs/bs_chain.out", and once the chain had ended a
// re-arm started the 400-iteration chain again. A & counts only after output sent to a file ("job > log 2>&1 &"): a
// backgrounded check inside a watch (the lead's "( sleep 60; tail ... || echo X ) &") starts nothing; kill -0 is no work.
// DETACHED: work these start can outlive the processes the note records (workEnded), in the command or a script it reads.
const DETACHED: readonly RegExp[] = [/\bnohup\b/, /\bsetsid\b/, /\bsystemd-run\b/, /\bdisown\b/, /(?<![0-9&>])>>?\s*(?!\/dev\/null\b)[^\s;&|()<>]+(?:\s+\d?>&\d)*\s*&(?=\s|$|[;)'"])/, /\btmux\s+(?:new|send-keys|kill)/, /\bscreen\s+-d/, /\bdocker\s+(?:run|start|exec)\b/, /\bsbatch\b/];
const STARTS: readonly RegExp[] = [
  ...DETACHED.slice(0, 4), /(?<![\w.-])(?:ba|z|da|k)?sh\s+(?:-[\w-]+\s+)*-[a-z]*s[a-z]*\b(?:[^<;&|]|>&\d)*<(?!\()/, /(?<![\w.-])(?:ba|z|da|k)?sh(?:\s+-(?![\w-]*c)[\w-]+)*(?:\s+\d?>>?&?\S+)*\s*['"]?\s*0?<(?!\()/, ...DETACHED.slice(4, 5),
  /\bdori\s+(?:heavy|launch|send|type|close|claim-done|handover|ask|review|merge|thread\s+(?:reply|done))\b/, ...DETACHED.slice(5),
  /\b(?:pkill|killall|kill)\b(?!\s+-0\b)/, /\bgit\s+(?:push|commit|reset|checkout)\b/, /(?:^|[\s;&|(])(?:rm|mv)\s/,
];

const startsWork = (text: string): string | undefined => {
  for (const re of STARTS) {
    const m = re.exec(text);
    if (m) return m[0].trim().endsWith("&") ? "a background job writing a file" : m[0].endsWith("<") ? "a script run by a shell from its input (bash -s < file)" : m[0].replace(/^[\s;&|(]+/, "").trim();
  }
  return undefined;
};

export const launchOf = (command: string, home: string, read: (path: string) => string | undefined = readText): Launch | undefined => {
  if (watchOnly(command)) return undefined;
  const found = [...command.matchAll(/(?:^|[\s;&|(<'"])((?:~\/|\$HOME\/|\/)?[^\s;&|'"()<>]*\.sh)\b/g)].filter((m) => !/0?<\s*['"]?[^\s;&|'"()<>]*$/.test(command.slice(0, m.index))).map((m) => [m[1] ?? "", m.index ?? 0] as const), ops = shellScripts(command), named = [...found, ...ops.filter((op) => !op.remote && !found.some(([q]) => q === op.path)).map((op) => [op.path, 0] as const)], inputs = [...command.matchAll(/(?<![\w.-])(?:ba|z|da|k)?sh(?:\s+-(?![\w-]*c)[\w-]+)*(?:\s*\d?>>?&?\s*(?:'[^']*'|"[^"]*"|[^\s;&|'"()<>]+)|\s+(?!\d?>>?&?)(?:'[^']*'|"[^"]*"|[^\s;&|'"()<>]+(?![^\s;&|'"()<>]*<))|\s*['"]?\s*0?<\s*['"]?(?:'[^']*'|"[^"]*"|[^\s;&|'"()<>]+))*\s*['"]?\s*0?<\s*(?:'([^']*)'|"([^"]*)"|((?:~\/|\$HOME\/|\/)?[^\s;&|'"()<>]+))/g)].map((m) => [m[1] ?? m[2] ?? m[3] ?? "", m.index ?? 0] as const), dirAt = (at: number) => /[()]/.test(command.slice(0, at)) ? "" : [...command.slice(0, at).matchAll(/\bcd\s+((?:~\/|\$HOME\/|\/|[^\s;&|'"()<>]+)[^\s;&|'"()<>]*)/g)].reduce((d, m) => { const p = m[1] ?? ""; return p.startsWith("/") || p.startsWith("~/") || p.startsWith("$HOME/") ? p : d && !d.startsWith("~/") && !d.startsWith("$HOME/") ? d.replace(/\/$/, "") + "/" + p : ""; }, ""), texts = [...named, ...inputs].map(([p, at]) => { if (ops.some((op) => op.remote && op.path === p)) return undefined; const d = dirAt(at), rel = !p.startsWith("/") && !p.startsWith("~/") && !p.startsWith("$HOME/"); return rel && d === "" ? undefined : read(((rel ? d + "/" : "") + p).replace(/^(?:~|\$HOME)\//, `${home}/`)); }), scripts = texts.map((t) => t ?? ""), unread = ops.some((op) => op.remote || texts[named.findIndex(([q]) => q === op.path)] === undefined);
  const detached = !foregroundOnly(command) || unread || texts.includes(undefined) || named.some(([p]) => !inputs.some(([q]) => q === p)) || inputs.length > 0 || (command.match(/</g)?.length ?? 0) > 1 || [...named, ...inputs].some(([p]) => !/^(?:\/|~\/|\$HOME\/)/.test(p)) || (command.match(/</g)?.length ?? 0) > inputs.length || /\|\s*(?:\S*\/)?(?:ba|z|da|k)?sh\b/.test(command) || [command, ...scripts].some((t) => DETACHED.some((re) => re.test(t)) || /[^&>]&(?=\s|$|[;)'"])/.test(t));
  const why = startsWork(command) ?? scripts.map(startsWork).find(Boolean) ?? (unread || texts.includes(undefined) ? "a script the handover cannot read" : "a command that is not one of the plain watch shapes");
  const writes = [...new Set([...command.matchAll(/(?:(?<![0-9&>])>>?|\btee\s+(?:-a\s+)?)\s*([^\s;&|'"()>]+)/g)].map((m) => m[1] ?? "").filter((f) => f && f !== "/dev/null"))];
  return { why, writes, detached };
};

// Every watch the old session still runs, persistent or not (a command whose recorded process is gone is left out); the new
// session runs each one but a path watch marked ended (endedWatch), and one that starts work (launch) as a watch-only one.
export const liveMonitors = (entries: readonly ManifestEntry[], now: number, alive: (pid: number) => boolean, home: string): MonitorSpec[] =>
  entries.filter((e) => running(e, now) && (!!e.path || e.runtime?.pid === undefined || alive(e.runtime.pid))).map((e) => {
    const s = spec(e);
    const ended = endedWatch(e);
    const launch = s.command && !rearmable(s.description) ? launchOf(s.command, home) : undefined;
    return { ...s, ...(launch ? { launch } : {}), ...(ended ? { ended } : {}) };
  });

// The work a monitor that starts work (launch) still runs: the processes under its command besides the readers it follows
// the work with (tail, grep). They are in the old session's process tree, so closing that session ends them (GongDori's
const endedWatch = (m: { readonly path?: string; readonly event?: string }, exists: (path: string) => boolean = existsSync): string | undefined =>
  !m.path ? undefined
    : !exists(dirname(m.path)) ? `its folder ${dirname(m.path)} is gone, so omo cannot watch it`
    : (m.event ?? "create") === "create" && exists(m.path) ? `its file ${m.path} is there already`
    : undefined;

const rearmable = (description: string | undefined): boolean => /\s\[rearm\]$/.test(description ?? "");
const readText = (path: string): string | undefined => {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    const stat = fstatSync(fd);
    return stat.isFile() && stat.size <= 1 << 20 ? readFileSync(fd, "utf8") : undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
};
