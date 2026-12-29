import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keepRun, keepTick, type LoginDay } from "../../setups/moodori-vpn-keep/keep.ts";
import { markNeed, NEED_MS, needed, needVpn } from "../../setups/moodori-vpn-keep/vault-edge.ts";
import { BASE, deps, MON_10_KST, options } from "./fixtures/vpn-keep.ts";

const MIN = 60_000;
const MON_08_KST = MON_10_KST.getTime() - 120 * MIN;

// One virtual workday, 08:00-20:00 KST, of the real keepRun against a fake PC whose VPN the company ends 30 min after
// each login. jobs: minutes after 08:00 at which a timer asks keeper.sso; ownerUp: when the owner himself is connected.
const workday = async (over: Record<string, unknown>, jobs: readonly number[], opts: { ownerUp?: readonly [number, number]; login?: string } = {}) => {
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
    login: async () => { sent = true; vpnLogins.push(Math.floor(minute())); if (!opts.login) upUntil = t + 30 * MIN; return opts.login ?? "OK"; },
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
      if (minute() >= 12 * 60) writeFileSync(cfg, JSON.stringify({ enabled: false }));
    },
  });
  rmSync(dir, { recursive: true, force: true });
  return { vpnLogins, ssoLogins, printed };
};

// a day steps second by second, like the keeper: a few seconds of real time
const DAY_TIMEOUT_MS = 30_000;
// card-unpaid at 09:30 and techfee-confirm at 09:05, 11:13, 14:05, 16:05 and 17:30: the asks of 2026-12-29
const JOBS = [65, 90, 193, 365, 485, 570];

test.skipIf(process.platform === "win32")("without onDemand the VPN is kept up all day, as before", async () => {
  const kept = await workday({}, JOBS);
  expect(kept.vpnLogins.length).toBeGreaterThanOrEqual(23);
}, DAY_TIMEOUT_MS);

test.skipIf(process.platform === "win32")("on demand the VPN is logged in only when work asks", async () => {
  const asked = await workday({ onDemand: true }, JOBS);
  // 95: the company ended the 65-minute session while the 90-minute job may still be reading
  expect(asked.vpnLogins).toEqual([65, 95, 193, 365, 485, 570]);
  expect(asked.ssoLogins).toEqual(JOBS);
}, DAY_TIMEOUT_MS);

test.skipIf(process.platform === "win32")("on demand a VPN the owner connected himself is used and left alone, and a day nobody asks has no login", async () => {
  const owner = await workday({ onDemand: true }, [120], { ownerUp: [60, 300] });
  expect([owner.vpnLogins, owner.ssoLogins]).toEqual([[], [120]]);
  expect((await workday({ onDemand: true }, [])).vpnLogins).toEqual([]);
}, DAY_TIMEOUT_MS);

test.skipIf(process.platform === "win32")("on demand a login the portal refuses still stops the keeper for every later ask", async () => {
  const day = await workday({ onDemand: true }, [10, 60, 200, 400], { login: "FAIL dialog" });
  expect([day.vpnLogins, day.ssoLogins]).toEqual([[10], []]);
}, DAY_TIMEOUT_MS);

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

test.skipIf(process.platform === "win32")("a read marks the need for 20 minutes and waits until the keeper's session is ready; a file of another kind is no need", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vpn-need-"));
  const path = join(dir, "vpn-need"), none = () => false;
  let t = MON_10_KST.getTime(), looks = 0;
  await needVpn(() => ++looks > 3, async (ms) => { t += ms; }, () => t, path);
  expect([looks, needed(t, path, none), needed(t + NEED_MS, path, none), needed(t + NEED_MS, path, () => true)]).toEqual([4, true, false, true]);
  await needVpn(() => { throw new Error("no ready file"); }, async (ms) => { t += ms; }, () => t, path);
  expect(readFileSync(path, "utf8")).toMatch(/^\d{13}\n$/);
  markNeed(t + 60 * MIN, path); // further ahead than any need reaches
  expect(needed(t, path, none)).toBe(false);
  rmSync(dir, { recursive: true, force: true });
});
