import { expect, test } from "bun:test";
import { copyFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keepConfig, type KeepDeps, type KeepOptions, ssoFlow, ssoTurn } from "../../setups/moodori-vpn-keep/keep.ts";
import { keeperSso } from "../../setups/moodori-vpn-keep/keeper-sso.ts";
import { answerSso, askKeeperSso, SSO_WAIT_MS, ssoRequestWaiting } from "../../setups/moodori-vpn-keep/vault-edge.ts";
import { clock, CODE, fakeSso, ID, leaks, PW, type View } from "./moodori-vpn-keep-sso-fake.ts";

const MON_10_KST = new Date("2026-11-02T01:00:00Z"), SUN_10_KST = new Date("2026-11-01T01:00:00Z");
const options = (): KeepOptions => {
  const c = keepConfig({ enabled: true, pcSsh: "user@pc.example", vpnUrl: "https://vpn.example.com/", credsCommand: ["creds"], motpFile: "/x/motp.json" });
  if (!c.on) throw new Error("expected on");
  return c.options;
};

// The keeper's real turn (ssoTurn) on the fake SSO view, answering through the real request/result files: the CLI's
// one ask publishes a request, and the keeper's round answers it while the ask waits (no timer).
async function ask(view: View, keep: { paused?: boolean; now?: Date } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "keeper-sso-")), req = join(dir, "sso-request"), res = join(dir, "sso-result");
  const f = fakeSso(view), logins: string[] = [], logs: string[] = [];
  const d = {
    paused: async () => keep.paused === true, state: async () => "UP", ensureAgents: async () => {},
    ssoLogin: async () => { logins.push("sso"); return ssoFlow(f.V, f.creds, () => CODE, clock); },
    ssoSent: () => false, stop: async () => {}, log: (l: string) => logs.push(l),
  } as unknown as KeepDeps;
  let answered = false;
  const sleep = async () => {
    const id = ssoRequestWaiting(req);
    if (id && !answered) { answered = true; answerSso(id, await ssoTurn(options(), { fails: 0 }, d, keep.now ?? MON_10_KST), req, res); }
  };
  const answer = await keeperSso(() => askKeeperSso(sleep, SSO_WAIT_MS, Date.now, req, res));
  return { answer, logins, logs, typed: f.pg.typed };
}

test("keeper.sso answers ok when the keeper's SSO login answers OK", async () => {
  const r = await ask({ oneStep: true, after: "portal" });
  expect([r.answer, r.logins]).toEqual(["ok", ["sso"]]);
});

test("keeper.sso counts the keeper's OK already (the session still held) as ok", async () => {
  const r = await ask({ already: true });
  expect([r.answer, r.logins, r.typed]).toEqual(["ok", ["sso"], {}]);
  expect(r.logs).toEqual(["SSO_LOGIN OK already"]);
});

test("a paused keeper or one outside its window answers its category with no login", async () => {
  expect(await ask({ oneStep: true, after: "portal" }, { paused: true })).toMatchObject({ answer: "stopped", logins: [] });
  expect(await ask({ oneStep: true, after: "portal" }, { now: SUN_10_KST })).toMatchObject({ answer: "outside_window", logins: [] });
});

test("keeper.sso without the keeper's vault-edge.ts (MIS v2.1 rolled back from an older stage) answers unavailable", async () => {
  const alone = join(mkdtempSync(join(tmpdir(), "keeper-sso-alone-")), "keeper-sso.ts");
  copyFileSync(join(import.meta.dir, "../../setups/moodori-vpn-keep/keeper-sso.ts"), alone);
  const m = await import(alone) as { keeperSso: typeof keeperSso; askKeeper: () => Promise<string> };
  expect(await m.keeperSso(m.askKeeper)).toBe("unavailable");
});

test("keeper.sso prints only the category: no account, code or other text, and an unknown answer is unavailable", async () => {
  const wrong = await ask({ oneStep: true, after: "wrong" });
  expect(wrong.answer).toBe("stopped"); // a wrong-password dialog stops the keeper
  expect(leaks([wrong.answer])).toEqual([]);
  expect(await keeperSso(async () => `FAIL dialog ${PW}`)).toBe("unavailable");
  expect(await keeperSso(async () => { throw new Error(ID); })).toBe("unavailable");
  // the CLI itself: any argument, or not the vault account, is unavailable; stdout is that one word
  for (const argv of [[], ["x"]]) {
    const p = Bun.spawn(["bun", join(import.meta.dir, "../../setups/moodori-vpn-keep/keeper-sso.ts"), ...argv], { stdout: "pipe", stderr: "pipe" });
    expect([await new Response(p.stdout).text(), await new Response(p.stderr).text(), await p.exited]).toEqual(["unavailable\n", "", 2]);
  }
});
