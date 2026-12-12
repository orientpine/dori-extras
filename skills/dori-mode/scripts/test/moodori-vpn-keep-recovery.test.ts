import { expect, test } from "bun:test";
import { keepTick, realDeps } from "../../setups/moodori-vpn-keep/keep.ts";
import { MON_10_KST, deps, options } from "./fixtures/vpn-keep.ts";

test("an up VPN, a pause file or the time outside the window does nothing but wait the interval", async () => {
  const o = options();
  const up = deps("UP", []);
  expect(await keepTick(o, { fails: 0 }, up.d, MON_10_KST)).toBe(60000);
  expect(up.calls).toEqual(["state"]);
  const paused = deps("DOWN", ["OK"], { paused: async () => true });
  expect(await keepTick(o, { fails: 0 }, paused.d, MON_10_KST)).toBe(60000);
  expect(paused.calls).toEqual([]);
  const evening = deps("DOWN", ["OK"]);
  expect(await keepTick(o, { fails: 0 }, evening.d, new Date("2026-11-02T11:00:00Z"))).toBe(60000);
  expect(evening.calls).toEqual([]);
});

test("failed state probes log one unreachable episode, preserve the failed-round budget, and resume on usable evidence", async () => {
  const o = options();
  const s = { fails: 0 };
  const up = "L|Initialization Sequence Completed\n1";
  const replies = [
    { code: 0, out: " \r\n", err: "" },
    { code: 255, out: "L|SIGTERM\n0", err: "fake SSH disconnect" },
    { code: 124, out: "", err: "fake timeout" },
    new Error("fake runner rejection"),
    { code: 0, out: up, err: "" },
    { code: 0, out: "", err: "" },
    { code: 0, out: "L|SIGTERM\n0", err: "" },
  ];
  const real = realDeps(o, async () => {
    const reply = replies.shift();
    if (!reply || reply instanceof Error) throw reply ?? new Error("unexpected probe");
    return reply;
  });
  const r = deps("UP", ["OK"], {
    state: real.state,
    link: async (since) => ({ up: true, at: since }),
  });
  for (let i = 0; i < 4; i++) {
    expect(await keepTick(o, s, r.d, MON_10_KST)).toBe(o.intervalMs);
    expect(s.fails).toBe(0);
  }
  expect(r.calls).toEqual(["log:PC_UNREACHABLE"]); // four unreachable rounds: no GIVEUP, no recovery
  r.calls.length = 0;
  await keepTick(o, s, r.d, MON_10_KST);
  expect(r.calls).toEqual(["log:PC_REACHABLE"]);
  expect(s.fails).toBe(0);
  r.calls.length = 0;
  await keepTick(o, s, r.d, MON_10_KST);
  await keepTick(o, s, r.d, MON_10_KST);
  expect(r.calls).toEqual([
    "log:PC_UNREACHABLE", "log:PC_REACHABLE", "log:DOWN", "existing-edge",
    "login:OK", "wait", "log:RELOGIN_DIRECT OK", "log:RELOGIN OK",
  ]);
});

test("an unreachable link probe after submission stops without retrying, even when the portal says OK", async () => {
  const o = options();
  for (const reply of [
    { code: 0, out: "", err: "" },
    { code: 255, out: "C|2026-11-02 01:00:05 Initialization Sequence Completed\n0\nT|True", err: "fake SSH disconnect" },
    { code: 124, out: "", err: "fake timeout" },
  ]) {
    for (const result of ["FAIL", "OK"]) {
      const s = { fails: o.maxFails - 1 };
      let probes = 0;
      const { link } = realDeps(o, async () => { probes++; return reply; });
      const r = deps("DOWN", [result], { link, sent: () => true });
      expect(await keepTick(o, s, r.d, MON_10_KST)).toBe(o.intervalMs);
      expect(probes).toBe(1);
      expect(s.fails).toBe(0);
      const reason = `RELOGIN ${result === "OK" ? "ERR portal OK" : "FAIL"} (PC unreachable during link verification)`;
      expect(r.calls).toEqual(["state", "log:DOWN", "existing-edge", `login:${result}`, "wait", "log:RELOGIN_DIRECT FAIL", `log:${reason}`, `stop:${reason}`, `log:STOP the account was sent and the VPN did not come up; no login until ${o.pauseFile} is removed`]);
    }
  }
});

