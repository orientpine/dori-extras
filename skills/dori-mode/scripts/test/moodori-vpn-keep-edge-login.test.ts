import { expect, spyOn, test } from "bun:test";
import { tick } from "./fixtures/vpn-keep-edge.ts";

const DIAG_FORM = "RELOGIN_DIAG dialogs=0 frames=login.jsp+other page=0 account=- cert=- code=- end=0";

// vpn-keep.log 2026-11-24T23:43:05Z: right after an agent restart the MOTP choice was clicked 1.5 s after login.jsp
// showed up, before its scripts and its onload (which chooses PUSH) were done, and that error gave up the day.
test("MOTP is chosen only once login.jsp reads complete, and only then is the account read, typed and sent", async () => {
  const r = await tick(true, true, { ready: true, loading: 3 });
  expect({ logs: r.logs, steps: r.steps, taskCalls: r.taskCalls }).toEqual({
    logs: ["DOWN", "RELOGIN_DIRECT OK", "RELOGIN OK"],
    taskCalls: 0,
    steps: ["ready?", "ready?", "ready?", "ready?", "MOTP", "creds", "userid", "userpw", "login", "usersms", "OTP"],
  });
});

test("a login.jsp that never reads complete fails the round before the account is even read, and is no stop", async () => {
  const r = await tick(true, true, { ready: true, loading: Number.POSITIVE_INFINITY });
  expect({ logs: r.logs, checks: r.steps.filter((x) => x === "ready?").length, other: r.steps.filter((x) => x !== "ready?"), pause: r.pause }).toEqual({
    logs: ["DOWN", DIAG_FORM, "RELOGIN_DIRECT FAIL", DIAG_FORM, "RELOGIN ERR OTP login choice not found or not chosen (login page not ready)"],
    checks: 60, // 30 for the login and 30 for the one more try, 15 s each
    other: [],
    pause: null,
  });
});

test("a MOTP choice read as PUSH again right before the login button stops the login before the account is sent", async () => {
  const r = await tick(true, true, { ready: true, reset: true });
  expect({ logs: r.logs, logins: r.steps.filter((x) => x === "login").length, pause: r.pause }).toEqual({
    logs: ["DOWN", DIAG_FORM, "RELOGIN_DIRECT FAIL", DIAG_FORM, "RELOGIN ERR OTP login choice was set back before the login"],
    logins: 0,
    pause: null,
  });
});

test("a round that sent the account and did not connect is a stop: no second login, the pause file says why, one inbox row tells the lead, no check logs in while it is there", async () => {
  const r = await tick(true, false, { ready: true, noTunnel: true }, 2);
  expect({ logs: r.logs, logins: r.steps.filter((x) => x === "login").length, links: r.links, pause: r.pause, notices: r.notices }).toEqual({
    logs: ["DOWN", "RELOGIN_DIAG dialogs=0 frames=other page=0 account=0 cert=0 code=0 end=0", "RELOGIN_DIRECT FAIL", "RELOGIN FAIL", `STOP the account was sent and the VPN did not come up; no login until ${r.pauseFile} is removed`],
    logins: 1,
    links: 24, // no dialog: 120 s of link checks before the stop
    pause: "1970-01-01T00:00:15.000Z RELOGIN FAIL\n",
    notices: [{
      ts: "1970-01-01T00:00:15.000Z", id: "vpn-keep-stop-1970-01-01T00:00:15.000Z", kind: "vpn-keep-stop", reason: "RELOGIN FAIL", pauseFile: r.pauseFile,
      content: `VPN keep stopped (RELOGIN FAIL): the account was sent and the VPN did not come up; no login until ${r.pauseFile} is removed`,
    }],
  });
});

test("an account the portal answers on login.jsp with a dialog (as for a wrong password) is a stop after the 30 s link check", async () => {
  const r = await tick(true, true, { ready: true, noCert: true, dialog: true });
  expect({ logs: r.logs, logins: r.steps.filter((x) => x === "login").length, links: r.links }).toEqual({
    logs: ["DOWN", "RELOGIN_DIAG dialogs=1 frames=login.jsp+other page=0 account=0 cert=- code=- end=0", "RELOGIN_DIRECT FAIL", "RELOGIN no cert", `STOP the account was sent and the VPN did not come up; no login until ${r.pauseFile} is removed`],
    logins: 1,
    links: 6,
  });
});

test("an account the portal leaves on login.jsp without a dialog is a stop only after the 120 s link check", async () => {
  const r = await tick(true, true, { ready: true, noCert: true });
  expect({ logs: r.logs, logins: r.steps.filter((x) => x === "login").length, links: r.links }).toEqual({
    logs: ["DOWN", "RELOGIN_DIAG dialogs=0 frames=login.jsp+other page=0 account=0 cert=- code=- end=0", "RELOGIN_DIRECT FAIL", "RELOGIN no cert", `STOP the account was sent and the VPN did not come up; no login until ${r.pauseFile} is removed`],
    logins: 1,
    links: 24,
  });
});

