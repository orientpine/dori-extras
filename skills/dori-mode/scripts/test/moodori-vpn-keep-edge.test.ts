import { expect, test } from "bun:test";
import { EDGE_NO_THROTTLE, edgePids, edgeThrottled, psQuote } from "../../setups/moodori-vpn-keep/keep.ts";
import { EDGES, tick } from "./fixtures/vpn-keep-edge.ts";

// clock below stands still)
const DIAG_STUCK = "RELOGIN_DIAG dialogs=0 frames=other page=- account=- cert=- code=- end=0";

test("a portal tab left on the agent check page after the agent restart gets MooDori's Edge started again, then the login goes on", async () => {
  const r = await tick(true);
  expect({ logs: r.logs, agentRestarts: r.agentRestarts, edgeRestarts: r.edgeRestarts.length }).toEqual({
    logs: ["DOWN", DIAG_STUCK, "RELOGIN_DIRECT FAIL", "EDGE_THROTTLED", "AGENT_RESTART", DIAG_STUCK, "VPN_EDGE_RESTART", "RELOGIN OK"],
    agentRestarts: 1,
    edgeRestarts: 1,
  });
});

test("a login whose portal never shows bookmark but whose sslvpn.log has a Completed start after the round began is RELOGIN OK", async () => {
  expect((await tick(true, false)).logs).toEqual(["DOWN", DIAG_STUCK, "RELOGIN_DIRECT FAIL", "EDGE_THROTTLED", "AGENT_RESTART", DIAG_STUCK, "VPN_EDGE_RESTART", "RELOGIN_DIAG dialogs=0 frames=other page=0 account=0 cert=0 code=0 end=0", "RELOGIN OK connected 2026-11-08T23:41:20.000Z (portal flow: FAIL)"]);
});

test("an Edge restart that does not help is tried once per round and the round fails as before", async () => {
  const r = await tick(false);
  expect({ logs: r.logs, edgeRestarts: r.edgeRestarts.length }).toEqual({ logs: ["DOWN", DIAG_STUCK, "RELOGIN_DIRECT FAIL", "EDGE_THROTTLED", "AGENT_RESTART", DIAG_STUCK, "VPN_EDGE_RESTART", DIAG_STUCK, "RELOGIN no login page"], edgeRestarts: 1 });
});

test("the Edge restart stops only the msedge processes of MooDori's profile, never every Edge of the owner", async () => {
  const [ps = ""] = (await tick(true)).edgeRestarts;
  expect({ stops: /Stop-Process -Id ([\d,]+) /.exec(ps)?.[1], byName: /-Name\s+msedge|taskkill/i.test(ps), startsTask: ps.includes("Start-ScheduledTask -TaskName 'moodori-edge'") }).toEqual({ stops: "101,102", byName: false, startsTask: true });
});

test("MooDori's Edge is the one whose --user-data-dir ends in exactly edgeProfile, however the argument is quoted", () => {
  expect(edgePids(EDGES, "moodori-edge")).toEqual([101, 102]);
  expect(edgePids(EDGES, "MOODORI-EDGE")).toEqual([101, 102]); // Windows paths ignore case
  expect(edgePids(EDGES, "moodori-edge personal")).toEqual([202]);
  expect(edgePids('7\tmsedge.exe "--user-data-dir=C:\\a b\\moodori-edge\\"\nx\tmsedge.exe --user-data-dir=C:\\moodori-edge\n8', "moodori-edge")).toEqual([7]);
});

// 2026-12-11 01:21-01:23Z: MooDori's Edge tab reported visibilityState hidden; its agent check page sent one agent
// request in 35 s where its own loop sends one a second, so the page never reached login.jsp until Edge was started
// again. Started without these flags a hidden Edge throttles the page's timers.
test("MooDori's Edge is throttled when its browser process lacks any of the no-throttle flags; renderers and other profiles do not count", () => {
  const flagged = EDGES.replace('--remote-debugging-port=9222', `--remote-debugging-port=9222 ${EDGE_NO_THROTTLE}`);
  expect([
    edgeThrottled(EDGES, "moodori-edge"),
    edgeThrottled(flagged, "moodori-edge"),
    edgeThrottled(flagged.replace("--disable-renderer-backgrounding", ""), "moodori-edge"),
    edgeThrottled(EDGES, "no-such-profile"),
    // features in another order and with one more: still unthrottled
    edgeThrottled(flagged.replace("--disable-features=IntensiveWakeUpThrottling,CalculateNativeWinOcclusion", "--disable-features=CalculateNativeWinOcclusion,Foo,IntensiveWakeUpThrottling"), "moodori-edge"),
    // a later --disable-features wins in Chromium and drops ours
    edgeThrottled(flagged.replace("--remote-debugging-port=9222 --", "--remote-debugging-port=9222 --x --").replace('moodori-edge" --lang', 'moodori-edge" --lang').replace(EDGE_NO_THROTTLE, `${EDGE_NO_THROTTLE} --disable-features=Foo`), "moodori-edge"),
  ]).toEqual([true, false, true, false, false, true]);
});

test("a PowerShell single-quoted string keeps an apostrophe in a task name, straight or curly", () => {
  expect([psQuote("moodori-edge"), psQuote("MooDori's Edge"), psQuote("MooDori\u2019s")]).toEqual(["'moodori-edge'", "'MooDori''s Edge'", "'MooDori\u2019\u2019s'"]);
});
