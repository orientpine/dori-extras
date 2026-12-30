#!/usr/bin/env bun
// MooDori's workhours VPN keep: on the owner's work PC (Windows, reached over ssh) the Secuway SSL VPN stays logged in
// on weekdays 08-20 KST. Every minute it reads the VPN state from the agent's sslvpn.log; when down it tries to log in
// through the existing Edge over CDP before restarting the agent and Edge through their scheduled tasks. Off unless enabled.
// Secrets never pass through here as text to print: the account comes from credsCommand's stdout, the MOTP key from a file.
import { createHmac } from "node:crypto";
import { existsSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { answerSso, granted, lockPath, markNeed, needed, needVpn, pageSocket, readyPath, socketPath, ssoRequestPath, ssoRequestWaiting, ssoResultPath, tryEdgeLock } from "./vault-edge.ts";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { envFilePath, loadEnvFile } from "../../scripts/src/config.ts";
import { appendInboxRow } from "../../scripts/src/inbox-append.ts";
import { realClock, run, type Clock, type Runner } from "../../scripts/src/run.ts";

export type KeepOptions = {
  readonly pcSsh: string; // ssh destination of the owner's PC, e.g. user@host
  readonly vpnUrl: string; // the VPN portal's login page
  readonly credsCommand: readonly string[]; // argv whose stdout is the VPN id, a newline, the password
  readonly motpFile: string; // JSON file {"secret": "<hex>"} of the MOTP (TOTP HMAC-SHA256, 6 digits, 30 s) key
  readonly secuwayTask: string;
  readonly edgeTask: string;
  readonly edgeProfile: string; // the folder name of MooDori's Edge --user-data-dir, so only that Edge is restarted
  readonly edgePort: number; // Edge's remote debugging port on the PC
  readonly cdpPort: number; // the local end of the ssh tunnel to it
  readonly days: readonly number[]; // 0 = Sunday, in timeZone
  readonly hours: readonly [number, number]; // [from, to): 8, 20 = 08:00 to 19:59
  readonly timeZone: string;
  readonly intervalMs: number;
  readonly maxFails: number;
  readonly restMs: number;
  readonly pauseFile: string;
  readonly inbox: string; // the Dori's inbox: a stop appends one vpn-keep-stop row there for the lead
  // on demand: log in only while work needs the VPN (vault-edge.ts needed), at most maxLoginsPerDay times a day
  readonly onDemand?: true;
  readonly maxLoginsPerDay?: number;
};
export type KeepConfig = { readonly on: false; readonly reason: string } | { readonly on: true; readonly options: KeepOptions };

const tilde = (path: string, home: string): string => (path.startsWith("~/") ? join(home, path.slice(2)) : path);
const str = (doc: Record<string, unknown>, key: string, fallback?: string): string => {
  const v = doc[key] ?? fallback;
  if (typeof v !== "string" || !v) throw new Error(`${key} must be a non-empty string`);
  return v;
};
const num = (doc: Record<string, unknown>, key: string, fallback: number): number => {
  const v = doc[key] ?? fallback;
  if (typeof v !== "number" || !Number.isInteger(v) || v <= 0) throw new Error(`${key} must be a positive integer`);
  return v;
};

// Any config that is not enabled: true is off. An enabled config with a missing or wrong value throws.
export const keepConfig = (raw: unknown, home: string = homedir(), env: Record<string, string | undefined> = process.env): KeepConfig => {
  if (raw === undefined) return { on: false, reason: "no config file" };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("config must be a JSON object");
  const doc = raw as Record<string, unknown>;
  if (doc["enabled"] !== true) return { on: false, reason: "enabled is not true" };
  const creds = doc["credsCommand"];
  if (!Array.isArray(creds) || !creds.length || !creds.every((a) => typeof a === "string")) throw new Error("credsCommand must be a non-empty argv array");
  const days = doc["days"] ?? [1, 2, 3, 4, 5];
  if (!Array.isArray(days) || !days.every((d) => Number.isInteger(d) && d >= 0 && d <= 6)) throw new Error("days must be weekday numbers 0-6");
  const hours = doc["hours"] ?? [8, 20];
  if (!Array.isArray(hours) || hours.length !== 2 || !hours.every((h) => Number.isInteger(h) && h >= 0 && h <= 24) || hours[0] >= hours[1]) throw new Error("hours must be [from, to) with 0 <= from < to <= 24");
  const timeZone = str(doc, "timeZone", "Asia/Seoul");
  new Intl.DateTimeFormat("en-US", { timeZone }); // throws on an unknown zone
  return {
    on: true,
    options: {
      pcSsh: str(doc, "pcSsh"),
      vpnUrl: str(doc, "vpnUrl"),
      credsCommand: creds as string[],
      motpFile: tilde(str(doc, "motpFile"), home),
      secuwayTask: str(doc, "secuwayTask", "moodori-secuway"),
      edgeTask: str(doc, "edgeTask", "moodori-edge"),
      edgeProfile: str(doc, "edgeProfile", "moodori-edge"),
      edgePort: num(doc, "edgePort", 9222),
      cdpPort: num(doc, "cdpPort", 9224),
      days: days as number[],
      hours: [hours[0], hours[1]],
      timeZone,
      intervalMs: num(doc, "intervalMs", 60_000),
      maxFails: num(doc, "maxFails", 3),
      restMs: num(doc, "restMs", 15 * 60_000),
      pauseFile: tilde(str(doc, "pauseFile", "/tmp/moodori-vpn-keep.pause"), home),
      // the same default as the other inbox writers (kakao-watch, upstream-watch)
      inbox: tilde(str(doc, "inbox", env["DORI_DISCORD_INBOX"] || join(env["DORI_STATE_DIR"] || join(home, ".dori", "state"), "discord", "inbox.jsonl")), home),
      ...(doc["onDemand"] === true ? { onDemand: true as const, maxLoginsPerDay: num(doc, "maxLoginsPerDay", 16) } : {}),
    },
  };
};

const WEEKDAY: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
export const inWindow = (now: Date, o: Pick<KeepOptions, "days" | "hours" | "timeZone">): boolean => {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: o.timeZone, weekday: "short", hour: "2-digit", hourCycle: "h23" }).formatToParts(now);
  const day = WEEKDAY[parts.find((p) => p.type === "weekday")?.value ?? ""];
  const hour = Number(parts.find((p) => p.type === "hour")?.value);
  return day !== undefined && o.days.includes(day) && hour >= o.hours[0] && hour < o.hours[1];
};

// The one gate for logging in, publishing the ready file and the vault reads: the window, or root's live grant
// (vault-edge.ts granted). Nothing else about a round changes under a grant.
export const inWindowOrGranted = (now: Date, o: Pick<KeepOptions, "days" | "hours" | "timeZone">, grant: (nowMs: number) => boolean = granted): boolean =>
  inWindow(now, o) || grant(now.getTime());

// A vault read runs only inside the window or a grant, without a pause file, and while the ready file names a live
// keeper of the vault unit (a stale permit after a service stop or rollback is not a usable session).
export const vaultReadAllowed = (o: KeepOptions, now: Date, grant: (nowMs: number) => boolean = granted, ready = readyPath,
  cgroupOf = (pid: number) => readFileSync(`/proc/${pid}/cgroup`, "utf8")): boolean => {
  if (!inWindowOrGranted(now, o, grant) || existsSync(o.pauseFile)) return false;
  const pid = Number(readFileSync(ready, "utf8"));
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  return cgroupOf(pid).split("\n").some(l => l.endsWith("/dori-vault-vpn-keep.service"));
};

