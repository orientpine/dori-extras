import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keepRun, keepTick, type LoginDay, onDemandRead, realDeps } from "../../setups/moodori-vpn-keep/keep.ts";
import { markNeed, NEED_MS, needed, needVpn } from "../../setups/moodori-vpn-keep/vault-edge.ts";
import { BASE, deps, MON_10_KST, options } from "./fixtures/vpn-keep.ts";

const MIN = 60_000;
const MON_08_KST = MON_10_KST.getTime() - 120 * MIN;

// The first three hours of a virtual workday, from 08:00 KST, of the real keepRun against a fake PC whose VPN the company ends 30 min after
// each login. jobs: minutes after 08:00 at which a timer asks keeper.sso; ownerUp: when the owner himself is connected.
const morning = async (over: Record<string, unknown>, jobs: readonly number[], opts: { ownerUp?: readonly [number, number]; login?: string; slowLogin?: true; notSent?: true } = {}) => {
  const dir = mkdtempSync(join(tmpdir(), "vpn-on-demand-"));
  const cfg = join(dir, "vpn-keep.json"), sso = join(dir, "sso-request"), result = join(dir, "sso-result");
  writeFileSync(cfg, JSON.stringify({ ...BASE, ...over, pauseFile: join(dir, "pause"), inbox: join(dir, "inbox.jsonl") }));
  let t = MON_08_KST, upUntil = 0, needUntil = 0, sent = false;
  const minute = () => (t - MON_08_KST) / MIN;
  const vpnLogins: number[] = [], ssoLogins: number[] = [], printed: string[] = [];
  const queue = [...jobs];
  const { d } = deps("DOWN", [], {
    state: async () => (t < upUntil || (opts.ownerUp && minute() >= opts.ownerUp[0] && minute() < opts.ownerUp[1]) ? "UP" : "DOWN"),
    link: async () => (t < upUntil ? { up: true, at: t } : { up: false, why: "down" }),
    login: async () => {
      sent = !opts.notSent; vpnLogins.push(Math.floor(minute()));
      if (opts.slowLogin) { t += 5 * MIN; rmSync(sso, { force: true }); } // the asker timed out and took its request back
      if (!opts.login) upUntil = t + 30 * MIN;
      return opts.login ?? "OK";
    },
    sent: () => sent, stop: async () => { writeFileSync(join(dir, "pause"), "x"); }, paused: async () => existsSync(join(dir, "pause")),
    ssoLogin: async () => { ssoLogins.push(Math.floor(minute())); return "OK"; }, ssoSent: () => true,
    needed: (now) => now < needUntil, markNeed: (now) => { needUntil = now + NEED_MS; }, granted: () => false,
    wait: async () => {}, log: (l) => printed.push(l),
  });
  await keepRun(cfg, {
    once: false, makeDeps: () => d, now: () => new Date(t), print: (l) => printed.push(l),
    vaultRound: { lock: join(dir, "edge.lock"), ready: join(dir, "ready"), ssoRequest: sso, ssoResult: result },
    sleep: async (ms) => {
      t += ms;
      if (queue.length && minute() >= queue[0]!) { queue.shift(); writeFileSync(sso, "0123456789abcdef\n", { mode: 0o600 }); }
      if (minute() >= 180) writeFileSync(cfg, JSON.stringify({ enabled: false }));
    },
  });
  rmSync(dir, { recursive: true, force: true });
  return { vpnLogins, ssoLogins, printed };
};

// the timers' asks of 2026-12-29: techfee-confirm at 09:05, card-unpaid at 09:30
const JOBS = [65, 90];

test.skipIf(process.platform === "win32")("without onDemand the VPN is kept up all the time, as before", async () => {
  expect((await morning({}, JOBS)).vpnLogins.length).toBeGreaterThanOrEqual(6);
});

test.skipIf(process.platform === "win32")("on demand the VPN is logged in only when work asks, and again while that work may still be reading", async () => {
  const asked = await morning({ onDemand: true }, JOBS);
  // 95: the company ended the 65-minute session while the 90-minute job was still within its need
  expect([asked.vpnLogins, asked.ssoLogins]).toEqual([[65, 95], JOBS]);
});

test.skipIf(process.platform === "win32")("on demand a VPN the owner connected himself is used and left alone", async () => {
  const owner = await morning({ onDemand: true }, [120], { ownerUp: [60, 150] });
  expect([owner.vpnLogins, owner.ssoLogins]).toEqual([[], [120]]);
});

