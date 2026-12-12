import { expect, spyOn, test } from "bun:test";
import { agentFrom, realDeps } from "../../setups/moodori-vpn-keep/keep.ts";
import { options } from "./fixtures/vpn-keep.ts";

// What the PC answers for the agent: is SecuwayUPort running, and the body its local port gives the portal's own check
// (2026-12-11 09:19 KST, a freshly started agent: checkdriver "1").
const READY = 'P|True\r\nB|sslcallback({"check":[{"version":"20250131","checkdriver":"1"}]})\r\n';

test("the agent is ready only when its local port gives the portal's check checkdriver 1", () => {
  expect([
    agentFrom(READY),
    agentFrom('P|True\r\nB|sslcallback({"check":[{"version":"20250131","checkdriver":"0"}]})\r\n'),
    agentFrom("P|True\r\nB|\r\n"),
    agentFrom("P|False\r\nB|\r\n"),
    agentFrom(""),
    agentFrom("warning line\nP|True\nB|sslcallback({\"check\":[{\"checkdriver\":\"1\"}]})\r"),
    agentFrom("P|True\r\n"),
  ]).toEqual(["ready", "not ready", "no answer", "gone", "unreachable", "ready", "no answer"]);
});

// A fake PC for restartAgent: each Start-ScheduledTask launches an agent that answers `lives` in turn (true: ready from
// the next look; false: it crashes on start as SecuwayUPort did at 09:06 and 09:11 KST on 2026-12-11, c0000005).
// answer: what a started agent's look gives ("ready", "not ready": running with checkdriver 0, "gone": crashed);
// unreachable: every look after the first fails as an ssh that cannot reach the PC
const agentPc = (lives: ("ready" | "not ready" | "gone")[], unreachable = false, crashAtLook = 0) => {
  const pc = { starts: 0, now: "gone" as string, looks: 0 };
  const runner = async (argv: readonly string[]) => {
    const ps = Buffer.from(argv.at(-1) ?? "", "base64").toString("utf16le");
    if (ps.includes("Stop-Process -Name SecuwayUPort")) pc.now = "gone";
    if (ps.includes("Start-ScheduledTask")) pc.now = lives[pc.starts++] ?? "gone";
    if (ps.includes("127.0.0.1:34028")) {
      pc.looks++;
      if (crashAtLook && pc.looks === crashAtLook + 1 && pc.starts === 1) pc.now = "gone";
      if (unreachable && pc.looks > 1) return { code: 255, out: "", err: "fake ssh: no route to host" };
      const out = pc.now === "ready" ? READY : pc.now === "not ready" ? 'P|True\r\nB|sslcallback({"check":[{"checkdriver":"0"}]})\r\n' : "P|False\r\nB|\r\n";
      return { code: 0, out, err: "" };
    }
    return { code: 0, out: "", err: "" };
  };
  return { pc, runner };
};

const restartWith = async (pc: ReturnType<typeof agentPc>) => {
  const said = spyOn(console, "log").mockImplementation(() => {});
  try {
    await realDeps(options(), pc.runner, { now: () => 0, sleep: async () => {} }).restartAgent();
    return { starts: pc.pc.starts, looks: pc.pc.looks, logs: said.mock.calls.map((c) => String(c[0]).split(" ").slice(1).join(" ")) };
  } finally { said.mockRestore(); }
};

test("an agent that is gone on two looks in a row is started again, three starts at most; the restart ends once it is ready", async () => {
  expect(await restartWith(agentPc(["gone", "ready"]))).toEqual({ starts: 2, looks: 3, logs: ["AGENT_START_AGAIN 2"] });
  expect(await restartWith(agentPc(["gone", "gone", "gone", "gone"]))).toEqual({ starts: 3, looks: 6, logs: ["AGENT_START_AGAIN 2", "AGENT_START_AGAIN 3"] });
  // gone only on the last two looks: the start there still gets one look after it
  expect(await restartWith(agentPc(["not ready"], false, 10))).toEqual({ starts: 2, looks: 13, logs: ["AGENT_START_AGAIN 2"] });
});

test("an agent that runs but is not ready is waited for, never started again, for the twelve looks", async () => {
  expect(await restartWith(agentPc(["not ready"]))).toEqual({ starts: 1, looks: 12, logs: [] });
});

test("a PC that cannot be reached ends the agent restart at that look instead of trying every look", async () => {
  expect(await restartWith(agentPc(["not ready"], true))).toEqual({ starts: 1, looks: 2, logs: [] });
});