// The PowerShell below prints "NOLOG", or "L|" and the log's last line that is a tunnel start or stop; then the
// number of SecuwaySSL processes. The VPN is up only when that last line is a completed start and the tunnel runs.
export const STATE_PS = `$p="$env:USERPROFILE\\AppData\\LocalLow\\SecuwaySSLU21\\log\\sslvpn.log"; if(-not (Test-Path $p)){'NOLOG'} else { $l=Select-String -Path $p -Pattern "Initialization Sequence Completed|SIGTERM" | select -Last 1; 'L|' + $l.Line }; @(Get-Process SecuwaySSL -ErrorAction SilentlyContinue).Count`;
export type VpnState = "UP" | "DOWN" | "NOLOG" | "UNREACHABLE";
// The Secuway agent as the portal's agent check sees it (client/js/sslajax.js): its local port answers JSONP to
// ajaxvalue.jsp?sslvpn=1 with sslvpn1 = the empty string AES-ECB-encrypted under the page's fixed key, and the page goes
// on to login.jsp only when that answer has checkdriver "1". Read with the PC's own curl (Windows PowerShell's TLS
// cannot reach the agent's port) next to whether SecuwayUPort runs at all.
const AGENT_CHECK = "https://127.0.0.1:34028/ajaxvalue.jsp?callback=sslcallback&sslvpn=1&sslvpn1=dJLpR8IrzYQ28tCXFFvxvQ==";
export const AGENT_PS = `$p = [bool](Get-Process SecuwayUPort -ErrorAction SilentlyContinue); 'P|' + $p; if ($p) { 'B|' + ((& curl.exe -sk --noproxy '*' --max-time 3 '${AGENT_CHECK}') 2>$null) }; exit 0`;
export type AgentState = "ready" | "not ready" | "no answer" | "gone" | "unreachable";
export const agentFrom = (out: string): AgentState => {
  const lines = out.split(/\r?\n/).map((l) => l.replace(/\r/g, ""));
  const running = lines.find((l) => /^P\|(True|False)\s*$/.test(l))?.slice(2).trim();
  if (!running) return "unreachable";
  if (running === "False") return "gone";
  const body = lines.find((l) => l.startsWith("B|"))?.slice(2) ?? "";
  if (!body.includes("sslcallback(")) return "no answer";
  return /"checkdriver"\s*:\s*"1"/.test(body) ? "ready" : "not ready";
};
// An agent started by its task crashed on start twice in a row on 2026-12-11 (09:06 and 09:11 KST, c0000005 at
// 0x129f3) and lived on the third start: an agent gone on two looks in a row is started again, AGENT_STARTS starts at
// most. The restart waits for checkdriver "1" up to AGENT_CHECKS looks AGENT_EVERY_MS apart (each look is one ssh
// call), ends at a look the PC does not answer, then the login goes on regardless.
export const AGENT_STARTS = 3;
const AGENT_CHECKS = 12;
const AGENT_EVERY_MS = 2000;

export const vpnState = (out: string): VpnState => {
  const [line = "", count = ""] = out.trim().split(/\r?\n/);
  if (line === "NOLOG") return "NOLOG";
  if (!line.startsWith("L|") || !/^\d+$/.test(count.trim())) return "UNREACHABLE";
  return line.includes("Initialization Sequence Completed") && Number(count) > 0 ? "UP" : "DOWN";
};

// A relogin is judged by the connection itself, not by the portal page: the PowerShell below prints "C|" and
// sslvpn.log's last tunnel start or stop line ("NOLOG" without a log), the PC's UTC offset in minutes (the log's
// times are the PC's local time), and "T|True" when the portal's port 443 opens from the PC.
export const linkPs = (host: string): string => `$q="$env:USERPROFILE\\AppData\\LocalLow\\SecuwaySSLU21\\log\\sslvpn.log"; if(-not (Test-Path $q)){'NOLOG'} else { $l=Select-String -Path $q -Pattern "Initialization Sequence Completed|SIGTERM" | select -Last 1; 'C|' + $l.Line }; [int][TimeZoneInfo]::Local.GetUtcOffset((Get-Date)).TotalMinutes; $c=New-Object Net.Sockets.TcpClient; try{$ok=$c.ConnectAsync(${psQuote(host)},443).Wait(4000)}catch{$ok=$false}; $c.Close(); 'T|' + $ok`;
const UNREACHABLE_LINK = { up: false, unreachable: true } as const;
export type Link = { readonly up: true; readonly at: number } | { readonly up: false; readonly why: string } | typeof UNREACHABLE_LINK;
// Up when that last line is a Completed start written at or after since (the round's start, in ms) and 443 opens.
export const linkFrom = (out: string, since: number): Link => {
  const [line = "", offset = "", port = ""] = out.trim().split(/\r?\n/);
  if (line === "NOLOG") return { up: false, why: "no sslvpn.log" };
  if (!line.startsWith("C|") || !/^-?\d+$/.test(offset) || !/^T\|(True|False)$/.test(port)) return UNREACHABLE_LINK;
  const m = /^C\|(\d{4})-(\d\d)-(\d\d) (\d\d):(\d\d):(\d\d) Initialization Sequence Completed/.exec(line);
  if (!m) return { up: false, why: "no Completed start after the last stop" };
  const [y, mo, d, h, mi, s] = m.slice(1).map(Number) as [number, number, number, number, number, number];
  const at = Date.UTC(y, mo - 1, d, h, mi, s) - Number(offset) * 60_000;
  if (at < Math.floor(since / 1000) * 1000) return { up: false, why: `last Completed ${new Date(at).toISOString()} is before the round began` };
  return port === "T|True" ? { up: true, at } : { up: false, why: "portal 443 closed" };
};

// RFC 6238 TOTP with HMAC-SHA256, 6 digits, 30 s steps
export const totp = (secretHex: string, nowMs: number): string => {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(nowMs / 1000 / 30)));
  const h = createHmac("sha256", Buffer.from(secretHex, "hex")).update(counter).digest();
  const o = (h[h.length - 1] ?? 0) & 15;
  const n = (((h[o] ?? 0) & 127) << 24) | ((h[o + 1] ?? 0) << 16) | ((h[o + 2] ?? 0) << 8) | (h[o + 3] ?? 0);
  return String(n % 1e6).padStart(6, "0");
};

// stdout of credsCommand: the id line, then the password line, kept byte for byte (a password may end in a space)
export const credsFrom = (out: string): [string, string] | null => {
  const [id = "", pw = ""] = out.split(/\r?\n/);
  return id && pw ? [id, pw] : null;
};

// stopped: a stop whose pauseFile could not be written; it holds for as long as this keep runs (review 1 of #519)
// ssoFails: SSO logins that failed before the account was sent, in a row; ssoLast: when the last SSO login began
export type KeepState = { fails: number; stopped?: boolean; pcUnreachable?: boolean; ssoFails?: number; ssoLast?: number; throttleChecked?: boolean; logins?: LoginDay };
// VPN logins that sent the account, for the daily cap: the day in timeZone, how many, and whether the cap was told
export type LoginDay = { readonly day: string; readonly count: number; readonly told?: boolean };
export type KeepDeps = {
  readonly paused: () => Promise<boolean>;
  readonly state: () => Promise<VpnState>;
  readonly link: (since: number) => Promise<Link>;
  readonly ensureAgents: (mode?: "existing-edge" | "after-agent-restart") => Promise<void>;
  readonly login: (shortWait?: boolean) => Promise<string>; // "OK", "no login page", or why it failed
  readonly sent: () => boolean; // whether the last login got as far as the login button, so the portal has the account
  readonly diag?: () => LoginDiag | undefined; // what the last login saw (counts, path classes, seconds only)
  readonly stop: (why: string) => Promise<void>; // writes pauseFile: no check logs in again until someone removes it
  readonly restartAgent: () => Promise<void>;
  readonly edgeThrottled?: () => Promise<boolean>; // MooDori's Edge runs without the EDGE_NO_THROTTLE flags
  readonly restartEdge: () => Promise<void>;
  readonly wait: (ms: number) => Promise<void>;
  readonly log: (line: string) => void;
  readonly granted?: (nowMs: number) => boolean; // root's window grant (default: vault-edge.ts granted)
  readonly needed?: (nowMs: number) => boolean; // on demand: work needs the VPN now (default: vault-edge.ts needed)
  readonly markNeed?: (nowMs: number) => void;
  // the day's login count, kept over a restart of the keep (default: in memory only)
  readonly logins?: { readonly read: () => LoginDay | undefined; readonly write: (day: LoginDay) => void };
  readonly ssoLogin?: () => Promise<string>; // one company SSO login in the keeper's Edge: "OK", "OK already", or why not
  readonly ssoSent?: () => boolean; // whether that login got as far as submitting the account
};

