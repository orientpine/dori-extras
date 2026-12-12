import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tryEdgeLock } from "../../setups/moodori-vpn-keep/vault-edge.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { credsFrom, inWindow, keepConfig, keepRun, realDeps, totp, vpnState, type Tunnel, type TunnelProc } from "../../setups/moodori-vpn-keep/keep.ts";
import { BASE, MON_10_KST, deps, options } from "./fixtures/vpn-keep.ts";

const KEEP = join(import.meta.dir, "../../setups/moodori-vpn-keep/keep.ts");

test("--once with a disabled config exits successfully without entering a recovery round", () => {
  const home = mkdtempSync(join(tmpdir(), "vpn-keep-off-"));
  try {
    const path = join(home, "disabled.json");
    writeFileSync(path, JSON.stringify({ enabled: false }));
    const p = Bun.spawnSync([process.execPath, KEEP, "--once"], {
      cwd: home,
      env: { HOME: home, PATH: home, DORI_ENV_FILE: "/dev/null", DORI_VPN_KEEP_CONFIG: path },
      timeout: 3000,
    });
    expect(p.exitCode).toBe(0);
    expect(p.stderr.toString()).toBe("");
    expect(p.stdout.toString().trim().split("\n")).toHaveLength(1);
    expect(p.stdout.toString()).toContain(`VPN_KEEP_OFF ${path} (enabled is not true)`);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("unsupported status and mixed flags are rejected before loading the keeper configuration", () => {
  for (const flags of [["--status"], ["--dry-run"], ["--once", "--status"], ["--unknown"]]) {
    const p = Bun.spawnSync([process.execPath, KEEP, ...flags], {
      env: { ...process.env, DORI_VPN_KEEP_CONFIG: "/dev/null", DORI_ENV_FILE: "/dev/null" },
    });
    expect(p.exitCode).toBe(2);
    expect(p.stderr.toString()).toContain("usage: keep.ts");
    expect(p.stdout.toString()).toBe("");
  }
});

test("vpn keep is off without a config file or without enabled: true, and an enabled config fills MooDori's defaults", () => {
  expect(keepConfig(undefined)).toEqual({ on: false, reason: "no config file" });
  expect(keepConfig({ ...BASE, enabled: "yes" })).toEqual({ on: false, reason: "enabled is not true" });
  expect(() => keepConfig({ enabled: true, vpnUrl: "https://vpn.example.com/" })).toThrow("credsCommand must be a non-empty argv array");
  expect(options()).toEqual({
    pcSsh: "user@pc.example", vpnUrl: "https://vpn.example.com/", credsCommand: ["printf", "id\\npw\\n"], motpFile: "/home/x/motp.json",
    secuwayTask: "moodori-secuway", edgeTask: "moodori-edge", edgeProfile: "moodori-edge", edgePort: 9222, cdpPort: 9224,
    days: [1, 2, 3, 4, 5], hours: [8, 20], timeZone: "Asia/Seoul", intervalMs: 60000, maxFails: 3, restMs: 900000, pauseFile: "/tmp/moodori-vpn-keep.pause", inbox: "/home/x/.dori/state/discord/inbox.jsonl",
  });
});

test("the VPN is up only when sslvpn.log's last start/stop line is a completed start and a SecuwaySSL process runs", () => {
  expect(vpnState("L|Thu Nov 05 08:01:02 2026 Initialization Sequence Completed\r\n1")).toBe("UP");
  expect(vpnState("L|Thu Nov 05 12:15:00 2026 SIGTERM[soft,exit-with-notification] received, process exiting\r\n1")).toBe("DOWN");
  expect(vpnState("L|Thu Nov 05 08:01:02 2026 Initialization Sequence Completed\r\n0")).toBe("DOWN");
  expect(vpnState("L|\r\n0")).toBe("DOWN");
  expect(vpnState("NOLOG\r\n0")).toBe("NOLOG");
  expect(vpnState("")).toBe("UNREACHABLE");
  expect(vpnState("L|")).toBe("UNREACHABLE"); // incomplete reply, not evidence that the process is absent
});

test("the window is weekdays 08:00-19:59 in Seoul time, whatever the host's zone", () => {
  const o = options();
  const at = (iso: string) => inWindow(new Date(iso), o);
  expect(at("2026-11-01T22:59:00Z")).toBe(false); // Mon 07:59 KST
  expect(at("2026-11-01T23:00:00Z")).toBe(true); // Mon 08:00 KST (still Sunday in UTC)
  expect(at("2026-11-05T10:59:00Z")).toBe(true); // Thu 19:59 KST
  expect(at("2026-11-05T11:00:00Z")).toBe(false); // Thu 20:00 KST
  expect(at("2026-11-06T23:30:00Z")).toBe(false); // Sat 08:30 KST
  expect(at("2026-11-07T23:30:00Z")).toBe(false); // Sun 08:30 KST
});

test("the account lines keep every byte but the line ends: a password may start or end in a space", () => {
  expect(credsFrom("id\n pw with spaces \n")).toEqual(["id", " pw with spaces "]);
  expect(credsFrom("id\r\npw \r\n")).toEqual(["id", "pw "]);
  expect(credsFrom("id\n")).toBeNull();
  expect(credsFrom("")).toBeNull();
});

test("a running keep reads its config before every check and exits 0 once enabled is no longer true", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vpn-keep-"));
  const path = join(dir, "vpn-keep.json");
  writeFileSync(path, JSON.stringify({ ...BASE, days: [0, 1, 2, 3, 4, 5, 6], hours: [0, 24] }));
  const printed: string[] = [];
  let checks = 0;
  let sleeps = 0;
  let killed = 0;
  const code = await keepRun(path, {
    once: false,
    makeDeps: (_o, tunnel) => {
      tunnel.proc ??= { kill: () => { killed++; }, exited: Promise.resolve(0) };
      return deps("UP", [], { state: async () => { checks++; return "UP"; } }).d;
    },
    sleep: async () => {
      if (++sleeps > 1) throw new Error(`still checking after enabled: false (${checks} checks)`);
      writeFileSync(path, JSON.stringify({ ...BASE, enabled: false }));
    },
    now: () => MON_10_KST,
    print: (line) => printed.push(line),
  });
  expect({ code, checks, killed, printed }).toEqual({ code: 0, checks: 1, killed: 1, printed: [`VPN_KEEP_OFF ${path} (enabled is not true)`] });
});

test("the tunnel keeps its PC: a config naming another PC or port stops the old tunnel even while it answers", async () => {
  const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("{}") });
  const port = probe.port;
  probe.stop(true);
  const spawned: string[] = [];
  let kills = 0;
  const spawn = (argv: readonly string[]): TunnelProc => { spawned.push(argv.slice(-2).join(" ")); return { kill: () => { kills++; }, exited: Promise.resolve(0) }; };
  const tunnel: Tunnel = {};
  const clock = { now: () => Date.now(), sleep: async () => {} };
  const quiet = async () => ({ code: 0, out: "", err: "" });
  const ensure = (over: Record<string, unknown>) => realDeps(options({ cdpPort: port, ...over }), quiet, clock, tunnel, spawn).ensureAgents();
  await ensure({ pcSsh: "a@pc-one" }); // nothing answers: start the tunnel
  const old = Bun.serve({ ...(port === undefined ? {} : { port }), hostname: "127.0.0.1", fetch: () => new Response("{}") }); // the started tunnel answers
  try {
    await ensure({ pcSsh: "a@pc-one" });
    const before = { spawned: [...spawned], kills };
    await ensure({ pcSsh: "b@pc-two" });
    expect({ before, after: { spawned, kills, key: tunnel.key } }).toEqual({
      before: { spawned: [`${port}:127.0.0.1:9222 a@pc-one`], kills: 0 },
      after: { spawned: [`${port}:127.0.0.1:9222 a@pc-one`], kills: 1, key: undefined },
    });
  } finally {
    old.stop(true);
  }
});