test("a bookmark page whose tunnel does not come up is a failed round, not a stop: the portal took the account and the code", async () => {
  const r = await tick(true, true, { ready: true, noTunnel: true });
  expect({ logs: r.logs, pause: r.pause, notices: r.notices }).toEqual({ logs: ["DOWN", "RELOGIN_DIRECT FAIL", "RELOGIN OK portal, VPN still down after 30 s (no Completed start after the last stop)"], pause: null, notices: [] });
});

test("a login.jsp without a login button sends no account: the round is tried again and is no stop", async () => {
  const r = await tick(true, true, { ready: true, noButton: true });
  expect({ logs: r.logs, creds: r.steps.filter((x) => x === "creds").length, pause: r.pause }).toEqual({ logs: ["DOWN", DIAG_FORM, "RELOGIN_DIRECT FAIL", DIAG_FORM, "RELOGIN ERR login button not found"], creds: 2, pause: null });
});

test("a submitted FAIL with unreachable link writes the pause file and prevents a second submission", async () => {
  const r = await tick(true, false, { ready: true, noTunnel: true, unreachableLink: true }, 2);
  expect(r.pause).toBe("1970-01-01T00:00:15.000Z RELOGIN FAIL (PC unreachable during link verification)\n");
  expect(r.steps.filter((step) => step === "login")).toHaveLength(1);
  expect(r.links).toBe(1);
  expect(r.logs.filter((line) => line.startsWith("STOP "))).toHaveLength(1);
  expect(r.notices.map((notice) => notice.reason)).toEqual(["RELOGIN FAIL"]);
});

test("keeper-authored diagnostics survive while CDP and page text are not logged", async () => {
  for (const [page, reason] of [
    [{ credsExit: 7 }, "credsCommand gave no id and password (exit 7)"],
    [{ motpMissing: true }, "motpFile has no secret"],
    [{ pageException: true }, "CDP/page failure"],
    [{ pageException: true, prepExit: 255 }, "Windows SSH/PowerShell failed (exit 255)"],
  ] as const) {
    const r = await tick(true, true, { ready: true, ...page });
    expect(r.logs.filter((line) => line.startsWith("RELOGIN ERR"))).toEqual([`RELOGIN ERR ${reason}`]);
    expect(r.logs.join("\n")).not.toContain("fake page echo");
    expect(r.agentRestarts).toBe(0);
  }
});

test("a stop whose pause file cannot be written still tells the lead, says the stop holds only until the keep restarts, and logs in no more", async () => {
  const r = await tick(true, false, { ready: true, noTunnel: true }, 2, true);
  const why = r.logs.find((l) => l.startsWith("STOP_NOT_SAVED"))?.match(/\((.*)\): the account/)?.[1] ?? "";
  expect({ logins: r.steps.filter((x) => x === "login").length, notices: r.notices.map((n) => ({ kind: n.kind, pauseNotSaved: n.pauseNotSaved === why && why !== "", content: n.content })) }).toEqual({
    logins: 1,
    notices: [{ kind: "vpn-keep-stop", pauseNotSaved: true, content: `VPN keep stopped (RELOGIN FAIL): the account was sent and the VPN did not come up; ${r.pauseFile} could not be written, so no login until the keep is restarted` }],
  });
});

test("an inbox that cannot be written logs STOP_NOTICE_FAILED and the stop holds, whether or not the pause file was written", async () => {
  const printed: string[] = [];
  const spy = spyOn(console, "log").mockImplementation((line: unknown) => { printed.push(String(line)); });
  try {
    const saved = await tick(true, false, { ready: true, noTunnel: true }, 2, false, true);
    const unsaved = await tick(true, false, { ready: true, noTunnel: true }, 2, true, true);
    expect([saved, unsaved].map((r) => ({ logins: r.steps.filter((x) => x === "login").length, stop: r.logs.filter((l) => l.startsWith("STOP")).map((l) => l.split(" ")[0]), pauseWritten: r.pause !== null }))).toEqual([
      { logins: 1, stop: ["STOP"], pauseWritten: true },
      { logins: 1, stop: ["STOP_NOT_SAVED"], pauseWritten: false },
    ]);
    expect(printed.filter((l) => / STOP_NOTICE_FAILED .*inbox\.jsonl \(.+\)$/.test(l)).length).toBe(2);
  } finally {
    spy.mockRestore();
  }
});