// A round counts by the connection, whatever the portal page said: once the account was sent (the login button was
// clicked, or the flow ended OK or FAIL) the link is checked every 5 s for 30 s, else once. A post-send ending with no
// dialog (no bookmark page, cert page or code field) is no answer to a wrong password or code, which the portal gives
// as a dialog; the link then gets 120 s before any pause (vpn-keep.log 2026-12-10: RELOGIN OK connected ... (portal
// flow: FAIL) in 3 of 4 reconnects, the link up 15-21 s after the drop).
export const UP_CHECKS = 6;
export const QUIET_UP_CHECKS = 24;
export const UP_EVERY_MS = 5000;
const linkBack = async (d: KeepDeps, since: number, sent: boolean, checks = UP_CHECKS): Promise<Link> => {
  let link: Link = { up: false, why: "not checked" };
  for (let i = 0; i < (sent ? checks : 1); i++) {
    if (sent) await d.wait(UP_EVERY_MS);
    link = await d.link(since).catch(() => UNREACHABLE_LINK);
    if (link.up || "unreachable" in link) return link;
  }
  return link;
};

// Only messages constructed from trusted keeper text (not remote output) may reach the log.
class KeeperLoginError extends Error {}
const loginError = (error: unknown, fallback: string): string =>
  `ERR ${error instanceof KeeperLoginError ? error.message : fallback}`;

// One check; returns how long to wait before the next. A login that throws counts as a failed attempt, so a broken
// path (tunnel, page) still stops at maxFails instead of trying the account every minute.
export async function keepTick(o: KeepOptions, s: KeepState, d: KeepDeps, now: Date, onHealthy?: () => void): Promise<number> {
  if (!inWindowOrGranted(now, o, d.granted) || s.stopped || (await d.paused())) return o.intervalMs;
  if (o.onDemand && !(d.needed ?? needed)(now.getTime())) return o.intervalMs; // nobody needs it: not even a look at the PC
  const unreachable = () => {
    if (!s.pcUnreachable) d.log("PC_UNREACHABLE");
    s.pcUnreachable = true;
    return o.intervalMs;
  };
  const state = await d.state();
  if (state === "UNREACHABLE") return unreachable();
  if (s.pcUnreachable) {
    d.log("PC_REACHABLE");
    delete s.pcUnreachable;
  }
  if (state === "UP") {
    if (s.fails) d.log(`UP after ${s.fails} failed round${s.fails > 1 ? "s" : ""}`);
    s.fails = 0; // a recovery (by hand too) ends the run of failed rounds
    onHealthy?.();
    return o.intervalMs;
  }
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: o.timeZone }).format(now);
  // the higher of the file's and the memory's count: a file that cannot be written must not let the count stand still
  const logins = [d.logins?.read(), s.logins].reduce<LoginDay>((most, l) => (l?.day === day && l.count >= most.count ? { ...l, ...(most.told ? { told: true } : {}) } : most), { day, count: 0 });
  const keepLogins = (next: LoginDay) => {
    s.logins = next;
    try { d.logins?.write(next); }
    catch (e) { d.log(`LOGIN_COUNT_NOT_SAVED ${e instanceof Error ? e.message : String(e)}`); } // never in the way of a STOP
  };
  if (o.maxLoginsPerDay !== undefined && logins.count >= o.maxLoginsPerDay) {
    // GIVEUP: the word the lead's alert watches for
    if (logins.told) return o.intervalMs;
    d.log(`GIVEUP ${logins.count} VPN logins today, the daily limit: no more until midnight (${o.timeZone}), then by itself again; a higher maxLoginsPerDay lifts it at once`);
    keepLogins({ ...logins, told: true });
    return o.intervalMs;
  }
  const direct = state !== "NOLOG";
  d.log(state);
  let dialogs: number | undefined; // the last login's dialog count; unknown keeps the 30 s window
  const attempt = async (prepare?: () => Promise<void>, shortWait = false): Promise<string> => {
    dialogs = undefined;
    try {
      await prepare?.();
    } catch (error) {
      return loginError(error, "Windows preparation failed");
    }
    let result: string;
    try {
      const raw = await d.login(shortWait);
      // Portal dialogs can echo what was typed. Only carry their result category into logs and pauseFile.
      result = raw.startsWith("FAIL ") ? "FAIL" : raw.startsWith("no cert ") ? "no cert" : raw;
    } catch (error) {
      result = loginError(error, "CDP/page failure");
    }
    const seen = d.diag?.();
    dialogs = seen?.dialogs;
    if (result !== "OK" && seen) d.log(diagLine(seen));
    return result;
  };
  let r = await attempt(() => d.ensureAgents(direct ? "existing-edge" : undefined), direct);
  let link: Link | undefined;
  const quiet = () => d.sent() && dialogs === 0 && (r === "FAIL" || r === "no cert" || r === "no otp field");
  const verify = () => linkBack(d, now.getTime(), r === "OK" || r.startsWith("FAIL") || d.sent(), quiet() ? QUIET_UP_CHECKS : UP_CHECKS);
  const canRetry = () => r !== "OK" && !d.sent();
  if (direct) {
    if (!canRetry()) link = await verify();
    d.log(`RELOGIN_DIRECT ${link?.up ? "OK" : "FAIL"}`);
    // one look per keeper run: the flags change only with the task and a new Edge
    if (r === "no login page" && !s.throttleChecked && d.edgeThrottled) {
      s.throttleChecked = true;
      if (await d.edgeThrottled().catch(() => false)) d.log("EDGE_THROTTLED");
    }
  }
  if (r === "no login page" && canRetry() && !(await d.paused())) {
    d.log("AGENT_RESTART");
    r = await attempt(async () => { await d.restartAgent(); if (direct) await d.ensureAgents("after-agent-restart"); });
    // An Edge that was open before the drop keeps its portal tab on the agent check page (activexloading) after the
    // agent restart; only that Edge started again moves on to login.jsp. Once a round, so maxFails still bounds it.
    if (r === "no login page" && canRetry() && !(await d.paused())) {
      d.log("VPN_EDGE_RESTART");
      r = await attempt(d.restartEdge);
    }
  } else if (canRetry() && !(await d.paused())) r = await attempt(direct ? () => d.ensureAgents() : undefined);
  if (d.sent() || r === "OK") keepLogins({ day, count: logins.count + 1 });
  link ??= await verify();
  const verificationLost = "unreachable" in link;
  const failedAfterSend = d.sent() && (r !== "OK" || verificationLost);
  if (link.up) r = r === "OK" ? "OK" : `OK connected ${new Date(link.at).toISOString()} (portal flow: ${r.trim()})`;
  else if ("unreachable" in link) {
    r = failedAfterSend
      ? `${r === "OK" ? "ERR portal OK" : r} (PC unreachable during link verification)`
      : "ERR PC unreachable during link verification";
  }
  else if (r === "OK") r = `OK portal, VPN still down after ${(UP_CHECKS * UP_EVERY_MS) / 1000} s (${link.why})`;
  d.log(`RELOGIN ${r}`);
  // The portal got the account (or the MOTP code) and the round still failed: maybe a wrong password or code, which the
  // portal counts toward locking the account. So no check logs in again until someone looked and removed pauseFile.
  if (failedAfterSend && !link.up) {
    const unsaved = await d.stop(`RELOGIN ${r}`).then(() => "", (e: unknown) => (e instanceof Error ? e.message : String(e)));
    if (unsaved) {
      s.stopped = true; // fail closed: no pauseFile, so this keep itself logs in no more
      d.log(`STOP_NOT_SAVED ${o.pauseFile} (${unsaved}): the account was sent and the VPN did not come up; no login until this keep is restarted`);
    } else d.log(`STOP the account was sent and the VPN did not come up; no login until ${o.pauseFile} is removed`);
    s.fails = 0;
    return o.intervalMs;
  }
  s.fails = link.up ? 0 : s.fails + 1;
  if (link.up) onHealthy?.();
  if (s.fails < o.maxFails) return o.intervalMs;
  d.log(`GIVEUP after ${s.fails} fails, resting ${Math.round(o.restMs / 60_000)} min`);
  s.fails = 0;
  return o.restMs;
}