test("keep.ts takes DORI_VPN_KEEP_CONFIG from dori.env (DORI_ENV_FILE) like the other setups", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vpn-keep-env-"));
  writeFileSync(join(dir, "dori.env"), `DORI_VPN_KEEP_CONFIG=${join(dir, "from-env-file.json")}\n`);
  const env: Record<string, string | undefined> = { ...process.env, DORI_ENV_FILE: join(dir, "dori.env") };
  delete env["DORI_VPN_KEEP_CONFIG"];
  const p = Bun.spawn([process.execPath, KEEP, "--once"], { env: env as Record<string, string>, stdout: "pipe", stderr: "pipe" });
  const [out, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
  expect({ code, off: out.includes(`VPN_KEEP_OFF ${join(dir, "from-env-file.json")} (no config file)`) }).toEqual({ code: 0, off: true });
});

test("MOTP is RFC 6238 TOTP-SHA256 with 6 digits", () => {
  const secret = Buffer.from("12345678901234567890123456789012").toString("hex");
  expect(totp(secret, 59_000)).toBe("119246");
  expect(totp(secret, 1111111109_000)).toBe("084774");
});

test.skipIf(process.platform !== "linux")("vault keepRun publishes only a verified in-window round under lock", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vault-round-")), lock = join(dir, "edge.lock"), ready = join(dir, "ready");
  const cfg = join(dir, "config");
  writeFileSync(cfg, JSON.stringify({ ...BASE, maxFails: 1 }));
  try {
    for (const mode of ["healthy", "failed", "stopped", "outside", "contended", "missing"] as const) {
      const fake = deps(mode === "healthy" ? "UP" : "DOWN", ["FAIL"], { sent: () => mode === "stopped" });
      const seen: { hadPermit: boolean; hadLock: boolean }[] = [];
      const pause = mode === "contended" ? tryEdgeLock(lock, true) : undefined;
      writeFileSync(ready, "old");
      try {
        const rc = await keepRun(cfg, { once: true, vaultRound: { lock: mode === "missing" ? join(dir, "missing", "lock") : lock, ready },
          makeDeps: () => ({ ...fake.d, state: async () => {
            const competing = tryEdgeLock(lock);
            seen.push({ hadPermit: existsSync(ready), hadLock: !competing });
            competing?.();
            return fake.d.state();
          } }), print: () => {}, sleep: async () => {}, now: () => mode === "outside" ? new Date("2026-11-02T11:00:00Z") : MON_10_KST });
        expect(rc).toBe(mode === "missing" ? 2 : 0);
        expect(fake.calls.includes("log:VPN_KEEP_LOCK_UNAVAILABLE")).toBe(mode === "missing");
        const ran = mode === "healthy" || mode === "failed" || mode === "stopped";
        expect(seen).toEqual(ran ? [{ hadPermit: false, hadLock: true }] : []);
        if (mode === "healthy") expect(readFileSync(ready, "utf8")).toBe(String(process.pid));
        else if (mode === "contended" || mode === "missing") expect(readFileSync(ready, "utf8")).toBe("old");
        else expect(existsSync(ready)).toBe(false);
        if (mode === "stopped") expect(fake.calls).toContain("stop:RELOGIN FAIL");
        if (mode === "failed") expect(fake.calls.some(c => c.startsWith("log:GIVEUP"))).toBe(true);
      } finally { pause?.(); }
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
