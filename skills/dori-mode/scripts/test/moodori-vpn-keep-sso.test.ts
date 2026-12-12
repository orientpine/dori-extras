import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keepConfig, keepRun, PORTAL_MAIN, realDeps, SSO_GAP_MS, SSO_URL, ssoFlow, ssoTurn, type KeepDeps, type KeepOptions } from "../../setups/moodori-vpn-keep/keep.ts";
import { answerSso, askKeeperSso, readWithSso, SSO_WAIT_MS, ssoRequestWaiting, tryEdgeLock } from "../../setups/moodori-vpn-keep/vault-edge.ts";

import { clock, CODE, fakeSso, flow, ID, leaks, PW } from "./moodori-vpn-keep-sso-fake.ts";

test("SSO page, account and code, then the portal: the one-step view and the older two-step one both end OK", async () => {
  const one = await flow({ oneStep: true, after: "portal" });
  expect(one).toEqual({ r: "OK", creds: 1, sent: [true], typed: { "#login_id": ID.length, "#login_pwd": PW.length, "#otp_code": CODE.length },
    steps: ["type #login_id", "type #login_pwd", "type #otp_code", "loginProc"] });
  const two = await flow({ oneStep: false, after: "portal" });
  expect({ r: two.r, steps: two.steps }).toEqual({ r: "OK", steps: ["otp tab", "type #login_id", "type #login_pwd", "loginProc", "type #otp_code", "loginProc"] });
  expect(await flow({ already: true })).toEqual({ r: "OK already", steps: [], typed: {}, creds: 0, sent: [] });
  expect((await flow({ oneStep: true, after: "portal", stale: true })).r).toBe("OK"); // a dialog from before is not the answer
});