// What a VPN login saw, for one log line when it does not end OK: the dialog count, the path classes of the last frame
// tree it read and the ms from its start to each step. Never a dialog's text, a URL or anything typed.
export const FRAME_CLASSES = ["login.jsp", "flag3_cert", "bookmark", "about:blank", "other"] as const;
export type FrameClass = (typeof FRAME_CLASSES)[number];
const LOGIN_STEPS = ["page", "account", "cert", "code", "end"] as const;
export type LoginDiag = { readonly t0: number; dialogs: number; frames: FrameClass[]; readonly at: Partial<Record<(typeof LOGIN_STEPS)[number], number>> };
export const newDiag = (t0: number): LoginDiag => ({ t0, dialogs: 0, frames: [], at: {} });
export const frameClass = (url: string): FrameClass => {
  if (url === "about:blank") return "about:blank";
  let path: string;
  try { path = new URL(url).pathname; } catch { return "other"; }
  return /login\.jsp/.test(path) ? "login.jsp" : /flag3_cert/.test(path) ? "flag3_cert" : /bookmark/.test(path) ? "bookmark" : "other";
};
// Built from fixed tokens only, whatever the record holds.
export const diagLine = (g: LoginDiag): string => {
  const frames = FRAME_CLASSES.filter((c) => g.frames.includes(c));
  const secs = LOGIN_STEPS.map((s) => { const ms = g.at[s]; return `${s}=${typeof ms === "number" && Number.isFinite(ms) ? Math.round(ms / 1000) : "-"}`; });
  return `RELOGIN_DIAG dialogs=${Number.isSafeInteger(g.dialogs) ? g.dialogs : "-"} frames=${frames.join("+") || "none"} ${secs.join(" ")}`;
};

export type Send = (method: string, params?: Record<string, unknown>) => Promise<any>;
export type Cdp = { readonly send: Send; readonly dialogs: string[]; readonly close: () => void };
type Frame = { readonly id: string; readonly url: string };

// A page script that throws comes back as exceptionDetails, not as an error: make it one.
export const evalIn = async (send: Send, contextId: number, expression: string): Promise<unknown> => {
  const r = (await send("Runtime.evaluate", { expression, contextId, returnByValue: true }))?.result;
  if (!r || r.exceptionDetails) throw new Error(`page script failed: ${r?.exceptionDetails?.exception?.description ?? r?.exceptionDetails?.text ?? "no result"}`);
  return r.result?.value;
};
const world = async (send: Send, frame: Frame): Promise<number> => {
  const id = (await send("Page.createIsolatedWorld", { frameId: frame.id }))?.result?.executionContextId;
  if (typeof id !== "number") throw new KeeperLoginError("no script context in the login frame");
  return id;
};
// Types text only into the named field once it is found, emptied and focused, then checks the field holds that many
// characters; any miss throws before (or right after) typing, so a secret never goes into another field or the next step.
export const typeInto = async (send: Send, contextId: number, name: string, text: string, selector = `[name=${name}]`): Promise<void> => {
  const focused = await evalIn(send, contextId, `(()=>{const e=document.querySelector('${selector}');if(!e)return false;e.value='';e.focus();return document.activeElement===e&&e.value===''})()`);
  if (focused !== true) throw new KeeperLoginError(`${name} field not found or not focused`);
  await send("Input.insertText", { text });
  const length = await evalIn(send, contextId, `(()=>{const e=document.querySelector('${selector}');return e&&document.activeElement===e?e.value.length:-1})()`);
  // no length in the message: the log would keep the secret's length (and a field cut short at its maxlength, nearly it)
  if (length === -1) throw new KeeperLoginError(`${name} field lost focus while typing`);
  if (length !== text.length) throw new KeeperLoginError(`${name} field holds other text than was typed`);
};
const clickIn = async (send: Send, contextId: number, what: string, find: string): Promise<void> => {
  const found = await evalIn(send, contextId, `(()=>{const e=${find};if(!e)return false;setTimeout(()=>e.click(),0);return true})()`);
  if (found !== true) throw new KeeperLoginError(`${what} not found`);
};

// login.jsp loads a dozen scripts before its form, and its onload (change_select('1');init()) sets the choice back to
// PUSH, so MOTP is chosen only once the page is complete and has that choice: read every 500 ms for up to 15 s. A fixed
// 1.5 s wait chose too early right after an agent restart (vpn-keep.log 2026-11-24T23:43:05Z).
const LOGIN_READY = `(()=>{const r=document.readyState,e=document.querySelector("input[name=vxs][value='2']");return r==="complete"&&e?"ready":r+(e?"":", no MOTP choice")})()`;
const loginPage = async (send: Send, frame: Frame, clock: Clock): Promise<number> => {
  for (let i = 0; i < 30; i++) {
    await clock.sleep(500);
    const c = await world(send, frame);
    if (await evalIn(send, c, LOGIN_READY) === "ready") return c;
  }
  throw new KeeperLoginError("OTP login choice not found or not chosen (login page not ready)");
};

