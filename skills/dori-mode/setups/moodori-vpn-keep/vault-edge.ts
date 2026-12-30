import { closeSync, constants, fstatSync, linkSync, openSync, readFileSync, renameSync, rmSync, type Stats, writeSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";

// Both binaries run as the vault uid. The directory (0700) is provisioned by
// root. Never unlink the lock: two open inodes would mean two owners.
export const vaultDir = "/var/lib/dori-vault/state/vpn-keep";
export const lockPath = `${vaultDir}/edge.lock`;
export const socketPath = `${vaultDir}/edge.sock`;
export const readyPath = `${vaultDir}/portal-ready`;
// A read that met the company sign-in asks the keeper for one SSO login: it writes ssoRequestPath (a 16-hex id), the
// keeper answers in ssoResultPath (that id and a result category). Only the keeper holds the account; nothing else
// crosses these files.
export const ssoRequestPath = `${vaultDir}/sso-request`;
export const ssoResultPath = `${vaultDir}/sso-result`;
const SSO_ID = /^[0-9a-f]{16}$/;
// How long a read waits for the keeper's SSO login (it wakes within a second; the login itself takes up to about a
// minute, and on demand the VPN login before it up to two more). With one read before and one after, a request's
// vault-request timeout must cover 20 s + this + 20 s.
export const SSO_WAIT_MS = 240_000;
// On demand (keep.ts onDemand) the keeper logs the VPN in only while work needs it: this file holds one expiry (epoch
// ms), moved NEED_MS ahead by each read that needs the VPN and by the keeper for each SSO request; a live window grant
// (keeper.open) is a need as well. Nothing ever disconnects the VPN: past the need it is only no longer brought back.
export const needPath = `${vaultDir}/vpn-need`;
export const NEED_MS = 20 * 60_000;
const VPN_WAIT_MS = 240_000; // up to a minute until the keeper's next check, then the login
const readSmall = (path: string): { text: string; mtimeMs: number } | undefined => {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch { return undefined; }
  try {
    const st = fstatSync(fd);
    return st.isFile() && st.uid === process.geteuid?.() && st.size <= 256 ? { text: readFileSync(fd, "utf8"), mtimeMs: st.mtimeMs } : undefined;
  } catch { return undefined; } finally { closeSync(fd); }
};
// The id is written whole to a private file, then linked into place: no reader ever sees a half-written request.
const publish = (path: string, id: string): boolean => {
  const tmp = `${path}.${process.pid}.${id}`;
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { writeSync(fd, `${id}\n`); } finally { closeSync(fd); }
  try { linkSync(tmp, path); return true; } catch { return false; } finally { rmSync(tmp, { force: true }); }
};

// Reader side: ask (or join a request already waiting) and wait up to waitMs for the keeper's answer to that id.
// "timeout" when the keeper did not answer; a request of ours still there then is taken back.
export async function askKeeperSso(sleep: (ms: number) => Promise<void>, waitMs: number, now: () => number = Date.now,
  request = ssoRequestPath, result = ssoResultPath): Promise<string> {
  let id = randomBytes(8).toString("hex");
  let ours = false, joined = false;
  // twice: a request answered and removed between our link and our read is not a reason to give up
  for (let tries = 0; tries < 2 && !ours && !joined; tries++) {
    ours = publish(request, id);
    const waiting = ours ? "" : readSmall(request)?.text.trim() ?? "";
    if (SSO_ID.test(waiting)) { id = waiting; joined = true; }
  }
  if (!ours && !joined) return "unavailable";
  for (const end = now() + waitMs; now() < end;) {
    await sleep(500);
    const answer = /^([0-9a-f]{16}) ([a-z_]+)\n?$/.exec(readSmall(result)?.text ?? "");
    if (answer?.[1] === id) return answer[2]!;
  }
  if (ours && readSmall(request)?.text.trim() === id) rmSync(request, { force: true });
  return "timeout";
}

// Keeper side: the id of a waiting request, if one is there, well formed and younger than SSO_WAIT_MS. A malformed
// one, or one no reader still waits for (its reader was killed), is removed: it never starts a login.
export function ssoRequestWaiting(request = ssoRequestPath, nowMs = Date.now()): string | undefined {
  const r = readSmall(request);
  if (r === undefined) return undefined;
  const id = r.text.trim();
  if (SSO_ID.test(id) && nowMs - r.mtimeMs <= SSO_WAIT_MS) return id;
  rmSync(request, { force: true });
  return undefined;
}

// Keeper side: the answer to that id (written whole, then renamed over the last one), then the request goes.
export function answerSso(id: string, category: string, request = ssoRequestPath, result = ssoResultPath): void {
  const tmp = `${result}.${process.pid}`;
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o600);
  try { writeSync(fd, `${id} ${category}\n`); } finally { closeSync(fd); }
  renameSync(tmp, result);
  if (readSmall(request)?.text.trim() === id) rmSync(request, { force: true });
}

