import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keepConfig, keepTick, linkFrom, loginFlow, realDeps, typeInto, type Cdp, type KeepDeps, type KeepOptions, type Link, type LoginDiag } from "../../setups/moodori-vpn-keep/keep.ts";

const options = (): KeepOptions => {
  const c = keepConfig({ enabled: true, pcSsh: "user@pc.example", vpnUrl: "https://vpn.example.com/", credsCommand: ["creds"], motpFile: "/x/motp.json" });
  if (!c.on) throw new Error("expected on");
  return c.options;
};
const MON_10_KST = new Date("2026-11-02T01:00:00Z");
const DOWN: Link = { up: false, why: "no Completed start after the last stop" };
// a round whose VPN state reads state, whose portal flow answers logins in turn and whose link check answers link;
// sent: every login got as far as the login button (the portal has the account), and a stop pauses the next checks
const deps = (state: "UP" | "DOWN", logins: string[], link: (since: number) => Promise<Link> = async () => DOWN, sent = false) => {
  const calls: string[] = [];
  let stopped = false;
  const d: KeepDeps = {
    paused: async () => stopped,
    state: async () => { calls.push("state"); return state; },
    link: (since) => { calls.push("link"); return link(since); },
    wait: async () => {},
    ensureAgents: async (mode) => { calls.push(mode ?? "agents"); },
    login: async () => { const r = logins.shift() ?? "FAIL"; calls.push(`login:${r}`); return r; },
    sent: () => sent,
    stop: async (why) => { calls.push(`stop:${why}`); stopped = true; },
    restartAgent: async () => {}, restartEdge: async () => {},
    log: (line) => calls.push(`log:${line}`),
  };
  return { d, calls };
};

// The PC's answer to LINK_PS: the last tunnel start or stop line of sslvpn.log (local time), the PC's UTC offset in
// minutes, and whether the portal's port 443 opens from the PC.
test("a relogin counts as connected only by a Completed start in sslvpn.log at or after the round began and the portal's 443 open", () => {
  const since = Date.parse("2026-11-11T08:38:55Z"); // the round's DOWN
  const out = (line: string, open = "True") => `C|${line}\r\n540\r\nT|${open}\r\n`;
  expect(linkFrom(out("2026-11-11 17:43:05 Initialization Sequence Completed"), since)).toEqual({ up: true, at: Date.parse("2026-11-11T08:43:05Z") });
  expect(linkFrom(out("2026-11-11 17:38:55 Initialization Sequence Completed"), since)).toEqual({ up: true, at: since });
  expect(linkFrom(out("2026-11-11 17:08:10 Initialization Sequence Completed"), since)).toEqual({ up: false, why: "last Completed 2026-11-11T08:08:10.000Z is before the round began" });
  expect(linkFrom(out("2026-11-11 17:43:05 SIGTERM[soft,exit-with-notification] received, process exiting"), since)).toEqual({ up: false, why: "no Completed start after the last stop" });
  expect(linkFrom(out("2026-11-11 17:43:05 Initialization Sequence Completed", "False"), since)).toEqual({ up: false, why: "portal 443 closed" });
  expect(linkFrom("NOLOG\r\n540\r\nT|True", since)).toEqual({ up: false, why: "no sslvpn.log" });
  expect(linkFrom("", since)).toEqual({ up: false, unreachable: true });
});

// vpn-keep.log 2026-11-11T08:43:36Z and 09:18:15Z: RELOGIN FAIL while sslvpn.log had Completed at 17:43:05 and
// 18:17:46 KST and the portal's 443 was open.
test("a round whose portal flow says FAIL but whose tunnel came up after the round began is RELOGIN OK, judged by sslvpn.log", async () => {
  const o = options();
  const s = { fails: 1 };
  const sinces: number[] = [];
  const r = deps("DOWN", ["FAIL "], async (since) => { sinces.push(since); return { up: true, at: Date.parse("2026-11-02T01:04:10Z") }; }, true);
  expect(await keepTick(o, s, r.d, MON_10_KST)).toBe(60000);
  expect({ logs: r.calls.filter((c) => c.startsWith("log:")), fails: s.fails, sinces }).toEqual({
    logs: ["log:DOWN", "log:RELOGIN_DIRECT OK", "log:RELOGIN OK connected 2026-11-02T01:04:10.000Z (portal flow: FAIL)"],
    fails: 0,
    sinces: [MON_10_KST.getTime()],
  });
});