// The Secuway portal: agent check page -> login.jsp (account) -> flag3_cert (MOTP) -> bookmark. "OK" only at the
// bookmark page; "no login page" when the agent check page never moves on (the caller restarts the agent, then Edge).
// onSend(true) runs right before the login button is clicked: from there on the portal has the account. Only a
// login.jsp that surely has no button (onSend(false)) takes it back; any other error there still counts as sent.
// diag gets what the flow saw, however it ends.
export async function loginFlow(V: Cdp, vpnUrl: string, creds: () => Promise<[string, string]>, motp: () => string, clock: Clock, onSend: (sent: boolean) => void = () => {}, shortWait = false, diag: LoginDiag = newDiag(clock.now())): Promise<string> {
  try {
    return await portalFlow(V, vpnUrl, creds, motp, clock, onSend, shortWait, diag);
  } finally {
    diag.dialogs = V.dialogs.length;
    diag.at.end = clock.now() - diag.t0;
  }
}
async function portalFlow(V: Cdp, vpnUrl: string, creds: () => Promise<[string, string]>, motp: () => string, clock: Clock, onSend: (sent: boolean) => void, shortWait: boolean, diag: LoginDiag): Promise<string> {
  const mark = (step: "page" | "account" | "cert" | "code") => { diag.at[step] = clock.now() - diag.t0; };
  const frames = async (): Promise<Frame[]> => {
    const all: Frame[] = [];
    const walk = (f: any) => { all.push(f.frame); (f.childFrames || []).forEach(walk); };
    walk((await V.send("Page.getFrameTree")).result.frameTree);
    diag.frames = all.map((f) => frameClass(String(f?.url ?? "")));
    return all;
  };
  const waitFrame = async (re: RegExp, tries: number, everyMs: number, skip: RegExp | null = null): Promise<Frame | undefined> => {
    for (let i = 0; i < tries; i++) {
      await clock.sleep(everyMs);
      const f = (await frames()).find((x) => re.test(x.url) && !(skip && skip.test(x.url)));
      if (f) return f;
    }
    return undefined;
  };
  await V.send("Page.enable");
  const nav = (await V.send("Page.navigate", { url: vpnUrl }))?.result;
  if (nav?.errorText) throw new Error(`navigate: ${nav.errorText}`);
  const fr = await waitFrame(/login\.jsp/, shortWait ? 8 : 45, 2000, /act=1/);
  if (!fr) return "no login page";
  mark("page");
  const ctx = await loginPage(V.send, fr, clock);
  const otpChoice = await evalIn(V.send, ctx, `(()=>{const e=document.querySelector("input[name=vxs][value='2']");if(!e)return false;e.click();return e.checked===true})()`);
  if (otpChoice !== true) throw new KeeperLoginError("OTP login choice not found or not chosen");
  const [id, pw] = await creds();
  await typeInto(V.send, ctx, "userid", id);
  await typeInto(V.send, ctx, "userpw", pw);
  const left = 30 - (Math.floor(clock.now() / 1000) % 30);
  if (left < 15) await clock.sleep(left * 1000 + 500); // the code must not expire before it is sent
  // a choice set back to PUSH would send the account for a push to the owner's phone, not to the MOTP page
  if ((await evalIn(V.send, ctx, `(()=>{const e=document.querySelector("input[name=vxs][value='2']");return !!e&&e.checked})()`)) !== true) throw new KeeperLoginError("OTP login choice was set back before the login");
  onSend(true);
  await clickIn(V.send, ctx, "login button", `document.querySelector('a[href*="go("]')`).catch((e: unknown) => {
    if (e instanceof KeeperLoginError && e.message === "login button not found") onSend(false);
    throw e;
  });
  mark("account");
  const cf = await waitFrame(/flag3_cert/, 40, 500);
  if (!cf) return `no cert ${V.dialogs.join("|")}`;
  mark("cert");
  let c2 = 0;
  for (let i = 0; i < 20 && !c2; i++) {
    try {
      const c = await world(V.send, cf);
      if ((await evalIn(V.send, c, "!!document.querySelector('[name=usersms]')")) === true) c2 = c;
    } catch { /* the frame is still loading */ }
    if (!c2) await clock.sleep(300);
  }
  if (!c2) return "no otp field";
  await typeInto(V.send, c2, "usersms", motp());
  await clickIn(V.send, c2, "OTP send button", `[...document.querySelectorAll('a')].find(a=>a.innerText.trim()==='전송')`);
  mark("code");
  return (await waitFrame(/bookmark/, 15, 2000)) ? "OK" : `FAIL ${V.dialogs.join("|")}`;
}
// The company SSO (MooDori's kimm-cha-portal-login.js, ported): the login view with its OTP tab, the account and the
// MOTP code typed only into their own focused fields, the page's loginProc(), then the portal main page. "OK" only
// there ("OK already" when the session still holds); "no login page" when the view never shows its form. A lockout,
// captcha or any other dialog ends it with that category only: a dialog's text may echo what was typed.
export const SSO_URL = "https://sso.kimm.re.kr/sso/user/login/view";
export const PORTAL_MAIN = "https://portal.kimm.re.kr/prt/main";
const SSO_READY = `(()=>{const t=(document.body&&document.body.innerText)||'';if(/보안문자|자동입력 방지|captcha/i.test(t)||document.querySelector('[class*=captcha i],[id*=captcha i]'))return "captcha";return document.readyState==="complete"&&document.querySelector('#login_id')&&document.querySelector('#login_pwd')?"ready":"wait"})()`;
const OTP_SHOWN = "!!(document.querySelector('#otp_code')&&document.querySelector('#otp_code').offsetParent)";
const OTP_TAB = "[...document.querySelectorAll('a,button,li,span,div')].filter(e=>e.offsetParent&&(e.innerText||'').trim()==='OTP로그인').pop()";
const WELCOME = "/님 환영합니다/.test((document.body&&document.body.innerText)||'')";
export const ssoFailure = (dialogs: readonly string[], page = ""): string => {
  const text = `${dialogs.join("\n")}\n${page}`;
  if (/잠금|잠김|잠겼|잠긴|locked|lock out/i.test(text)) return "FAIL locked";
  if (/보안문자|자동입력 방지|captcha/i.test(text)) return "FAIL captcha";
  return dialogs.length ? "FAIL dialog" : "FAIL";
};
export async function ssoFlow(V: Cdp, creds: () => Promise<[string, string]>, motp: () => string, clock: Clock, onSend: (sent: boolean) => void = () => {}): Promise<string> {
  const top = async (): Promise<Frame> => (await V.send("Page.getFrameTree")).result.frameTree.frame;
  // loginProc() is the page's own function: it runs in the page's world, not the isolated one the fields are typed in
  const inPage = async (expression: string): Promise<unknown> => {
    const r = (await V.send("Runtime.evaluate", { expression, returnByValue: true }))?.result;
    if (!r || r.exceptionDetails) throw new KeeperLoginError("page script failed on the SSO page");
    return r.result?.value;
  };
  const pageText = async () => String(await inPage("((document.body&&document.body.innerText)||'').slice(0,2000)").catch(() => ""));
  // Once the account went, an ending without a dialog (an error page, a slow or missed hand-off) is judged by the portal
  // itself, reopened once: it greets the owner when the session is set. Only if it does not is it a post-send failure
  // (a pause); a false pause calls on the owner's hand. A dialog (wrong password, lockout, captcha, any other) is
  // judged at once, never reopened.
  const settled = async (): Promise<string> => {
    if (V.dialogs.length) return ssoFailure(V.dialogs);
    await clock.sleep(15_000);
    await V.send("Page.navigate", { url: PORTAL_MAIN });
    await clock.sleep(7000);
    if (V.dialogs.length) return ssoFailure(V.dialogs);
    if ((await top()).url.startsWith(PORTAL_MAIN) && (await inPage(WELCOME).catch(() => false)) === true) return "OK";
    return ssoFailure(V.dialogs, await pageText());
  };
  await V.send("Page.enable");
  const nav = (await V.send("Page.navigate", { url: SSO_URL }))?.result;
  if (nav?.errorText) throw new Error(`navigate: ${nav.errorText}`);
  let ctx = 0;
  let state: unknown = "wait";
  for (let i = 0; i < 30 && state === "wait"; i++) {
    await clock.sleep(500);
    const f = await top();
    if (f.url.startsWith(PORTAL_MAIN)) return "OK already";
    ctx = await world(V.send, f);
    state = await evalIn(V.send, ctx, SSO_READY);
  }
  if (state === "captcha") return "FAIL captcha";
  if (state !== "ready") return "no login page";
  // Since 2026-12-04 the view opens on its OTP tab and one loginProc() sends account and code; the tab is clicked only
  // while the code field is hidden, since clicking it again resets the fields
  if ((await evalIn(V.send, ctx, OTP_SHOWN)) !== true) {
    await clickIn(V.send, ctx, "OTP login tab", OTP_TAB);
    for (let i = 0; i < 6 && (await evalIn(V.send, ctx, OTP_SHOWN)) !== true; i++) await clock.sleep(500);
  }
  const oneStep = (await evalIn(V.send, ctx, OTP_SHOWN)) === true;
  const [id, pw] = await creds();
  await typeInto(V.send, ctx, "login_id", id, "#login_id");
  await typeInto(V.send, ctx, "login_pwd", pw, "#login_pwd");
  const fresh = async () => { const left = 30 - (Math.floor(clock.now() / 1000) % 30); if (left < 8) await clock.sleep(left * 1000 + 500); };
  if (oneStep) { await fresh(); await typeInto(V.send, ctx, "otp_code", motp(), "#otp_code"); }
  // first: nothing was sent yet, so a missing loginProc() takes the send back; on the two-step view's second call the
  // account already went
  const submit = async (first: boolean) => {
    if ((await inPage("typeof loginProc==='function'&&(setTimeout(()=>loginProc(),0),true)")) !== true) {
      if (first) onSend(false);
      throw new KeeperLoginError("the SSO login function is missing");
    }
  };
  V.dialogs.length = 0; // a dialog from before the account went (session expired) is not its answer
  onSend(true);
  await submit(true);
  if (!oneStep) {
    // the older two-step view shows the code field only after the account went
    let shown = false;
    for (let i = 0; i < 20 && !shown; i++) { await clock.sleep(700); shown = (await evalIn(V.send, ctx, OTP_SHOWN).catch(() => false)) === true; }
    if (!shown) return settled();
    await fresh();
    await typeInto(V.send, ctx, "otp_code", motp(), "#otp_code");
    await submit(false);
  }
  for (let i = 0; i < 25; i++) {
    await clock.sleep(1000);
    if ((await top()).url.startsWith(PORTAL_MAIN)) return "OK";
    if (V.dialogs.length) return ssoFailure(V.dialogs);
  }
  return settled();
}

// One SSO login a read asked for, from the keeper's round. Never while paused or stopped, outside the window, with the
// VPN down, or within SSO_GAP_MS of the last one. A failure once the account was sent, a lockout, captcha or dialog
// stops the keeper as a VPN login failure does (pauseFile; no login of either kind until a human removes it); a
// failure before that counts, and maxFails of them in a row stop it too. Answers one category the read can act on.
export const SSO_GAP_MS = 120_000;
export async function ssoTurn(o: KeepOptions, s: KeepState, d: KeepDeps, now: Date): Promise<string> {
  if (!d.ssoLogin) return "unavailable";
  if (!inWindowOrGranted(now, o, d.granted)) return "outside_window";
  if (s.stopped || (await d.paused())) return "stopped";
  if ((await d.state()) !== "UP") return "vpn_unavailable";
  if (s.ssoLast !== undefined && now.getTime() - s.ssoLast < SSO_GAP_MS) return "too_soon";
  s.ssoLast = now.getTime();
  let r: string;
  let called = false; // ssoSent() speaks of this turn's login only once it was called
  try {
    await d.ensureAgents("existing-edge");
    called = true;
    r = await d.ssoLogin();
  } catch (error) {
    r = loginError(error, "CDP/page failure");
  }
  d.log(`SSO_LOGIN ${r}`);
  if (r === "OK" || r === "OK already") {
    s.ssoFails = 0;
    return "ok";
  }
  s.ssoFails = (s.ssoFails ?? 0) + 1;
  const hard = (called && d.ssoSent?.() === true) || /^FAIL (locked|captcha|dialog)$/.test(r);
  if (!hard && s.ssoFails < o.maxFails) return "failed";
  const why = hard ? `SSO ${r}` : `SSO ${r} (${s.ssoFails} in a row)`;
  const unsaved = await d.stop(why).then(() => "", (e: unknown) => (e instanceof Error ? e.message : String(e)));
  if (unsaved) {
    s.stopped = true;
    d.log(`STOP_NOT_SAVED ${o.pauseFile} (${unsaved}): the SSO login failed; no login until this keep is restarted`);
  } else d.log(`STOP the SSO login failed; no login until ${o.pauseFile} is removed`);
  s.ssoFails = 0;
  return "stopped";
}