test("three attempted recoveries with unreachable link verification rest without pausing", async () => {
  const o = options();
  for (const attempts of [
    ["ERR no login form", "ERR no login form"],
    ["no login page", "no login page", "no login page"],
  ]) {
    const s = { fails: 0 };
    const waits = [];
    const calls: string[] = [];
    for (let i = 0; i < 3; i++) {
      const r = deps("DOWN", [...attempts], {
        link: async () => ({ up: false, unreachable: true }),
      });
      waits.push(await keepTick(o, s, r.d, MON_10_KST));
      calls.push(...r.calls);
    }
    expect(waits).toEqual([o.intervalMs, o.intervalMs, o.restMs]);
    expect(s.fails).toBe(0);
    expect(calls.filter((call) => call === "log:RELOGIN ERR PC unreachable during link verification")).toHaveLength(3);
    expect(calls.filter((call) => call.startsWith("log:GIVEUP "))).toHaveLength(1);
    expect(calls.some((call) => /PC_UNREACHABLE|^stop:/.test(call))).toBe(false);
  }
});

test("a down VPN first uses existing Edge and a verified direct login skips both restarts", async () => {
  const o = options();
  const ok = deps(["DOWN", "DOWN", "UP"], ["OK"]);
  const s = { fails: 2 };
  expect(await keepTick(o, s, ok.d, MON_10_KST)).toBe(60000);
  expect(ok.calls).toEqual(["state", "log:DOWN", "existing-edge", "login:OK", "wait", "link", "wait", "link", "log:RELOGIN_DIRECT OK", "log:RELOGIN OK"]);
  expect(s.fails).toBe(0);
});

test("a stuck agent check falls back to one agent restart then one Edge restart", async () => {
  const stuck = deps(["DOWN", "UP"], ["no login page", "no login page", "OK"]);
  await keepTick(options(), { fails: 0 }, stuck.d, MON_10_KST);
  expect(stuck.calls).toEqual([
    "state", "log:DOWN", "existing-edge", "login:no login page", "log:RELOGIN_DIRECT FAIL",
    "log:AGENT_RESTART", "restart", "after-agent-restart", "login:no login page",
    "log:VPN_EDGE_RESTART", "restartEdge", "login:OK", "wait", "link", "log:RELOGIN OK",
  ]);
});

test("a direct login that finds no login page in a throttled Edge says EDGE_THROTTLED once per keeper run, then recovers as before", async () => {
  const s = { fails: 0 };
  const calls: string[] = [];
  for (let i = 0; i < 2; i++) {
    const r = deps(["DOWN", "UP"], ["no login page", "no login page", "OK"], { edgeThrottled: async () => true });
    await keepTick(options(), s, r.d, MON_10_KST);
    calls.push(...r.calls);
  }
  expect(calls.filter((c) => c === "log:EDGE_THROTTLED")).toHaveLength(1);
  let asked = 0;
  const once = { fails: 0 };
  for (let i = 0; i < 2; i++) await keepTick(options(), once, deps(["DOWN", "UP"], ["no login page", "OK"], { edgeThrottled: async () => { asked++; throw new Error("ssh"); } }).d, MON_10_KST);
  expect(asked).toBe(1);
  expect(calls.slice(0, 7)).toEqual(["state", "log:DOWN", "existing-edge", "login:no login page", "log:RELOGIN_DIRECT FAIL", "log:EDGE_THROTTLED", "log:AGENT_RESTART"]);
  const fine = deps(["DOWN", "UP"], ["no login page", "OK"], { edgeThrottled: async () => false });
  await keepTick(options(), { fails: 0 }, fine.d, MON_10_KST);
  expect(fine.calls).not.toContain("log:EDGE_THROTTLED");
});

test("NOLOG still starts missing processes before the first login", async () => {
  const stuck = deps(["NOLOG", "UP"], ["no login page", "OK"]);
  await keepTick(options(), { fails: 0 }, stuck.d, MON_10_KST);
  expect(stuck.calls).toEqual(["state", "log:NOLOG", "agents", "login:no login page", "log:AGENT_RESTART", "restart", "login:OK", "wait", "link", "log:RELOGIN OK"]);
});