test.skipIf(process.platform === "win32")("on demand an ask before the window opens leaves no login for later", async () => {
  // window from 09:00: the ask at 08:50 is refused, and nothing asks after it
  expect((await morning({ onDemand: true, hours: [9, 20] }, [50])).vpnLogins).toEqual([]);
  expect((await morning({ onDemand: true, hours: [9, 20] }, [70])).vpnLogins).toEqual([70]);
});

test.skipIf(process.platform === "win32")("on demand a morning nobody asks has no login", async () => {
  expect((await morning({ onDemand: true }, [])).vpnLogins).toEqual([]);
});

test.skipIf(process.platform === "win32")("on demand a login the portal refuses still stops the keeper for every later ask", async () => {
  const day = await morning({ onDemand: true }, [10, 60, 150], { login: "FAIL dialog" });
  expect([day.vpnLogins, day.ssoLogins]).toEqual([[10], []]);
});

test.skipIf(process.platform === "win32")("on demand a new ask does not cut the rest after failed rounds short", async () => {
  const day = await morning({ onDemand: true }, [10, 15], { login: "no login page", notSent: true });
  // three rounds a minute apart, then 15 min of rest; the ask at 15 falls into it
  expect([...new Set(day.vpnLogins)].filter((m) => m < 27)).toEqual([10, 11, 12]);
  expect(day.printed.some((l) => l.startsWith("GIVEUP after 3 fails"))).toBe(true);
});

test("the day's login count is kept on disk, and a file that is no count is said and not counted with", () => {
  const dir = mkdtempSync(join(tmpdir(), "vpn-logins-"));
  const file = join(dir, "vpn-logins.json");
  const store = realDeps(options({ onDemand: true, pauseFile: join(dir, "pause") })).logins!;
  expect(store.read()).toBeUndefined();
  store.write({ day: "2026-11-02", count: 3 });
  store.write({ day: "2026-11-02", count: 4 });
  expect([store.read(), existsSync(`${file}.new`)]).toEqual([{ day: "2026-11-02", count: 4 }, false]);
  for (const bad of ['{"day":"2026-11-02","count":"5"}', '{"day":', "null"]) {
    writeFileSync(file, bad);
    expect(store.read()).toBeUndefined();
  }
  rmSync(dir, { recursive: true, force: true });
});

test.skipIf(process.platform === "win32")("on demand no company sign-in follows for an asker who gave up during the VPN login", async () => {
  const day = await morning({ onDemand: true }, [10], { slowLogin: true });
  expect([day.vpnLogins, day.ssoLogins]).toEqual([[10], []]);
});

test("the daily limit ends the logins with one GIVEUP line, holds over a restart, and is gone the next day", async () => {
  const o = options({ onDemand: true, maxLoginsPerDay: 2 });
  let kept: LoginDay | undefined;
  const logins = { read: () => kept, write: (day: LoginDay) => { kept = day; } };
  const round = async (at: Date) => {
    const { d, calls } = deps("DOWN", ["OK"], { needed: () => true, sent: () => true, logins });
    await keepTick(o, { fails: 0 }, d, at); // a new state each time: the keep was restarted
    return calls.filter((c) => c.startsWith("login:") || c.startsWith("log:GIVEUP")).map((c) => c.slice(0, 10));
  };
  expect([await round(MON_10_KST), await round(MON_10_KST), await round(MON_10_KST), await round(MON_10_KST)]).toEqual([["login:OK"], ["login:OK"], ["log:GIVEUP"], []]);
  expect(await round(new Date(MON_10_KST.getTime() + 24 * 60 * MIN))).toEqual(["login:OK"]);
});

test("a login count that cannot be saved never keeps a refused login from stopping the keeper, and still counts", async () => {
  const o = options({ onDemand: true, maxLoginsPerDay: 2 });
  const day = "2026-11-02";
  const logins = { read: () => ({ day, count: 0 }), write: () => { throw new Error("disk full"); } };
  let paused = false; // the real stop writes the pause file
  const refused = deps("DOWN", ["FAIL dialog", "OK"], { needed: () => true, sent: () => true, logins, paused: async () => paused, stop: async () => { paused = true; } });
  const s = { fails: 0 };
  await keepTick(o, s, refused.d, MON_10_KST);
  await keepTick(o, s, refused.d, MON_10_KST);
  expect([paused, refused.calls.filter((c) => c.startsWith("login:"))]).toEqual([true, ["login:FAIL dialog"]]);
  const capped = deps("DOWN", ["OK", "OK", "OK"], { needed: () => true, sent: () => true, logins });
  const memory = { fails: 0 };
  for (let i = 0; i < 4; i++) await keepTick(o, memory, capped.d, MON_10_KST);
  expect(capped.calls.filter((c) => c.startsWith("login:"))).toHaveLength(2);
  expect(capped.calls.filter((c) => c.startsWith("log:GIVEUP"))).toHaveLength(1);
});