const timeout = <T>(p: Promise<T>, ms: number, what: string, clock: Clock): Promise<T> =>
  Promise.race([p, clock.sleep(ms).then((): never => { throw new Error(`timeout ${what}`); })]);

// The ssh tunnel this keep started. A forward keeps the PC and port it started with, so a changed config stops it.
export type TunnelProc = { readonly kill: () => void; readonly exited: Promise<number> };
export type Tunnel = { proc?: TunnelProc | undefined; key?: string | undefined };
export type Spawn = (argv: readonly string[]) => TunnelProc;
export const stopTunnel = async (t: Tunnel): Promise<void> => {
  const proc = t.proc;
  t.proc = undefined;
  t.key = undefined;
  if (proc) { proc.kill(); await proc.exited; }
};
const spawnTunnel: Spawn = (argv) => Bun.spawn([...argv], { stdout: "ignore", stderr: "ignore" });

export function realDeps(o: KeepOptions, runner: Runner = run, clock: Clock = realClock, tunnel: Tunnel = {}, spawn: Spawn = spawnTunnel, sock?: string): KeepDeps {
  const base = `http://127.0.0.1:${o.cdpPort}`;
  const loginsFile = join(dirname(o.pauseFile), "vpn-logins.json");
  const http = (url: string, init: RequestInit = {}) => sock
    ? fetch(url, { ...init, unix: sock, redirect: "error", signal: AbortSignal.timeout(4000) })
    : fetch(url, init);
  const remotePowerShell = (cmd: string) =>
    runner(["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", o.pcSsh, "powershell", "-NoProfile", "-EncodedCommand", Buffer.from(cmd, "utf16le").toString("base64")], { timeoutMs: 90_000 });
  const ps = async (cmd: string): Promise<string> => {
    const r = await remotePowerShell(cmd);
    if (r.code !== 0) throw new KeeperLoginError(`Windows SSH/PowerShell failed (exit ${r.code})`);
    return r.out;
  };
  // Ignore any partial stdout on nonzero SSH exit (including timeout); no reply is not evidence of VPN failure.
  const probe = (cmd: string): Promise<string> => remotePowerShell(cmd).then((r) => r.code === 0 ? r.out : "", () => "");
  const log = (line: string) => console.log(`${new Date(clock.now()).toISOString()} ${line}`);
  const tunnelUp = () => http(`${base}/json/version`, { signal: AbortSignal.timeout(4000) }).then((r) => r.ok, () => false);
  const ensureAgents: KeepDeps["ensureAgents"] = async (mode) => {
    if (mode !== "existing-edge") {
      const startAgent = mode === "after-agent-restart" ? "" : `if(-not (Get-Process SecuwayUPort -ErrorAction SilentlyContinue)){Start-ScheduledTask -TaskName ${psQuote(o.secuwayTask)}; Start-Sleep 5}; `;
      await ps(`${startAgent}try{(Invoke-WebRequest -UseBasicParsing http://127.0.0.1:${o.edgePort}/json/version -TimeoutSec 4) | Out-Null}catch{Start-ScheduledTask -TaskName ${psQuote(o.edgeTask)}; Start-Sleep 8}`);
    }
    const key = `${o.pcSsh} ${o.cdpPort}:127.0.0.1:${o.edgePort}`;
    if (tunnel.key !== undefined && tunnel.key !== key) await stopTunnel(tunnel);
    if (await tunnelUp()) return;
    await stopTunnel(tunnel);
    tunnel.proc = spawn(["ssh", "-N", "-o", "BatchMode=yes", "-o", "ExitOnForwardFailure=yes", "-o", "ServerAliveInterval=30", ...(sock ? ["-o", "StreamLocalBindUnlink=yes", "-o", "StreamLocalBindMask=0177"] : []), "-L", `${sock ?? o.cdpPort}:127.0.0.1:${o.edgePort}`, o.pcSsh]);
    tunnel.key = key;
    await clock.sleep(4000);
  };
  const creds = async (): Promise<[string, string]> => {
    const r = await runner(o.credsCommand, { timeoutMs: 30_000, preserveOutput: true }).catch(() => {
      throw new KeeperLoginError("credsCommand could not run");
    });
    const c = r.code === 0 ? credsFrom(r.out) : null;
    if (!c) throw new KeeperLoginError(`credsCommand gave no id and password (exit ${r.code})`); // never its output
    return c;
  };
  const motp = () => {
    let secret: unknown;
    try {
      secret = (JSON.parse(readFileSync(o.motpFile, "utf8").trim()) as { secret?: unknown } | null)?.secret;
    } catch {
      throw new KeeperLoginError("motpFile could not be read or parsed");
    }
    if (typeof secret !== "string" || !secret) throw new KeeperLoginError("motpFile has no secret");
    return totp(secret, clock.now());
  };
  const newTab = async (url: string) => (await (await http(`${base}/json/new?${url}`, { method: "PUT" })).json()) as { id: string; webSocketDebuggerUrl: string };
  // the keeper's VPN portal page, else a new one
  const cdp = async (): Promise<Cdp> => {
    const host = new URL(o.vpnUrl).host;
    const pages = (await (await http(`${base}/json/list`)).json()) as { type: string; url: string; webSocketDebuggerUrl: string }[];
    return attach(pages.find((x) => x.type === "page" && new URL(x.url || "about:blank").host === host) ?? await newTab(o.vpnUrl));
  };
  const attach = async (t: { webSocketDebuggerUrl: string }): Promise<Cdp> => {
    const ws = new WebSocket(sock ? pageSocket(t.webSocketDebuggerUrl, sock) : t.webSocketDebuggerUrl.replace(`127.0.0.1:${o.edgePort}`, `127.0.0.1:${o.cdpPort}`));
    let n = 0;
    const waiting = new Map<number, (m: any) => void>();
    const dialogs: string[] = [];
    await timeout(new Promise((r, j) => { ws.onopen = r; ws.onerror = () => j(new Error("cdp socket error")); }), 10_000, "cdp socket", clock);
    ws.onmessage = (e) => {
      const m = JSON.parse(String(e.data));
      if (m.id && waiting.has(m.id)) { waiting.get(m.id)!(m); waiting.delete(m.id); }
      if (m.method === "Page.javascriptDialogOpening") {
        dialogs.push(String(m.params.message));
        ws.send(JSON.stringify({ id: ++n, method: "Page.handleJavaScriptDialog", params: { accept: true } }));
      }
    };
    const send = (method: string, params: Record<string, unknown> = {}) =>
      timeout(new Promise<any>((r, j) => {
        const id = ++n;
        waiting.set(id, (m) => (m.error ? j(new Error(`${method}: ${m.error.message ?? "protocol error"}`)) : r(m)));
        ws.send(JSON.stringify({ id, method, params }));
      }), 10_000, method, clock);
    return { send, dialogs, close: () => ws.close() };
  };
  let ssoSent = false;
  const ssoLogin = async (): Promise<string> => {
    ssoSent = false;
    // Its own tab, closed after: an open portal or SSO page may be the owner's, and the session cookie it sets is the
    // profile's, so the reads' own tabs get it.
    const t = await newTab(SSO_URL);
    try {
      const V = await attach(t);
      try {
        return await ssoFlow(V, creds, motp, clock, (v) => { ssoSent = v; });
      } finally {
        V.close();
      }
    } finally {
      if (/^[A-Za-z0-9-]+$/.test(t.id)) await http(`${base}/json/close/${t.id}`).catch(() => undefined);
    }
  };
  let sent = false;
  let diag: LoginDiag | undefined;
  const login = async (shortWait = false): Promise<string> => {
    sent = false;
    diag = undefined;
    const V = await cdp();
    try {
      return await loginFlow(V, o.vpnUrl, creds, motp, clock, (v) => { sent = v; }, shortWait, diag = newDiag(clock.now()));
    } finally {
      V.close();
    }
  };
  return {
    paused: () => Bun.file(o.pauseFile).exists(),
    ...(o.onDemand ? { logins: {
      read: () => {
        if (!existsSync(loginsFile)) return undefined;
        try {
          const l = JSON.parse(readFileSync(loginsFile, "utf8")) as LoginDay;
          if (typeof l.day === "string" && Number.isInteger(l.count) && l.count >= 0) return l;
          throw new Error("shape");
        } catch { log(`LOGIN_COUNT_UNREADABLE ${loginsFile}`); return undefined; }
      },
      // whole or not at all: a file cut short would start the day's count again
      write: (day: LoginDay) => {
        rmSync(`${loginsFile}.new`, { force: true });
        writeFileSync(`${loginsFile}.new`, `${JSON.stringify(day)}\n`, { mode: 0o600, flag: "wx" });
        renameSync(`${loginsFile}.new`, loginsFile);
      },
    } } : {}),
    state: async () => vpnState(await probe(STATE_PS)),
    link: async (since) => linkFrom(await probe(linkPs(new URL(o.vpnUrl).hostname)), since),
    ensureAgents,
    login,
    sent: () => sent,
    diag: () => diag,
    ssoLogin,
    ssoSent: () => ssoSent,
    // The pause file, then one row the lead's inbox monitor sees whether or not the pause file was written (the kind of
    // failure only, never the portal's text). An inbox that cannot be written is logged and
    // changes nothing; only an unwritten pause file rejects, so keepTick holds the stop in memory (STOP_NOT_SAVED).
    stop: async (why) => {
      const ts = new Date(clock.now()).toISOString();
      const unsaved = await Bun.write(o.pauseFile, `${ts} ${why}\n`).then(() => "", (e: unknown) => (e instanceof Error ? e.message : String(e)));
      // only the kind of failure goes out: FAIL and no cert carry the portal's dialog text, which may echo what was typed
      const sso = why.startsWith("SSO ");
      const reason = sso
        ? `SSO ${/^SSO (FAIL locked|FAIL captcha|FAIL dialog|FAIL|no login page|ERR)\b/.exec(why)?.[1] ?? "other"}`
        : `RELOGIN ${/^RELOGIN (FAIL|no cert|no otp field|ERR)\b/.exec(why)?.[1] ?? "other"}`;
      const until = unsaved ? `${o.pauseFile} could not be written, so no login until the keep is restarted` : `no login until ${o.pauseFile} is removed`;
      const what = sso ? "the company SSO login failed" : "the account was sent and the VPN did not come up";
      try {
        appendInboxRow(o.inbox, { ts, id: `vpn-keep-stop-${ts}`, kind: "vpn-keep-stop", reason, pauseFile: o.pauseFile, ...(unsaved ? { pauseNotSaved: unsaved } : {}), content: `VPN keep stopped (${reason}): ${what}; ${until}` });
      } catch (e) {
        console.log(`${ts} STOP_NOTICE_FAILED ${o.inbox} (${e instanceof Error ? e.message : String(e)})`);
      }
      if (unsaved) throw new Error(unsaved);
    },
    wait: (ms) => clock.sleep(ms),
    edgeThrottled: async () => edgeThrottled(await probe(EDGE_LIST_PS), o.edgeProfile),
    restartAgent: async () => {
      const start = `Start-ScheduledTask -TaskName ${psQuote(o.secuwayTask)}`;
      await ps(`Stop-Process -Name SecuwayUPort -Force -ErrorAction SilentlyContinue; Start-Sleep 2; ${start}`);
      for (let starts = 1, gone = 0, i = 0; i < AGENT_CHECKS; i++) {
        await clock.sleep(AGENT_EVERY_MS);
        const agent = agentFrom(await probe(AGENT_PS));
        // each look is an ssh call; a PC that does not answer one is not asked eleven more times in this round
        if (agent === "ready" || agent === "unreachable") return;
        gone = agent === "gone" ? gone + 1 : 0;
        // gone on two looks in a row: one look can come before a slow task has the process up
        if (gone >= 2) {
          if (starts >= AGENT_STARTS) return;
          await ps(start);
          starts++;
          gone = 0;
          log(`AGENT_START_AGAIN ${starts}`);
          if (i === AGENT_CHECKS - 1) i--; // a start always gets one look after it
        }
      }
    },
    // Lists the msedge processes, stops only those edgePids picks (pids, never a name), starts edgeTask again and
    // waits up to 20 s for its debugging port.
    restartEdge: async () => {
      const pids = edgePids(await ps(EDGE_LIST_PS), o.edgeProfile);
      await ps(`${pids.length ? `Stop-Process -Id ${pids.join(",")} -Force -ErrorAction SilentlyContinue; Start-Sleep 3; ` : ""}Start-ScheduledTask -TaskName ${psQuote(o.edgeTask)}; for($i=0;$i -lt 20;$i++){Start-Sleep 1; try{(Invoke-WebRequest -UseBasicParsing http://127.0.0.1:${o.edgePort}/json/version -TimeoutSec 2) | Out-Null; break}catch{}}`);
    },
    log,
  };
}