// A FAIL after the login button may be a wrong or stale password or MOTP code, which the portal counts toward locking
// the account (owner, 2026-11-25: repeated failures must never leave the account locked).
test("a round that sent the account and did not connect stops: no second login, and no check logs in until the pause file is removed", async () => {
  const o = options();
  const s = { fails: 0 };
  const sent = deps("DOWN", ["FAIL ", "FAIL "], async () => DOWN, true);
  expect(await keepTick(o, s, sent.d, MON_10_KST)).toBe(60000);
  expect(await keepTick(o, s, sent.d, MON_10_KST)).toBe(60000);
  expect({ calls: sent.calls.filter((c) => c !== "link"), links: sent.calls.filter((c) => c === "link").length, fails: s.fails }).toEqual({
    calls: ["state", "log:DOWN", "existing-edge", "login:FAIL ", "log:RELOGIN_DIRECT FAIL", "log:RELOGIN FAIL", "stop:RELOGIN FAIL", `log:STOP the account was sent and the VPN did not come up; no login until ${o.pauseFile} is removed`],
    links: 6,
    fails: 0,
  });
});

// vpn-keep.log 2026-12-10 02:37, 03:39 and 04:10Z: RELOGIN OK connected ... (portal flow: FAIL), the code sent, no
// bookmark page and no dialog. A post-send ending without a dialog is checked for 120 s before any pause.
// The link comes up upAt ms after the flow ended (never when undefined); the flow saw dialogs dialogs.
const afterSend = (ending: string, dialogs: number, upAt?: number) => {
  let t = 0;
  const r = deps("DOWN", [ending], async () => (upAt !== undefined && t >= upAt ? { up: true, at: MON_10_KST.getTime() + upAt } : DOWN), true);
  const diag: LoginDiag = { t0: 0, dialogs, frames: ["other"], at: { page: 4000, account: 12_000, cert: 14_000, code: 16_000, end: 46_000 } };
  const d: KeepDeps = { ...r.d, wait: async (ms) => { t += ms; }, diag: () => diag };
  const round = async () => {
    await keepTick(options(), { fails: 0 }, d, MON_10_KST);
    return {
      logs: r.calls.filter((c) => c.startsWith("log:")),
      logins: r.calls.filter((c) => c.startsWith("login:")).length,
      stops: r.calls.filter((c) => c.startsWith("stop:")),
      waited: t,
    };
  };
  return round();
};
const DIAG = "log:RELOGIN_DIAG dialogs=0 frames=other page=4 account=12 cert=14 code=16 end=46";

test("a post-send FAIL, no cert or no otp field with no dialog whose link comes up at 31, 60 or 120 s is RELOGIN OK and no pause", async () => {
  const rounds = [];
  for (const [ending, category] of [["FAIL ", "FAIL"], ["no cert ", "no cert"], ["no otp field", "no otp field"]] as const)
    for (const upAt of [31_000, 60_000, 120_000]) rounds.push({ category, upAt, ...(await afterSend(ending, 0, upAt)) });
  expect(rounds).toEqual(rounds.map(({ category, upAt }) => ({
    category, upAt,
    logs: ["log:DOWN", DIAG, "log:RELOGIN_DIRECT OK", `log:RELOGIN OK connected ${new Date(MON_10_KST.getTime() + upAt).toISOString()} (portal flow: ${category})`],
    logins: 1,
    stops: [],
    waited: Math.ceil(upAt / 5000) * 5000,
  })));
});

test("a post-send FAIL, no cert or no otp field with no dialog and no link through 120 s pauses, after one login", async () => {
  const o = options();
  const rounds = [];
  for (const ending of ["FAIL ", "no cert ", "no otp field"]) rounds.push(await afterSend(ending, 0));
  expect(rounds).toEqual(["FAIL", "no cert", "no otp field"].map((category) => ({
    logs: ["log:DOWN", DIAG, "log:RELOGIN_DIRECT FAIL", `log:RELOGIN ${category}`, `log:STOP the account was sent and the VPN did not come up; no login until ${o.pauseFile} is removed`],
    logins: 1,
    stops: [`stop:RELOGIN ${category}`],
    waited: 120_000,
  })));
});

test("a post-send ending with a dialog keeps the 30 s window: a link up at 31 s is too late and the round pauses", async () => {
  const rounds = [];
  for (const ending of ["FAIL wrong password", "no cert locked"]) rounds.push(await afterSend(ending, 1, 31_000));
  expect(rounds.map(({ logins, stops, waited }) => ({ logins, stops, waited }))).toEqual([
    { logins: 1, stops: ["stop:RELOGIN FAIL"], waited: 30_000 },
    { logins: 1, stops: ["stop:RELOGIN no cert"], waited: 30_000 },
  ]);
});

