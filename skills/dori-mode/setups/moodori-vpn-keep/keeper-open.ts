// keeper.open / keeper.close: the owner's standing order (1580551105988005970, "내가 업무 시키면 업무 완료할때까지는 포탈에서
// 열리도록해줘"). ZzangDori opens the keeper's window outside its hours for an owner task and closes it when the task is
// done, without a root line. Run as dori-vault by vault-request. `open <minutes 1-60> <1 to 3 owner Discord message links, one space apart>`
// writes the vault's grant (vault-edge.ts vaultGrantPath, 0600, one expiry): the keeper honours it exactly like root's,
// so it only widens the window; pause, STOP, maxFails and the MOTP-only login stay. Calling it again extends to the
// later expiry. There is no daily cap (the owner's Q874); a value-free ledger keeps time, minutes newly opened, expiry
// and links. `close` removes the grant at once. Prints one category: ok, refused or unavailable.
import { appendFileSync, closeSync, constants, fstatSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { randomBytes } from "node:crypto";

export const OPEN_MAX_MIN = 60;
const ONE = String.raw`https:\/\/discord\.com\/channels\/[1-9]\d{16,19}\/[1-9]\d{16,19}\/[1-9]\d{16,19}`;
const LINK = new RegExp(`^${ONE}( ${ONE}){0,2}$`); // 1 to 3 owner message links, one space apart
type Paths = { grant: string; ledger: string };

// The current expiry, read the way vault-edge.ts granted() checks it (0 when there is none to extend).
const current = (path: string): number => {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch { return 0; }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.uid !== process.geteuid?.() || (st.mode & 0o777) !== 0o600 || st.size > 64) return 0;
    const m = /^([1-9]\d{12})\n?$/.exec(readFileSync(fd, "utf8"));
    return m ? Number(m[1]) : 0;
  } finally { closeSync(fd); }
};

const record = (ledger: string, row: object) => appendFileSync(ledger, `${JSON.stringify(row)}\n`, { mode: 0o600, flag: "a" });

export function keeperOpen(argv: readonly string[], nowMs: number, p: Paths): string {
  const [op, minutes, link, ...extra] = argv;
  if (op === "close" && minutes === undefined) {
    rmSync(p.grant, { force: true });
    record(p.ledger, { at: new Date(nowMs).toISOString(), op: "close" });
    return "ok";
  }
  if (op !== "open" || extra.length || !/^[1-9]\d?$/.test(minutes ?? "") || Number(minutes) > OPEN_MAX_MIN || !LINK.test(link ?? "")) return "refused";
  const before = Math.max(nowMs, current(p.grant));
  const until = Math.max(before, nowMs + Number(minutes) * 60_000);
  const added = Math.ceil((until - before) / 60_000);
  const tmp = `${p.grant}.${randomBytes(6).toString("hex")}`;
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { writeSync(fd, `${until}\n`); fsyncSync(fd); } finally { closeSync(fd); }
  try { renameSync(tmp, p.grant); } finally { rmSync(tmp, { force: true }); }
  record(p.ledger, { at: new Date(nowMs).toISOString(), op: "open", minutes: added, until: new Date(until).toISOString(), reason: link });
  return "ok";
}

if (import.meta.main) {
  let answer = "unavailable";
  try {
    if (process.geteuid?.() === 994) {
      // loaded only when run, so a keeper tree without vault-edge.ts (MIS v2.1 rolled back) still answers a category
      const { vaultDir, vaultGrantPath } = await import("./vault-edge.ts");
      answer = keeperOpen(process.argv.slice(2), Date.now(), { grant: vaultGrantPath, ledger: `${vaultDir}/vault-grant.jsonl` });
    }
  } catch { answer = "unavailable"; }
  console.log(answer);
  process.exitCode = answer === "ok" ? 0 : 2;
}