// The keeper's real CDP path on a fake Edge: its own tab, closed after; never an open page (the owner's portal tab).
test("the SSO login runs in a tab of its own, closed after, never in an open portal page", async () => {
  const f = fakeSso({ oneStep: true, after: "portal" }), seen: string[] = [];
  const edge = Bun.serve({ port: 0, hostname: "127.0.0.1",
    fetch(req, srv) {
      const u = new URL(req.url);
      seen.push(`${req.method} ${u.pathname}${u.search}`);
      if (u.pathname === "/json/list") return Response.json([{ type: "page", url: PORTAL_MAIN, webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/owner" }]);
      if (u.pathname === "/json/new") return Response.json({ id: "own1", webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/own1" });
      if (u.pathname.startsWith("/json/close/")) return new Response("closed");
      return srv.upgrade(req) ? undefined : new Response("no", { status: 404 });
    },
    websocket: { async message(ws, data) {
      const m = JSON.parse(String(data)) as { id: number; method: string; params?: Record<string, unknown> };
      ws.send(JSON.stringify({ id: m.id, ...(await f.V.send(m.method, m.params ?? {})) }));
    } },
  });
  const dir = mkdtempSync(join(tmpdir(), "vault-sso-tab-")); writeFileSync(join(dir, "motp.json"), JSON.stringify({ secret: "00112233" }));
  const c = keepConfig({ enabled: true, pcSsh: "user@pc.example", vpnUrl: "https://vpn.example.com/", credsCommand: ["creds"], motpFile: join(dir, "motp.json"), cdpPort: edge.port, edgePort: 9222 });
  if (!c.on) throw new Error("expected on");
  const d = realDeps(c.options, async () => ({ code: 0, out: `${ID}\n${PW}\n`, err: "" }),
    { now: () => 15_000, sleep: (ms: number) => (ms >= 10_000 ? new Promise<void>(() => {}) : Promise.resolve()) });
  try { expect([await d.ssoLogin!(), d.ssoSent!()]).toEqual(["OK", true]); } finally { edge.stop(true); }
  expect(seen.filter((s) => s.startsWith("PUT") || s.includes("/json/"))).toEqual([`PUT /json/new?${SSO_URL}`, "GET /json/close/own1"]);
});

test("a wrong password or a lockout sends the account once and ends with its category only; a captcha stops before it", async () => {
  const wrong = await flow({ oneStep: true, after: "wrong" });
  const locked = await flow({ oneStep: true, after: "locked" });
  const captcha = await flow({ oneStep: true, captcha: true });
  expect([wrong.r, locked.r, captcha.r]).toEqual(["FAIL dialog", "FAIL locked", "FAIL captcha"]);
  expect([wrong, locked].map((f) => f.steps.filter((s) => s === "loginProc").length)).toEqual([1, 1]);
  expect({ creds: captcha.creds, sent: captcha.sent }).toEqual({ creds: 0, sent: [] });
  expect(leaks([wrong, locked, captcha])).toEqual([]);
  expect([wrong, locked, captcha].map((f) => f.steps.includes("reopen portal"))).toEqual([false, false, false]); // a dialog pauses at once
});

// 2026-12-10: the keeper's flows often miss their final page while the login itself went through. A false pause calls
// on the owner's hand, the worst outcome (he asked why he should log in at all), so the reopened portal decides.
test("a login that went through but never showed its final page is OK when the reopened portal greets the owner", async () => {
  const set = await flow({ oneStep: true, after: "settled" });
  expect({ r: set.r, last: set.steps.slice(-2), sent: set.sent }).toEqual({ r: "OK", last: ["loginProc", "reopen portal"], sent: [true] });
});

test("the same ending without the greeting is still a post-send failure that pauses the keeper", async () => {
  const unset = await flow({ oneStep: true, after: "settled-no-welcome" });
  expect({ r: unset.r, last: unset.steps.slice(-2) }).toEqual({ r: "FAIL", last: ["loginProc", "reopen portal"] });
});

test("the keeper's turn on a set session that missed its final page answers ok with no pause, and the read retries once", async () => {
  const o = options();
  const turn = async (after: "settled" | "settled-no-welcome") => {
    const f = fakeSso({ oneStep: true, after });
    let sent = false;
    const { d, calls } = keeper([]);
    const real: KeepDeps = { ...d, ssoLogin: () => ssoFlow(f.V, f.creds, () => CODE, clock, (s) => { sent = s; }), ssoSent: () => sent };
    return { answer: await ssoTurn(o, { fails: 0 }, real, MON_10_KST), stops: calls.filter((c) => c.startsWith("stop:")) };
  };
  expect(await turn("settled")).toEqual({ answer: "ok", stops: [] });
  expect(await turn("settled-no-welcome")).toEqual({ answer: "stopped", stops: ["stop:SSO FAIL"] });
  let reads = 0;
  const read = async () => { if (reads++ === 0) throw new Error("owner_auth_required"); return "list"; };
  expect([await readWithSso(read, async () => (await turn("settled")).answer, () => {}), reads]).toEqual(["list", 2]);
});

const MON_10_KST = new Date("2026-11-02T01:00:00Z");
const options = (): KeepOptions => {
  const c = keepConfig({ enabled: true, pcSsh: "user@pc.example", vpnUrl: "https://vpn.example.com/", credsCommand: ["creds"], motpFile: "/x/motp.json" });
  if (!c.on) throw new Error("expected on");
  return c.options;
};
// a keeper whose VPN reads state and whose SSO logins answer in turn; sent: each got as far as submitting the account
const keeper = (logins: string[], sent = false, state: "UP" | "DOWN" = "UP") => {
  const calls: string[] = [];
  let paused = false;
  const d: KeepDeps = {
    paused: async () => paused,
    state: async () => state,
    link: async () => ({ up: false, why: "not checked" }),
    ensureAgents: async () => { calls.push("tunnel"); },
    login: async () => { calls.push("vpn login"); return "OK"; },
    sent: () => false,
    ssoLogin: async () => { const r = logins.shift() ?? "FAIL"; calls.push(`sso:${r}`); return r; },
    ssoSent: () => sent,
    stop: async (why) => { calls.push(`stop:${why}`); paused = true; },
    restartAgent: async () => {}, restartEdge: async () => {}, wait: async () => {},
    log: (line) => calls.push(`log:${line}`),
  };
  return { d, calls };
};
const at = (ms: number) => new Date(MON_10_KST.getTime() + ms);

test("an SSO login that fails after the account was sent stops the keeper at once: no second login until the pause is removed", async () => {
  const o = options();
  const s = { fails: 0 };
  const { d, calls } = keeper(["FAIL dialog", "OK"], true);
  expect(await ssoTurn(o, s, d, at(0))).toBe("stopped");
  expect(await ssoTurn(o, s, d, at(SSO_GAP_MS * 2))).toBe("stopped");
  expect(calls).toEqual(["tunnel", "sso:FAIL dialog", "log:SSO_LOGIN FAIL dialog", "stop:SSO FAIL dialog", `log:STOP the SSO login failed; no login until ${o.pauseFile} is removed`]);
});

test("a tunnel error before this turn's login is a counted failure, not a stop, even after an earlier login sent the account", async () => {
  const o = options(), s = { fails: 0 };
  const { d, calls } = keeper(["OK"], true);
  const broken: KeepDeps = { ...d, ensureAgents: async () => { throw new Error("tunnel down"); } };
  expect([await ssoTurn(o, s, d, at(0)), await ssoTurn(o, s, broken, at(SSO_GAP_MS))]).toEqual(["ok", "failed"]);
  expect(calls.filter((c) => c.startsWith("stop:"))).toEqual([]);
});

test("failures before the account was sent count, and maxFails of them in a row stop the keeper; an OK resets the count", async () => {
  const o = options();
  const s = { fails: 0 };
  const { d, calls } = keeper(["no login page", "OK", "no login page", "ERR SSO page", "no login page", "OK"]);
  const answers = [];
  for (let i = 0; i < 6; i++) answers.push(await ssoTurn(o, s, d, at(i * SSO_GAP_MS)));
  expect(answers).toEqual(["failed", "ok", "failed", "failed", "stopped", "stopped"]);
  expect(calls.filter((c) => c.startsWith("stop:"))).toEqual(["stop:SSO no login page (3 in a row)"]);
});

test("no SSO login while the VPN is down, outside the window, or within the gap after the last one", async () => {
  const o = options();
  const down = keeper(["OK"], false, "DOWN");
  expect(await ssoTurn(o, { fails: 0 }, down.d, MON_10_KST)).toBe("vpn_unavailable");
  const night = keeper(["OK"]);
  expect(await ssoTurn(o, { fails: 0 }, night.d, new Date("2026-11-02T14:00:00Z"))).toBe("outside_window");
  const twice = keeper(["OK", "OK"]);
  const s = { fails: 0 };
  expect([await ssoTurn(o, s, twice.d, at(0)), await ssoTurn(o, s, twice.d, at(SSO_GAP_MS - 1))]).toEqual(["ok", "too_soon"]);
  expect([down.calls, night.calls, twice.calls.filter((c) => c.startsWith("sso:"))]).toEqual([[], [], ["sso:OK"]]);
});

test("a read that meets the sign-in asks the keeper once and reads once more, only on ok; the sign-in again stays owner_auth_required", async () => {
  const auth = () => Promise.reject(new Error("owner_auth_required"));
  const run = async (reads: (() => Promise<string>)[], answer: string) => {
    let n = 0, asked = 0, fresh = 0;
    const r = await readWithSso(() => reads[n++]!(), async () => { asked++; return answer; }, () => { fresh++; })
      .then((v) => v, (e: Error) => e.message);
    return { r, reads: n, asked, fresh };
  };
  expect(await run([auth, async () => "list"], "ok")).toEqual({ r: "list", reads: 2, asked: 1, fresh: 1 });
  expect(await run([auth, auth, async () => "never"], "ok")).toEqual({ r: "owner_auth_required", reads: 2, asked: 1, fresh: 1 });
  expect(await run([auth, async () => "never"], "stopped")).toEqual({ r: "owner_auth_required", reads: 1, asked: 1, fresh: 0 });
  expect(await run([() => Promise.reject(new Error("keeper_busy"))], "ok")).toEqual({ r: "keeper_busy", reads: 1, asked: 0, fresh: 0 });
});

test("the request and its answer carry an id and a category only; a second reader joins the waiting request; no answer times out", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vault-sso-"));
  const req = join(dir, "sso-request"), res = join(dir, "sso-result");
  let t = 0;
  const now = () => t;
  // the keeper answers at the reader's second look
  const keeperAt = (looks: number, category: string) => async () => { t += 500; if (--looks === 0) answerSso(ssoRequestWaiting(req)!, category, req, res); };
  expect(await askKeeperSso(keeperAt(2, "ok"), 100_000, now, req, res)).toBe("ok");
  expect({ request: existsSync(req), result: /^[0-9a-f]{16} ok\n$/.test(readFileSync(res, "utf8")) }).toEqual({ request: false, result: true });
  writeFileSync(req, "0123456789abcdef\n", { mode: 0o600 });
  expect(await askKeeperSso(keeperAt(1, "stopped"), 100_000, now, req, res)).toBe("stopped");
  expect(await askKeeperSso(async () => { t += 500; }, 2_000, now, req, res)).toBe("timeout");
  expect(existsSync(req)).toBe(false);
  writeFileSync(req, "not an id\n", { mode: 0o600 });
  expect([ssoRequestWaiting(req), existsSync(req)]).toEqual([undefined, false]);
  // a request no reader still waits for (killed) never starts a login
  writeFileSync(req, "0123456789abcdef\n", { mode: 0o600 });
  const old = (Date.now() - SSO_WAIT_MS - 5000) / 1000;
  utimesSync(req, old, old);
  expect([ssoRequestWaiting(req), existsSync(req)]).toEqual([undefined, false]);
});

test("the keeper answers a waiting request in its round, under its lock, and logs only the category", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vault-sso-run-"));
  const cfg = join(dir, "vpn-keep.json");
  writeFileSync(cfg, JSON.stringify({ enabled: true, pcSsh: "user@pc.example", vpnUrl: "https://vpn.example.com/", credsCommand: ["creds"],
    motpFile: "/x/motp.json", pauseFile: join(dir, "pause"), inbox: join(dir, "inbox.jsonl") }));
  const v = { lock: join(dir, "edge.lock"), ready: join(dir, "portal-ready"), ssoRequest: join(dir, "sso-request"), ssoResult: join(dir, "sso-result") };
  writeFileSync(v.ssoRequest, "fedcba9876543210\n", { mode: 0o600 });
  const { d, calls } = keeper(["OK"]);
  const printed: string[] = [];
  const rc = await keepRun(cfg, { once: true, makeDeps: () => d, sleep: async () => {}, now: () => MON_10_KST, print: (l) => printed.push(l), vaultRound: v });
  expect({ rc, answer: readFileSync(v.ssoResult, "utf8"), request: existsSync(v.ssoRequest), sso: calls.filter((c) => c.includes("SSO") || c.startsWith("sso:")) })
    .toEqual({ rc: 0, answer: "fedcba9876543210 ok\n", request: false, sso: ["sso:OK", "log:SSO_LOGIN OK"] });
  expect(leaks([calls, printed, readFileSync(v.ssoResult, "utf8")])).toEqual([]);
});

// keepRun forever, until its sleeps run out: each sleep can first do something (write a request)
const runFor = async (cfg: string, d: KeepDeps, v: { lock: string; ready: string; ssoRequest: string; ssoResult: string }, sleeps: (() => void)[]) => {
  const slept: number[] = [];
  const run = keepRun(cfg, { once: false, makeDeps: () => d, now: () => MON_10_KST, print: () => {}, vaultRound: v,
    sleep: async (ms) => { slept.push(ms); const next = sleeps.shift(); if (!next) throw new Error("enough"); next(); } });
  return { slept, end: await run.then(String, (e: Error) => e.message) };
};

test("a waiting request is answered without an extra check, and a busy lock or an error still sleeps between rounds", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vault-sso-loop-"));
  const cfg = join(dir, "vpn-keep.json");
  writeFileSync(cfg, JSON.stringify({ enabled: true, pcSsh: "user@pc.example", vpnUrl: "https://vpn.example.com/", credsCommand: ["creds"],
    motpFile: "/x/motp.json", pauseFile: join(dir, "pause"), inbox: join(dir, "inbox.jsonl") }));
  const v = { lock: join(dir, "edge.lock"), ready: join(dir, "portal-ready"), ssoRequest: join(dir, "sso-request"), ssoResult: join(dir, "sso-result") };
  const { d, calls } = keeper(["OK"]); let checks = 0;
  const counted: KeepDeps = { ...d, state: async () => { checks++; return "UP"; } };
  const ask = () => writeFileSync(v.ssoRequest, "fedcba9876543210\n", { mode: 0o600 });
  // round 1 checks; a request comes in its first 1 s step, round 2 answers it with no second check
  const woken = await runFor(cfg, counted, v, [ask]);
  expect({ ...woken, checks, answer: readFileSync(v.ssoResult, "utf8"), sso: calls.filter((c) => c.startsWith("sso:")) })
    .toEqual({ slept: [1000, 1000], end: "enough", checks: 2, answer: "fedcba9876543210 ok\n", sso: ["sso:OK"] });
  // a reader holds the lock while a request waits: every round still sleeps
  ask();
  const held = tryEdgeLock(v.lock, true);
  try { expect(await runFor(cfg, counted, v, [() => {}, () => {}])).toEqual({ slept: [1000, 1000, 1000], end: "enough" }); } finally { held?.(); }
  // the VPN state throws in every round while a request waits: still a sleep each round, and the read gets an answer
  const throwing: KeepDeps = { ...d, state: async () => { throw new Error("ssh down"); } };
  expect((await runFor(cfg, throwing, v, [() => {}])).slept.every((ms) => ms > 0)).toBe(true);
  expect(readFileSync(v.ssoResult, "utf8")).toBe("fedcba9876543210 unavailable\n");
});
