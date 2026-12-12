import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keepConfig, keepTick, realDeps, type KeepDeps, type KeepOptions } from "../../../setups/moodori-vpn-keep/keep.ts";

// A fake owner's PC behind the real keep path (ssh PowerShell, CDP over a websocket): after a VPN drop MooDori's Edge
// keeps its portal tab on the agent check page (activexloading) until that Edge is started again; a restarted Secuway
// agent does not move it (vpn-keep.log 2026-11-08T23:03:52Z and 23:41:17Z).
// msedge processes as the PC lists them (pid, a tab, the command line): MooDori's browser and renderer, the owner's own
// Edge, and two other profiles whose names only start like hers
export const EDGES = [
  '101\t"C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe" --remote-debugging-port=9222 --user-data-dir="C:\\Users\\orien\\AppData\\Local\\moodori-edge"',
  '102\t"C:\\x\\msedge.exe" --type=renderer --user-data-dir="C:\\Users\\orien\\AppData\\Local\\moodori-edge" --lang=ko',
  '201\t"C:\\x\\msedge.exe" --profile-directory=Default',
  '202\t"C:\\x\\msedge.exe" --user-data-dir="C:\\profiles\\moodori-edge personal"',
  '203\t"C:\\x\\msedge.exe" --user-data-dir=C:\\profiles\\moodori-edge2 --type=gpu-process',
].join("\r\n");
// endsAtBookmark false: after the OTP is sent the portal shows some other page than bookmark, while the tunnel comes up
// (vpn-keep.log 2026-11-11T08:43:36Z RELOGIN FAIL with sslvpn.log Completed at 17:43:05 KST).
// page: the tab is on login.jsp from the start, not on the agent check page (ready); login.jsp reads not complete for
// that many checks (loading); the MOTP choice reads PUSH again right before the login button (reset); the portal
// answers the account on login.jsp (noCert), with a dialog as for a wrong password (dialog); the tunnel never comes up
// (noTunnel); login.jsp has no login button (noButton).
type PcPage = { ready?: boolean; loading?: number; reset?: boolean; noCert?: boolean; dialog?: boolean; noTunnel?: boolean; noButton?: boolean; unreachableLink?: boolean; credsExit?: number; motpMissing?: boolean; pageException?: boolean; prepExit?: number };
const fakePc = (edgeRestartHelps: boolean, endsAtBookmark = true, page: PcPage = {}) => {
  const pc = { stuck: !page.ready, stage: "login", focused: "", dialog: false, value: {} as Record<string, number>, agentRestarts: 0, edgeRestarts: [] as string[], loading: page.loading ?? 0, steps: [] as string[], links: 0, taskCalls: 0 };
  const up = () => pc.stage === "done" && !page.noTunnel; // sslvpn.log has a Completed start
  const url = () => `https://vpn.example.com/${pc.stuck ? "activexloading" : pc.stage === "login" ? "login" : pc.stage === "cert" ? "flag3_cert" : endsAtBookmark ? "bookmark" : "main"}.jsp`;
  const val = (value: unknown) => ({ result: { type: typeof value, value } });
  const answer = (method: string, params: Record<string, unknown>): unknown => {
    if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "top", url: "https://vpn.example.com/" }, childFrames: [{ frame: { id: "f", url: url() } }] } };
    if (method === "Page.navigate") return { frameId: "top" };
    if (method === "Page.createIsolatedWorld") return { executionContextId: 7 };
    if (method === "Input.insertText") { pc.value[pc.focused] = String(params["text"]).length; pc.steps.push(pc.focused); return {}; }
    if (method !== "Runtime.evaluate") return {};
    const x = String(params["expression"]);
    const name = /\[name=(\w+)\]/.exec(x)?.[1] ?? "";
    if (x.includes("readyState")) { pc.steps.push("ready?"); return page.pageException ? { exceptionDetails: { text: "fake page echo must stay private" } } : val(pc.loading-- > 0 ? "interactive" : "ready"); }
    if (x.includes("vxs") && x.includes("e.click()")) { pc.steps.push("MOTP"); return val(true); }
    if (x.includes("vxs")) return val(!page.reset); // the choice read again right before the login button
    if (x.startsWith("!!")) return val(true);
    if (x.includes("e.focus()")) { pc.focused = name; return val(true); }
    if (x.includes("e.value.length")) return val(pc.value[name] ?? 0);
    if (x.includes("go(")) { if (page.noButton) return val(false); pc.steps.push("login"); if (!page.noCert) pc.stage = "cert"; pc.dialog = page.dialog === true; return val(true); }
    if (x.includes("전송")) { pc.steps.push("OTP"); pc.stage = "done"; return val(true); }
    return val(undefined);
  };
  const edge = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req, srv) {
      const path = new URL(req.url).pathname;
      if (path === "/json/version") return Response.json({});
      if (path === "/json/list") return Response.json([{ type: "page", url: url(), webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/1" }]);
      return srv.upgrade(req) ? undefined : new Response("not found", { status: 404 });
    },
    websocket: {
      message(ws, data) {
        const m = JSON.parse(String(data)) as { id: number; method: string; params?: Record<string, unknown> };
        ws.send(JSON.stringify({ id: m.id, result: answer(m.method, m.params ?? {}) }));
        if (pc.dialog) { pc.dialog = false; ws.send(JSON.stringify({ method: "Page.javascriptDialogOpening", params: { message: "fake wrong password dialog" } })); }
      },
    },
  });
  const runner = async (argv: readonly string[]) => {
    if (argv[0] !== "ssh") { pc.steps.push("creds"); return { code: page.credsExit ?? 0, out: "the-id\nthe-pw\n", err: "" }; } // credsCommand
    const ps = Buffer.from(argv.at(-1) ?? "", "base64").toString("utf16le");
    if (ps.includes("Start-ScheduledTask")) {
      pc.taskCalls++;
      if (page.prepExit) return { code: page.prepExit, out: "", err: "fake Windows SSH detail" };
    }
    if (ps.includes("Stop-Process -Name SecuwayUPort")) pc.agentRestarts++;
    if (ps.includes("Win32_Process")) return { code: 0, out: EDGES, err: "" };
    if (ps.includes("Stop-Process -Id")) {
      pc.edgeRestarts.push(ps);
      if (edgeRestartHelps) pc.stuck = false;
    }
    // sslvpn.log as the PC writes it: local time (KST, offset 540 min); the round began at 08:41:00 KST
    if (ps.startsWith("$q=")) {
      pc.links++;
      if (page.unreachableLink) return { code: 255, out: "", err: "fake SSH disconnect" };
      return { code: 0, out: `C|${up() ? "2026-11-09 08:41:20 Initialization Sequence Completed" : "2026-11-09 08:37:00 SIGTERM[soft]"}\r\n540\r\nT|True\r\n`, err: "" };
    }
    if (ps.startsWith("$p=")) return { code: 0, out: up() ? "L|Mon Nov 09 08:40:00 2026 Initialization Sequence Completed\r\n1" : "L|Mon Nov 09 08:37:00 2026 SIGTERM[soft]\r\n0", err: "" };
    return { code: 0, out: "", err: "" };
  };
  return { pc, edge, runner };
};