test("three failed rounds in a row rest 15 minutes and start counting again; a login that throws is a failed round; an up VPN ends the run", async () => {
  const o = options();
  const s = { fails: 0 };
  const waits: number[] = [];
  const logs: string[] = [];
  for (const pair of [["FAIL x", "FAIL y"], ["throw tunnel", "FAIL z"], ["no cert", "FAIL w"], ["FAIL v", "FAIL u"]]) {
    const r = deps("DOWN", [...pair]);
    waits.push(await keepTick(o, s, r.d, MON_10_KST));
    expect(r.calls.filter((c) => c.startsWith("login:"))).toEqual(pair.map((result) => `login:${result}`));
    expect(r.calls).toContain("agents");
    expect(r.calls).not.toContain("restart");
    expect(r.calls).not.toContain("restartEdge");
    logs.push(...r.calls.filter((c) => c.startsWith("log:RELOGIN ") || c.startsWith("log:GIVEUP")));
  }
  expect(waits).toEqual([60000, 60000, 900000, 60000]);
  await keepTick(o, s, deps("UP", []).d, MON_10_KST);
  expect(s.fails).toBe(0); // an up VPN in between: the next failure is the first of a new run
  s.fails = 2;
  await keepTick(o, s, deps("UP", []).d, MON_10_KST);
  expect(await keepTick(o, s, deps("DOWN", ["FAIL a", "FAIL b"]).d, MON_10_KST)).toBe(60000);
  expect(logs).toEqual(["log:RELOGIN FAIL", "log:RELOGIN FAIL", "log:RELOGIN FAIL", "log:GIVEUP after 3 fails, resting 15 min", "log:RELOGIN FAIL"]);
  expect(s.fails).toBe(1);
});

test("a portal login whose tunnel never comes up within 30 s is a failed round, so three of them still rest", async () => {
  const o = options();
  const s = { fails: 0 };
  const waits: number[] = [];
  let r = deps("DOWN", []);
  for (let i = 0; i < 3; i++) {
    r = deps("DOWN", ["OK"]);
    waits.push(await keepTick(o, s, r.d, MON_10_KST));
  }
  expect(waits).toEqual([60000, 60000, 900000]);
  expect(r.calls.filter((c) => c === "wait").length).toBe(6);
  expect(r.calls).not.toContain("restart");
  expect(r.calls.filter((c) => c.startsWith("log:RELOGIN") || c.startsWith("log:GIVEUP"))).toEqual(["log:RELOGIN_DIRECT FAIL", "log:RELOGIN OK portal, VPN still down after 30 s (no Completed start after the last stop)", "log:GIVEUP after 3 fails, resting 15 min"]);
});

test("failed direct login after submission stops without retry, redacts portal text, and stays paused", async () => {
  for (const writable of [true, false]) {
    let paused = false;
    const s = { fails: 2 };
    const r = deps("DOWN", ["FAIL dialog-echo"], {
      sent: () => true,
      paused: async () => paused,
      stop: async (why) => {
        expect(why).toBe("RELOGIN FAIL");
        if (!writable) throw new Error("test pause write failure");
        paused = true;
      },
    });
    await keepTick(options(), s, r.d, MON_10_KST);
    expect(r.calls.filter((c) => c.startsWith("login:"))).toHaveLength(1);
    expect(r.calls.filter((c) => c.startsWith("log:")).join("\n")).not.toContain("dialog-echo");
    expect(r.calls.some((c) => c.startsWith(writable ? "log:STOP " : "log:STOP_NOT_SAVED "))).toBe(true);
    expect(r.calls).not.toContain("restart");
    expect(s.fails).toBe(0);
    const after = deps("DOWN", ["OK"], { paused: async () => paused });
    await keepTick(options(), s, after.d, MON_10_KST);
    expect(after.calls).toEqual([]);
  }
});

test("a pause raised during the direct attempt prevents fallback", async () => {
  let paused = false;
  const r = deps("DOWN", [], {
    paused: async () => paused,
    login: async () => { paused = true; return "no login page"; },
  });
  await keepTick(options(), { fails: 0 }, r.d, MON_10_KST);
  expect(r.calls).toContain("log:RELOGIN_DIRECT FAIL");
  expect(r.calls).not.toContain("restart");
});
