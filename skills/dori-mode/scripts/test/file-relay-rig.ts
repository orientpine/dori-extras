import { afterEach, beforeEach, setDefaultTimeout } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The dori-file-relay tests' shared rig (file-relay.test.ts, file-relay-limits.test.ts). Each test file calls useRelayRig()
// at its top: a module's own top level runs once per bun process, so the timeout and the hooks are set per file there.
const SCRIPT = join(import.meta.dir, "../../setups/discord-aoe/dori-file-relay");
export let root = "";
let homes = "";

export const useRelayRig = (): void => {
  setDefaultTimeout(30_000); // load-proof: every test here runs dori-file-relay in python3 several times, and each scan walks /proc of every process of this user; a loaded host (40-67 on 20 cores) slows them several times over, so this file, not the suite, gets 30 s
  // Three fake Dori accounts as folders; helpers run as the test user without sudo (DORI_FILE_RELAY_TEST_HOMES).
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "dori-file-relay-"));
    homes = join(root, "homes");
    for (const a of ["za", "yo", "mo"]) mkdirSync(join(homes, a, `.${a}`), { recursive: true, mode: 0o700 });
    mkdirSync(join(root, "tmp"));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));
};

const env = (extra: Record<string, string> = {}) => ({
  PATH: process.env["PATH"] ?? "/usr/bin:/bin",
  TMPDIR: join(root, "tmp"),
  DORI_FILE_RELAY_TEST_HOMES: homes,
  DORI_FILE_RELAY_STATE: join(root, "state"),
  DORI_FILE_RELAY_DORIS: "zzangdori=za:~/.za/inbox.jsonl yoodori=yo:~/.yo/inbox.jsonl moodori=mo:~/.mo/inbox.jsonl",
  DORI_FILE_RELAY_SETTLE_SEC: "0",
  DORI_FILE_RELAY_INTERVAL: "0",
  ...extra,
});

export const run = async (args: string[], extra: Record<string, string> = {}) => {
  const p = Bun.spawn(["/usr/bin/python3", "-I", SCRIPT, ...args], { env: env(extra), stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out, err, code };
};
export const serve = (cycles: number, extra: Record<string, string> = {}) => run(["--serve", "--cycles", String(cycles)], extra);

export const home = (a: string, ...p: string[]) => join(homes, a, ...p);
export const put = (path: string, body: string | Buffer) => {
  mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
  writeFileSync(path, body, { mode: 0o600 });
};
export const sha = (b: string | Buffer) => createHash("sha256").update(b).digest("hex");
export const mode = (p: string) => statSync(p).mode & 0o777;
export const kst = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
const lines = (p: string) => (existsSync(p) ? readFileSync(p, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
export const inbox = (a: string) => lines(home(a, `.${a}`, "inbox.jsonl"));
export const relayLog = () => lines(join(root, "state", "relay.log"));
