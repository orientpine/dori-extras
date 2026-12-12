import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inWindowOrGranted, keepConfig, keepRun, keepTick, type KeepDeps, type KeepOptions, vaultReadAllowed } from "../../setups/moodori-vpn-keep/keep.ts";
import { GRANT_MAX_MS, granted } from "../../setups/moodori-vpn-keep/vault-edge.ts";

// Root's window grant (vault-edge.ts granted): it widens only the keep window, for at most an hour, and only as a
// root:vault 0640 regular file. Tests own their files, so the expected owner is this process's uid and gid.
const BASE = { enabled: true, pcSsh: "user@pc.example", vpnUrl: "https://vpn.example.com/", credsCommand: ["printf", "id\\npw\\n"], motpFile: "~/motp.json" };
const options = (over: Record<string, unknown> = {}): KeepOptions => {
  const c = keepConfig({ ...BASE, ...over }, "/home/x", {});
  if (!c.on) throw new Error("expected on");
  return c.options;
};
const THU_0040_KST = new Date("2026-12-09T15:40:00Z"); // outside the default weekday 08-20 KST window
const MON_10_KST = new Date("2026-11-02T01:00:00Z");
const NOW = THU_0040_KST.getTime();
const me = { uid: process.getuid?.() ?? -1, gid: process.getgid?.() ?? -1 };
const withDir = async (f: (dir: string) => unknown): Promise<void> => {
  const dir = mkdtempSync(join(tmpdir(), "vpn-grant-"));
  try { await f(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
};
let files = 0;
const grantFile = (dir: string, body: string, mode = 0o640): string => {
  const p = join(dir, `grant-${++files}`);
  writeFileSync(p, body);
  chmodSync(p, mode);
  return p;
};

test.skipIf(process.platform === "win32")("a grant counts only as an owned 0640 file with one expiry at most an hour ahead", () => withDir(dir => {
  const ok = (body: string, mode = 0o640, owner = me) => granted(NOW, grantFile(dir, body, mode), owner);
  expect(ok(`${NOW + 30 * 60_000}\n`)).toBe(true);
  expect(ok(`${NOW + GRANT_MAX_MS}`)).toBe(true);
  expect(ok(`${NOW + GRANT_MAX_MS + 1}`)).toBe(false);
  expect(ok(`${NOW}`)).toBe(false);
  expect(ok(`${NOW - 1}`)).toBe(false);
  for (const bad of ["", "soon", `${NOW + 60_000}.5`, ` ${NOW + 60_000}`, `${NOW + 60_000}\n${NOW + 60_000}`, `0${NOW + 60_000}`])
    expect(ok(bad)).toBe(false);
  for (const mode of [0o600, 0o644, 0o660, 0o440]) expect(ok(`${NOW + 60_000}`, mode)).toBe(false);
  expect(ok(`${NOW + 60_000}`, 0o640, { ...me, uid: me.uid + 1 })).toBe(false);
  expect(ok(`${NOW + 60_000}`, 0o640, { ...me, gid: me.gid + 1 })).toBe(false);
  expect(granted(NOW, join(dir, "missing"), me)).toBe(false);
  symlinkSync(grantFile(dir, `${NOW + 60_000}`), join(dir, "link"));
  expect(granted(NOW, join(dir, "link"), me)).toBe(false);
  mkdirSync(join(dir, "d"), { mode: 0o750 });
  expect(granted(NOW, join(dir, "d"), me)).toBe(false);
  expect(spawnSync("mkfifo", ["-m", "0640", join(dir, "fifo")]).status).toBe(0);
  expect(granted(NOW, join(dir, "fifo"), me)).toBe(false);
  // production expects root: a file this test owns is no grant by default
  expect(granted(NOW, grantFile(dir, `${NOW + 60_000}`))).toBe(me.uid === 0);
}));

test("the window gate opens outside the window only on a live grant", () => {
  const o = options();
  expect(inWindowOrGranted(MON_10_KST, o, () => false)).toBe(true);
  expect(inWindowOrGranted(THU_0040_KST, o, () => false)).toBe(false);
  const asked: number[] = [];
  expect(inWindowOrGranted(THU_0040_KST, o, ms => { asked.push(ms); return true; })).toBe(true);
  expect(asked).toEqual([NOW]);
});

const deps = (over: Partial<KeepDeps> = {}) => {
  const calls: string[] = [];
  const d: KeepDeps = {
    paused: async () => false, state: async () => { calls.push("state"); return "DOWN"; },
    link: async () => ({ up: false, why: "no Completed start after the last stop" }), wait: async () => {},
    ensureAgents: async () => {}, login: async () => { calls.push("login"); return "FAIL"; }, restartAgent: async () => {},
    restartEdge: async () => {}, sent: () => false, stop: async (why) => { calls.push(`stop:${why}`); }, log: (l) => calls.push(`log:${l}`),
    ...over,
  };
  return { d, calls };
};

test("off-hours, a round runs only under a grant, and a pause or a held stop still wins", async () => {
  const o = options({ maxFails: 1 });
  const none = deps();
  expect(await keepTick(o, { fails: 0 }, none.d, THU_0040_KST)).toBe(o.intervalMs);
  expect(none.calls).toEqual([]);
  const live = deps({ granted: () => true });
  await keepTick(o, { fails: 0 }, live.d, THU_0040_KST);
  expect(live.calls.filter(c => c === "state" || c === "login").slice(0, 2)).toEqual(["state", "login"]);
  expect(live.calls.some(c => c.startsWith("log:GIVEUP"))).toBe(true);
  const paused = deps({ granted: () => true, paused: async () => true });
  await keepTick(o, { fails: 0 }, paused.d, THU_0040_KST);
  expect(paused.calls).toEqual([]);
  const stopped = deps({ granted: () => true });
  await keepTick(o, { fails: 0, stopped: true }, stopped.d, THU_0040_KST);
  expect(stopped.calls).toEqual([]);
});

test.skipIf(process.platform !== "linux")("off-hours, the ready file is published only for a healthy round under a grant", async () => withDir(async dir => {
  const cfg = join(dir, "config"), ready = join(dir, "ready"), lock = join(dir, "edge.lock");
  writeFileSync(cfg, JSON.stringify(BASE));
  for (const grant of [true, false]) {
    writeFileSync(ready, "old");
    const { d } = deps({ granted: () => grant, state: async () => "UP" });
    expect(await keepRun(cfg, { once: true, vaultRound: { lock, ready }, makeDeps: () => d, print: () => {}, sleep: async () => {}, now: () => THU_0040_KST })).toBe(0);
    if (grant) expect(readFileSync(ready, "utf8")).toBe(String(process.pid));
    else expect(() => readFileSync(ready)).toThrow();
  }
}));

test.skipIf(process.platform !== "linux")("a vault read is allowed off-hours only under a grant, with no pause and a live keeper", () => withDir(dir => {
  const o = options({ pauseFile: join(dir, "pause") });
  const ready = join(dir, "ready");
  writeFileSync(ready, "4242");
  const unit = () => "0::/system.slice/dori-vault-vpn-keep.service\n";
  expect(vaultReadAllowed(o, THU_0040_KST, () => false, ready, unit)).toBe(false);
  expect(vaultReadAllowed(o, THU_0040_KST, () => true, ready, unit)).toBe(true);
  expect(vaultReadAllowed(o, MON_10_KST, () => false, ready, unit)).toBe(true);
  expect(vaultReadAllowed(o, THU_0040_KST, () => true, ready, () => "0::/user.slice/other.service\n")).toBe(false);
  writeFileSync(ready, "1");
  expect(vaultReadAllowed(o, THU_0040_KST, () => true, ready, unit)).toBe(false);
  writeFileSync(ready, "4242");
  writeFileSync(join(dir, "pause"), "x");
  expect(vaultReadAllowed(o, THU_0040_KST, () => true, ready, unit)).toBe(false);
}));