// A read that met the sign-in asks the keeper once and, only on "ok", reads once more on a fresh budget. Any other
// answer, or the sign-in again, stays owner_auth_required. The read never sees the account.
export async function readWithSso<T>(attempt: () => Promise<T>, ask: () => Promise<string>, fresh: () => void): Promise<T> {
  try { return await attempt(); }
  catch (e) {
    if (!(e instanceof Error && e.message === "owner_auth_required") || (await ask()) !== "ok") throw e;
  }
  fresh();
  return await attempt();
}

// Permission to work outside the keep window: one expiry (epoch ms) in a regular file. Root's grant is owned by root
// and the vault group, mode 0640; the vault's own (keeper.open, the owner's standing order 1580551105988005970) is
// the keeper's uid's, mode 0600, one link, in the vault state. Missing, expired, malformed, otherwise owned or moded,
// or more than GRANT_MAX_MS ahead is no grant. Either widens only the window: the pause file / STOP, maxFails and the
// MOTP-only login stay.
export const grantPath = "/etc/dori-vault/vpn-keep-grant";
export const vaultGrantPath = `${vaultDir}/vault-grant`;
export const GRANT_MAX_MS = 60 * 60_000;
const grantUntil = (path: string, owned: (st: Stats) => boolean): number => {
  let fd: number;
  // O_NONBLOCK: a FIFO put there must not hang the keeper; isFile then refuses it
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch { return 0; }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || !owned(st) || st.size > 64) return 0;
    const m = /^([1-9]\d{12})\n?$/.exec(readFileSync(fd, "utf8"));
    return m ? Number(m[1]) : 0;
  } catch { return 0; } finally { closeSync(fd); }
};
export function granted(nowMs: number, path = grantPath, owner = { uid: 0, gid: process.getgid?.() ?? -1 },
  vault = { path: vaultGrantPath, uid: process.geteuid?.() ?? -1 }): boolean {
  const live = (until: number) => until > nowMs && until - nowMs <= GRANT_MAX_MS;
  return live(grantUntil(path, st => st.uid === owner.uid && st.gid === owner.gid && (st.mode & 0o777) === 0o640))
    || live(grantUntil(vault.path, st => st.uid === vault.uid && (st.mode & 0o777) === 0o600 && st.nlink === 1));
}

export function markNeed(nowMs: number, path = needPath): void {
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}`;
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { writeSync(fd, `${nowMs + NEED_MS}\n`); } finally { closeSync(fd); }
  renameSync(tmp, path);
}
export function needed(nowMs: number, path = needPath, grant: (nowMs: number) => boolean = granted): boolean {
  const until = grantUntil(path, st => st.uid === process.geteuid?.() && (st.mode & 0o777) === 0o600 && st.nlink === 1);
  // a minute of slack: the need may be marked just after the caller looked at the clock
  return until > nowMs && until - nowMs <= NEED_MS + 60_000 || grant(nowMs);
}
// A read's first step on demand: say that the VPN is needed, then wait until the keeper publishes a usable session.
// False when that does not come.
export async function needVpn(allowed: () => boolean, sleep: (ms: number) => Promise<void>, now: () => number = Date.now, path = needPath): Promise<boolean> {
  markNeed(now(), path);
  const ready = () => { try { return allowed(); } catch { return false; } };
  for (const end = now() + VPN_WAIT_MS; now() < end; await sleep(500)) if (ready()) return true;
  return ready();
}

export function tryEdgeLock(path: string, create = false): (() => void) | undefined {
  const fd = openSync(path, constants.O_RDWR | constants.O_NOFOLLOW | (create ? constants.O_CREAT : 0), 0o600);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.uid !== process.geteuid?.() || (st.mode & 0o777) !== 0o600 || st.nlink !== 1)
      throw new Error("unsafe edge lock");
    // flock(2) attaches to the shared open-file description. Closing fd in
    // the parent (including process death) releases it; SSH never inherits fd.
    const r = spawnSync("/usr/bin/flock", ["-n", "-E", "75", "3"], { stdio: ["ignore", "ignore", "ignore", fd] });
    if (r.status === 0) return () => closeSync(fd);
    if (r.status !== 75) throw new Error("edge lock unavailable");
  } catch (e) { closeSync(fd); throw e; }
  closeSync(fd);
  return undefined;
}

export function pageSocket(raw: string, sock: string): string {
  const url = new URL(raw);
  if (url.protocol !== "ws:" || !/^\/devtools\/page\/[A-Za-z0-9-]+$/.test(url.pathname) || url.search || url.hash)
    throw new Error("unexpected page target");
  return `ws+unix://${sock}:${url.pathname}`;
}