test("a read just after a cut waits for a newer good check and reads once more; a VPN that never comes is vpn_unavailable without a read; a busy keeper is waited for", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vpn-read-"));
  const ready = join(dir, "ready");
  writeFileSync(ready, "1");
  const fail = (why: string) => () => Promise.reject(new Error(why));
  const list = async () => "list";
  const run = async (reads: (() => Promise<string>)[], opts: { onDemand?: false; comes?: boolean[]; once?: true } = {}) => {
    utimesSync(ready, 1, 1);
    const comes = [...(opts.comes ?? [true, true])];
    let n = 0, waits = 0, t = 0;
    const wait = async (ok: () => boolean) => {
      waits++;
      if (!comes.shift()) return false;
      if (!ok()) { const later = Date.now() / 1000 + 60; utimesSync(ready, later, later); } // the keeper's next good check
      return ok();
    };
    const clock = { now: () => t, sleep: async (ms: number) => { t += ms; } };
    const r = await onDemandRead(options(opts.onDemand === false ? {} : { onDemand: true }), () => true, () => {}, () => (reads[n++] ?? reads.at(-1)!)(), wait, { ready, clock, ...(opts.once ? { once: true } : {}) }).catch((e: Error) => e.message);
    return [r, n, waits];
  };
  const gone = fail("vpn_unavailable"), busy = fail("keeper_busy");
  expect(await run([list])).toEqual(["list", 1, 1]);
  expect(await run([gone, list])).toEqual(["list", 2, 2]);
  expect(await run([gone])).toEqual(["vpn_unavailable", 2, 2]);
  expect(await run([list], { comes: [false] })).toEqual(["vpn_unavailable", 0, 1]);
  expect(await run([gone, list], { comes: [true, false] })).toEqual(["vpn_unavailable", 1, 2]);
  expect(await run([busy, busy, list])).toEqual(["list", 3, 1]);
  expect(await run([busy])).toEqual(["keeper_busy", 91, 1]);
  expect(await run([gone, list], { once: true })).toEqual(["vpn_unavailable", 1, 1]);
  expect(await run([busy, list], { once: true })).toEqual(["list", 2, 1]);
  // a good check while the read was still waiting for the keeper is older than the cut: it does not count
  const checkedMeanwhile = async () => { const soon = Date.now() / 1000; utimesSync(ready, soon, soon); await Bun.sleep(5); throw new Error("keeper_busy"); };
  expect(await run([checkedMeanwhile, gone, list], { comes: [true, false] })).toEqual(["vpn_unavailable", 2, 2]);
  expect(await run([fail("owner_auth_required")])).toEqual(["owner_auth_required", 1, 1]);
  expect(await run([gone], { onDemand: false })).toEqual(["vpn_unavailable", 1, 0]);
  rmSync(dir, { recursive: true, force: true });
});

test.skipIf(process.platform === "win32")("a read marks the need for 20 minutes and waits until the keeper's session is ready; a file of another kind is no need", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vpn-need-"));
  const path = join(dir, "vpn-need"), none = () => false;
  let t = MON_10_KST.getTime(), looks = 0;
  expect(await needVpn(() => ++looks > 3, async (ms) => { t += ms; }, () => t, path)).toBe(true);
  expect([looks, needed(t, path, none), needed(t + NEED_MS, path, none), needed(t + NEED_MS, path, () => true)]).toEqual([4, true, false, true]);
  expect(await needVpn(() => { throw new Error("no ready file"); }, async (ms) => { t += ms; }, () => t, path)).toBe(false);
  expect(readFileSync(path, "utf8")).toMatch(/^\d{13}\n$/);
  markNeed(t + 5, path); // marked a moment after the keeper looked at the clock
  expect(needed(t, path, none)).toBe(true);
  chmodSync(path, 0o644);
  expect(needed(t, path, none)).toBe(false);
  markNeed(t + 60 * MIN, path); // further ahead than any need reaches
  expect(needed(t, path, none)).toBe(false);
  rmSync(dir, { recursive: true, force: true });
});