// A PowerShell single-quoted string: every quote PowerShell reads as one (straight and curly) is doubled.
export const psQuote = (text: string): string => `'${text.replace(/['\u2018\u2019\u201A\u201B]/g, "$&$&")}'`;

// One line per msedge process: its pid, a tab, its command line.
export const EDGE_LIST_PS = `Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" | ForEach-Object { "$($_.ProcessId)\`t$($_.CommandLine)" }`;
// The pids of the msedge processes whose --user-data-dir (quoted or not, the whole argument quoted too) has exactly
// profile as its last folder, compared without case like Windows paths; the owner's own Edge and any other profile stay.
const profileProcesses = (list: string, profile: string): { pid: number; cmd: string }[] =>
  list.split(/\r?\n/).flatMap((line) => {
    const tab = line.indexOf("\t");
    const pid = line.slice(0, tab);
    const cmd = line.slice(tab + 1);
    const m = /"--user-data-dir=([^"]*)"|--user-data-dir="([^"]*)"|--user-data-dir=(\S+)/.exec(cmd);
    const dir = (m?.[1] ?? m?.[2] ?? m?.[3] ?? "").replace(/[\\/]+$/, "");
    const leaf = dir.split(/[\\/]/).at(-1) ?? "";
    return tab > 0 && /^\d+$/.test(pid) && leaf && leaf.toLowerCase() === profile.toLowerCase() ? [{ pid: Number(pid), cmd }] : [];
  });
export const edgePids = (list: string, profile: string): number[] => profileProcesses(list, profile).map((p) => p.pid);

// Flags that keep a hidden Edge (minimized, covered or on a locked screen) from throttling its pages' timers. Without
// them the portal's agent check page (activexloading.jsp, a 1 s setTimeout loop) stalls in a hidden keeper tab and
// never reaches login.jsp: 2026-12-11 01:21Z, visibilityState hidden, one agent request in 35 s. edgeTask's arguments
// carry them (README).
export const EDGE_NO_THROTTLE = "--disable-background-timer-throttling --disable-renderer-backgrounding --disable-backgrounding-occluded-windows --disable-features=IntensiveWakeUpThrottling,CalculateNativeWinOcclusion";
// MooDori's Edge browser process (the one without --type=) lacks one of those flags; no such Edge is not throttled.
// Switches are whole tokens; Chromium keeps only the last --disable-features=, which must list both features.
const NO_THROTTLE_SWITCHES = EDGE_NO_THROTTLE.split(" ").filter((t) => !t.startsWith("--disable-features="));
const NO_THROTTLE_FEATURES = EDGE_NO_THROTTLE.split(" ").find((t) => t.startsWith("--disable-features="))!.slice("--disable-features=".length).split(",");
export const edgeThrottled = (list: string, profile: string): boolean =>
  profileProcesses(list, profile).some(({ cmd }) => {
    const tokens = cmd.split(/\s+/);
    if (tokens.some((t) => t.startsWith("--type="))) return false;
    const features = (tokens.filter((t) => t.startsWith("--disable-features=")).at(-1) ?? "").slice("--disable-features=".length).split(",");
    return NO_THROTTLE_SWITCHES.some((t) => !tokens.includes(t)) || NO_THROTTLE_FEATURES.some((f) => !features.includes(f));
  });

export const configPath = (env: Record<string, string | undefined>, home: string = homedir()): string =>
  env["DORI_VPN_KEEP_CONFIG"] || join(home, ".dori", "vpn-keep.json");