const MON_0841_KST = new Date("2026-11-08T23:41:00Z");
// a login that did not end OK: on the agent check page, on login.jsp before the account went (every step at 0 s: the

// every wait of the flow is instant and the 10 s CDP timeouts never fire; at 15 s into a TOTP period the flow
// itself never waits 10 s or more for a fresh code
const clock = { now: () => 15_000, sleep: (ms: number) => (ms >= 10_000 ? new Promise<void>(() => {}) : Promise.resolve()) };
// pauseIsDir, inboxIsDir: that path is a folder, so writing it fails (EISDIR)
export const tick = async (edgeRestartHelps: boolean, endsAtBookmark = true, page: PcPage = {}, ticks = 1, pauseIsDir = false, inboxIsDir = false) => {
  const { pc, edge, runner } = fakePc(edgeRestartHelps, endsAtBookmark, page);
  const dir = mkdtempSync(join(tmpdir(), "vpn-keep-edge-"));
  const motp = join(dir, "motp.json");
  writeFileSync(motp, JSON.stringify(page.motpMissing ? {} : { secret: "00112233" }));
  const pauseFile = join(dir, "pause"); // never the host's own /tmp/moodori-vpn-keep.pause
  if (pauseIsDir) mkdirSync(pauseFile);
  const inbox = join(dir, "state", "discord", "inbox.jsonl"); // never the host's own inbox
  if (inboxIsDir) mkdirSync(inbox, { recursive: true });
  const c = keepConfig({ enabled: true, pcSsh: "user@pc.example", vpnUrl: "https://vpn.example.com/", credsCommand: ["creds"], motpFile: motp, cdpPort: edge.port, pauseFile, inbox });
  if (!c.on) throw new Error("expected on");
  const o: KeepOptions = c.options;
  const logs: string[] = [];
  const spawn = () => { throw new Error("the fake Edge answers, no tunnel is started"); };
  const d: KeepDeps = { ...realDeps(o, runner, clock, {}, spawn), log: (line) => logs.push(line) };
  const s = { fails: 0 };
  try {
    for (let i = 0; i < ticks; i++) await keepTick(o, s, d, MON_0841_KST);
  } finally {
    edge.stop(true);
  }
  const pause = existsSync(pauseFile) && !pauseIsDir ? readFileSync(pauseFile, "utf8") : null;
  const notices = existsSync(inbox) && !inboxIsDir ? readFileSync(inbox, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
  return { logs, agentRestarts: pc.agentRestarts, edgeRestarts: pc.edgeRestarts, steps: pc.steps, links: pc.links, taskCalls: pc.taskCalls, pauseFile, pause, notices };
};