// The Secuway portal in the keeper's Edge, its frames under URLs with a query and a dialog after the code: the code
// went, no bookmark page came. Neither the dialog's text nor any URL part may reach the log or the stop.
test("the diagnostics line holds only fixed tokens: a dialog's text and a frame URL's query never reach the log", async () => {
  const CANARY_URL = "CANARYURL7731", CANARY_DIALOG = "CANARYDIALOG5519";
  let t = 0, stage = "login";
  const clock = { now: () => t, sleep: async (ms: number) => { t += ms; } };
  const typed: Record<string, number> = {};
  let focused = "";
  const url = { login: `https://vpn.example.com/sslvpn/login.jsp?next=${CANARY_URL}`, cert: `https://vpn.example.com/sslvpn/flag3_cert.jsp?t=${CANARY_URL}`, after: `https://vpn.example.com/${CANARY_URL}/home?q=${CANARY_URL}` };
  const V: Cdp = {
    dialogs: [], close: () => {},
    send: async (method, params = {}) => {
      const out = (value: unknown) => ({ result: { result: { value } } });
      if (method === "Page.getFrameTree") return { result: { frameTree: { frame: { id: "top", url: "about:blank" }, childFrames: [{ frame: { id: "f", url: url[stage as keyof typeof url] } }] } } };
      if (method === "Page.createIsolatedWorld") return { result: { executionContextId: 7 } };
      if (method === "Input.insertText") { typed[focused] = String(params["text"]).length; return {}; }
      if (method !== "Runtime.evaluate") return { result: {} };
      const x = String(params["expression"]);
      if (x.includes("readyState")) return out("ready");
      if (x.includes("e.focus()")) { focused = /\[name=(\w+)\]/.exec(x)?.[1] ?? ""; return out(true); }
      if (x.includes("e.value.length")) return out(typed[/\[name=(\w+)\]/.exec(x)?.[1] ?? ""] ?? 0);
      if (x.includes("go(")) { stage = "cert"; return out(true); }
      if (x.includes("전송")) { stage = "after"; V.dialogs.push(`비밀번호 ${CANARY_DIALOG} 확인`); return out(true); }
      return out(true); // the MOTP choice, its check, the code field
    },
  };
  let sent = false, diag: LoginDiag | undefined;
  const r = deps("DOWN", [], async () => DOWN, true);
  const d: KeepDeps = {
    ...r.d,
    login: async (shortWait = false) => {
      diag = { t0: clock.now(), dialogs: 0, frames: [], at: {} };
      const v = await loginFlow(V, url.login, async () => ["id", "pw"], () => "123456", clock, (s) => { sent = s; }, shortWait, diag);
      r.calls.push("login"); return v;
    },
    sent: () => sent,
    diag: () => diag,
  };
  await keepTick(options(), { fails: 0 }, d, MON_10_KST);
  const line = r.calls.find((c) => c.startsWith("log:RELOGIN_DIAG")) ?? "";
  expect({
    line: line.replace(/=\d+/g, "=N"),
    tokens: /^log:RELOGIN_DIAG dialogs=\d+ frames=[a-z.:_3+]+ page=\d+ account=\d+ cert=\d+ code=\d+ end=\d+$/.test(line),
    leaked: r.calls.filter((c) => c.includes(CANARY_URL) || c.includes(CANARY_DIALOG) || c.includes("vpn.example.com")),
    logins: r.calls.filter((c) => c === "login").length,
    stops: r.calls.filter((c) => c.startsWith("stop:")),
  }).toEqual({
    line: "log:RELOGIN_DIAG dialogs=N frames=about:blank+other page=N account=N cert=N code=N end=N",
    tokens: true,
    leaked: [],
    logins: 1,
    stops: ["stop:RELOGIN FAIL"],
  });
  expect(line).toContain("dialogs=1 ");
});

test("a round that failed before the login button stays failed, and the next check tries again or says the VPN came up", async () => {
  const o = options();
  const s = { fails: 0 };
  const failed = deps("DOWN", ["ERR no MOTP choice", "ERR no MOTP choice"]);
  expect(await keepTick(o, s, failed.d, MON_10_KST)).toBe(60000);
  expect({ logs: failed.calls.filter((c) => c.startsWith("log:")), logins: failed.calls.filter((c) => c.startsWith("login:")).length, links: failed.calls.filter((c) => c === "link").length, fails: s.fails }).toEqual({ logs: ["log:DOWN", "log:RELOGIN_DIRECT FAIL", "log:RELOGIN ERR no MOTP choice"], logins: 2, links: 1, fails: 1 });
  const again = deps("DOWN", ["OK"]);
  await keepTick(o, s, again.d, MON_10_KST);
  expect(again.calls.slice(0, 4)).toEqual(["state", "log:DOWN", "existing-edge", "login:OK"]);
  const up = deps("UP", []);
  expect(await keepTick(o, s, up.d, MON_10_KST)).toBe(60000);
  expect({ calls: up.calls, fails: s.fails }).toEqual({ calls: ["state", "log:UP after 2 failed rounds"], fails: 0 });
});