// Whether the VPN came for a vault read on demand. Not asked for when no login could follow (outside the window, paused).
const readNeedsVpn = async (o: KeepOptions, allowed: () => boolean): Promise<boolean> =>
  inWindowOrGranted(new Date(), o) && !existsSync(o.pauseFile) && await needVpn(allowed, (ms) => Bun.sleep(ms));

const BUSY_WAIT_MS = 90_000;
// One vault read on demand: the VPN first, then the read. Reads that waited for the same login all start at once, and the
// keeper may still hold the browser for an SSO login, so keeper_busy is tried again for a while. The ready file can be a
// minute old, so a read that finds the VPN gone after all waits for the keeper's next good check and is done once more;
// not with once, for a step that must not run twice.
export async function onDemandRead<T>(o: KeepOptions, allowed: () => boolean, fresh: () => void, read: () => Promise<T>,
  wait = (ok: () => boolean) => readNeedsVpn(o, ok), { once = false, ready = readyPath, clock = realClock }: { once?: boolean; ready?: string; clock?: Clock } = {}): Promise<T> {
  if (!o.onDemand) return await read();
  const is = (e: unknown, what: string) => e instanceof Error && e.message === what;
  let tried = 0; // when the last read began: only a check after it says anything new about the VPN
  const whenFree = async (): Promise<T> => {
    for (const end = clock.now() + BUSY_WAIT_MS; ; await clock.sleep(1000)) {
      fresh();
      tried = Date.now();
      try { return await read(); }
      catch (e) { if (!is(e, "keeper_busy") || clock.now() >= end) throw e; }
    }
  };
  if (!(await wait(allowed))) throw new Error("vpn_unavailable");
  try { return await whenFree(); }
  catch (e) { if (once || !is(e, "vpn_unavailable")) throw e; }
  const since = tried;
  if (!(await wait(() => allowed() && statSync(ready).mtimeMs > since))) throw new Error("vpn_unavailable");
  return await whenFree();
}

export type KeepRunOptions = {
  readonly once: boolean;
  readonly makeDeps: (o: KeepOptions, tunnel: Tunnel) => KeepDeps;
  readonly sleep: (ms: number) => Promise<void>;
  readonly now: () => Date;
  readonly print: (line: string) => void;
  // ssoRequest/ssoResult: where a read asks for one SSO login and gets the answer (vault-edge.ts)
  readonly vaultRound?: { lock: string; ready: string; ssoRequest?: string; ssoResult?: string };
};

// The config file is read again before every check, so "enabled": false (or a changed value) takes effect while it
// runs. Returns the exit code: 0 off, 2 a bad config.
export async function keepRun(path: string, r: KeepRunOptions): Promise<number> {
  const state: KeepState = { fails: 0 };
  const tunnel: Tunnel = {};
  let started = false;
  let nextTick = 0; // when the next check is due (epoch ms); a round woken by an SSO request does not move it
  let restUntil = 0; // a GIVEUP's rest: a new need on demand does not cut it short
  let wasNeeded = false;
  for (;;) {
    let config: KeepConfig;
    try {
      config = keepConfig(existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined);
    } catch (e) {
      r.print(`VPN_KEEP_CONFIG_BAD ${path} ${e instanceof Error ? e.message : String(e)}`);
      await stopTunnel(tunnel);
      return 2;
    }
    if (!config.on) {
      r.print(`VPN_KEEP_OFF ${path} (${config.reason})`);
      await stopTunnel(tunnel);
      return 0;
    }
    const o = config.options;
    const deps = r.makeDeps(o, tunnel);
    if (!started) deps.log(`VPN_KEEP_ON ${path} days=${o.days.join(",")} hours=${o.hours[0]}-${o.hours[1]} ${o.timeZone} every ${o.intervalMs} ms${r.once ? " once" : ""}`);
    started = true;
    let wait = o.intervalMs;
    let release: (() => void) | undefined;
    const v = r.vaultRound;
    if (v) {
      try { release = tryEdgeLock(v.lock, true); }
      catch {
        // A broken lock is not contention. A separately invoked reader may
        // exist, so never perform an unlocked recovery.
        deps.log("VPN_KEEP_LOCK_UNAVAILABLE");
        await stopTunnel(tunnel);
        return 2;
      }
    }
    const ask = v?.ssoRequest, answer = v?.ssoResult;
    let answered: [string, string] | undefined;
    try {
      if (!v || release) {
        // a waiting read first (the VPN is up if it got that far), then the check only when it is due: a request
        // never adds a check, so it never adds a VPN login
        const asked = ask && answer ? ssoRequestWaiting(ask) : undefined;
        const check = async () => {
          const nowMs = r.now().getTime();
          if (nowMs >= nextTick) {
            if (v) rmSync(v.ready, { force: true });
            let healthy = false;
            wait = await keepTick(o, state, deps, r.now(), () => { healthy = true; });
            if (v && healthy && inWindowOrGranted(r.now(), o, deps.granted) && !(await deps.paused()))
              writeFileSync(v.ready, String(process.pid), { mode: 0o600 });
            nextTick = r.now().getTime() + wait;
            if (wait > o.intervalMs) restUntil = nextTick;
          } else wait = Math.max(1000, nextTick - nowMs);
        };
        if (o.onDemand) {
          // on demand the VPN is usually down when work asks, so the check comes first: at once for a new need and for
          // an SSO request, else each interval while the need lasts
          const nowMs = r.now().getTime();
          // only when a login may follow: a need left from an ask outside the window or under a pause would log in later,
          // with nobody waiting
          if (asked && !state.stopped && nowMs >= restUntil && inWindowOrGranted(r.now(), o, deps.granted) && !(await deps.paused())) (deps.markNeed ?? markNeed)(nowMs);
          const need = (deps.needed ?? needed)(r.now().getTime());
          if (need && (asked || !wasNeeded) && nowMs >= restUntil) nextTick = 0;
          wasNeeded = need;
          await check();
        }
        // a VPN login first can outlast the asker's wait: no SSO login for one who gave up
        if (asked && ask && (!o.onDemand || ssoRequestWaiting(ask) === asked)) answered = [asked, await ssoTurn(o, state, deps, r.now()).catch((e: unknown) => {
          deps.log(`ERR ${e instanceof Error ? e.message : String(e)}`);
          return "unavailable";
        })];
        if (!o.onDemand) await check();
      } else wait = 1000;
    } catch (e) {
      deps.log(`ERR ${e instanceof Error ? e.message : String(e)}`);
      nextTick = r.now().getTime() + wait;
    }
    finally { release?.(); }
    // answered once the lock is free, so the read's second attempt finds it free
    if (answered && ask && answer) {
      try { answerSso(answered[0], answered[1], ask, answer); }
      catch (e) { deps.log(`ERR sso answer ${e instanceof Error ? e.message : String(e)}`); }
    }
    if (r.once) {
      await stopTunnel(tunnel);
      return 0;
    }
    // In steps of at most 1 s, each slept: a waiting SSO request ends the wait early, but a busy lock or an error still
    // waits a step, never a spin.
    if (ask) for (let left = wait; left > 0; left -= 1000) {
      await r.sleep(Math.min(1000, left));
      if (ssoRequestWaiting(ask) || (o.onDemand && !wasNeeded && (deps.needed ?? needed)(r.now().getTime()))) break;
    }
    else await r.sleep(wait);
  }
}

if (import.meta.main) {
  // In particular, an operator asking for --status must never enter keepTick.
  const flags = process.argv.slice(2);
  if (flags.length && !(flags.length === 1 && flags[0] === "--once")) {
    console.error("usage: keep.ts [--once] (both modes can reconnect)");
    process.exit(2);
  }
  await loadEnvFile(envFilePath());
  const isolated = process.geteuid?.() === 994;
  if (isolated && flags.length) process.exit(2);
  process.exit(await keepRun(configPath(process.env), {
    once: process.argv.includes("--once"),
    makeDeps: (o, tunnel) => realDeps(o, run, realClock, tunnel, spawnTunnel, isolated ? socketPath : undefined),
    ...(isolated ? { vaultRound: { lock: lockPath, ready: readyPath, ssoRequest: ssoRequestPath, ssoResult: ssoResultPath } } : {}),
    sleep: (ms) => Bun.sleep(ms),
    now: () => new Date(),
    print: (line) => console.log(`${new Date().toISOString()} ${line}`),
  }));
}