test("a stop whose pause file cannot be written still logs in no more while this keep runs", async () => {
  const o = options();
  const { d, calls } = deps("DOWN", ["FAIL ", "FAIL "], async () => DOWN, true);
  const unsaved: KeepDeps = { ...d, paused: async () => false, stop: async () => { throw new Error("EACCES: permission denied"); } };
  const s = { fails: 0 };
  await keepTick(o, s, unsaved, MON_10_KST);
  await keepTick(o, s, unsaved, MON_10_KST);
  expect({ logins: calls.filter((c) => c.startsWith("login:")).length, unsaved: calls.filter((c) => c.startsWith("log:STOP")) }).toEqual({
    logins: 1,
    unsaved: [`log:STOP_NOT_SAVED ${o.pauseFile} (EACCES: permission denied): the account was sent and the VPN did not come up; no login until this keep is restarted`],
  });
});

test("the stop's inbox is the config's inbox, else DORI_DISCORD_INBOX, else <DORI_STATE_DIR or ~/.dori/state>/discord/inbox.jsonl", () => {
  const BASE = { enabled: true, pcSsh: "user@pc.example", vpnUrl: "https://vpn.example.com/", credsCommand: ["creds"], motpFile: "/x/motp.json" };
  const inbox = (doc: Record<string, unknown>, env: Record<string, string | undefined>) => { const c = keepConfig({ ...BASE, ...doc }, "/home/m", env); return c.on ? c.options.inbox : c.reason; };
  expect([
    inbox({ inbox: "~/.moodori/state/discord/inbox.jsonl" }, { DORI_DISCORD_INBOX: "/elsewhere.jsonl" }),
    inbox({}, { DORI_DISCORD_INBOX: "/d/inbox.jsonl", DORI_STATE_DIR: "/s" }),
    inbox({}, { DORI_STATE_DIR: "/s" }),
    inbox({}, {}),
  ]).toEqual(["/home/m/.moodori/state/discord/inbox.jsonl", "/d/inbox.jsonl", "/s/discord/inbox.jsonl", "/home/m/.dori/state/discord/inbox.jsonl"]);
});

test("a field that does not hold the typed secret fails without naming its length or the field's", async () => {
  const typeAnswering = async (afterType: number) => {
    const send = async (method: string, params?: Record<string, unknown>) => {
      if (method !== "Runtime.evaluate") return {};
      return { result: { result: { value: String(params?.["expression"]).includes("e.focus()") ? true : afterType } } };
    };
    return typeInto(send, 1, "userpw", "secret123").then(() => "typed", (e: Error) => e.message);
  };
  expect([await typeAnswering(8), await typeAnswering(-1)]).toEqual(["userpw field holds other text than was typed", "userpw field lost focus while typing"]);
});

test("the inbox row names only the kind of failure: a portal dialog that echoes a secret never reaches it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vpn-keep-reason-"));
  const c = keepConfig({ enabled: true, pcSsh: "user@pc.example", vpnUrl: "https://vpn.example.com/", credsCommand: ["creds"], motpFile: "/x/motp.json", pauseFile: join(dir, "pause"), inbox: join(dir, "inbox.jsonl") }, "/home/x", {});
  if (!c.on) throw new Error("expected on");
  const d = realDeps(c.options, async () => ({ code: 0, out: "", err: "" }), { now: () => 0, sleep: async () => {} });
  const kinds = [];
  for (const why of ["RELOGIN FAIL pw SENTINEL-123 is wrong", "RELOGIN no cert id SENTINEL-123|locked", "RELOGIN no otp field", "RELOGIN ERR typed SENTINEL-123", "RELOGIN OK portal, VPN still down SENTINEL-123"]) await d.stop(why);
  for (const line of readFileSync(join(dir, "inbox.jsonl"), "utf8").trim().split("\n")) kinds.push(JSON.parse(line) as { reason: string; content: string });
  expect({ reasons: kinds.map((k) => k.reason), leaked: kinds.filter((k) => JSON.stringify(k).includes("SENTINEL")).length }).toEqual({
    reasons: ["RELOGIN FAIL", "RELOGIN no cert", "RELOGIN no otp field", "RELOGIN ERR", "RELOGIN other"],
    leaked: 0,
  });
});
