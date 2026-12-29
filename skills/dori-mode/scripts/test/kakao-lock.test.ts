import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { boundedArgv, cliScript, kakaoTick, loadKakaoState, LOCK_BUSY, runBounded, startKakaoProofSocket, underLock } from "../../setups/discord-aoe/kakao-watch.ts";
import { holdAdmission } from "../src/checkpoint-lock.ts";
import { run, type Runner } from "../src/run.ts";
import { cleanScratch, inbox, plain, setup, ticker } from "./fixtures/kakao-watch.ts";

afterEach(cleanScratch);

// kakao.lock taken without the flock program, which native Windows does not have: the fork's kernel lock (holdAdmission).
const held = (lock: string): boolean => {
  const free = holdAdmission(lock, "exclusive");
  free?.();
  return free === undefined;
};

test.skipIf(process.platform === "win32")("a command past its limit ends with the children it started, even one ignoring SIGTERM, so none keeps the lock", async () => {
  // Given: a command whose child outlives it and ignores SIGTERM, as agent-messenger's cli.js child held kakao.lock
  const o = setup({});
  // When: it runs under the lock with a 1 s limit
  const r = await run(underLock(o.lock, 1, ["sh", "-c", "(trap '' TERM; sleep 30) & wait"]), { timeoutMs: 20_000 });
  // Then: timeout ended it and the lock is free for the next caller
  expect(r.code).toBe(124);
  expect((await run(["flock", "-w", "5", o.lock, "true"])).code).toBe(0);
});

test("a lock that stays busy stops each tick, raises one alert for the lead after 20 minutes and clears once free", async () => {
  // Given: a watcher whose every call finds the lock busy until `free` is set
  const o = setup({ rooms: { R: { id: "100" } }, cursors: { "100": "5" }, marked: { "100": "5" } });
  const calls: string[][] = [];
  const limits: (number | undefined)[] = [];
  let free = false;
  const runner: Runner = async (argv, opts) => {
    calls.push([...argv]);
    limits.push(opts?.timeoutMs);
    return free ? { code: 0, out: "[]", err: "" } : { code: LOCK_BUSY, out: "", err: "" };
  };
  const w = ticker(o, runner);
  // When: it ticks while the lock is busy, past the 20 minutes, and after the lock is let go
  for (const t of [0, 600_000, 1_080_000, 1_200_000]) await w.at(t);
  const busy = calls.length;
  free = true;
  await w.at(1_260_000);
  // Then: each busy tick made one call, under the lock and its limit, and the alert came once
  expect(busy).toBe(4);
  expect(calls[0]).toEqual(underLock(o.lock, 90, [o.cli, "kakaotalk", "chat", "list", "--all"]));
  expect(limits[0]).toBe((120 + 90 + 30) * 1000);
  expect(w.lines.map((l) => l.split(" ")[0])).toEqual(["KAKAO_LOCK_BUSY", "KAKAO_LOCK_STUCK", "KAKAO_LOCK_FREE"]);
  expect(w.lines[1]).toBe(`KAKAO_LOCK_STUCK ${o.lock} has been busy for 20 min: no KakaoTalk call (poll, send, upload) can run`);
  expect(inbox(o).map((row) => row.kind)).toEqual(["kakao-lock-stuck"]);
});

test("a refresh that finds the lock busy stops the tick and is tried again, never counted as a failed refresh", async () => {
  // Given: a login that answers -950 until a refresh, whose first try finds the lock busy
  const o = setup({ rooms: { R: { id: "100" } }, cursors: { "100": "5" }, marked: { "100": "5" } });
  const expired = { code: 1, out: "", err: "KakaoTalk LOGINLIST invalid access token (status -950)" };
  const refreshes = [{ code: LOCK_BUSY, out: "", err: "" }, { code: 0, out: JSON.stringify({ ok: true }), err: "" }];
  let refreshed = false;
  const runner: Runner = async (raw) => {
    const argv = plain(raw);
    if (argv[4] === "--refresh") {
      const r = refreshes.shift() ?? { code: 0, out: JSON.stringify({ ok: true }), err: "" };
      refreshed ||= r.code === 0;
      return r;
    }
    return refreshed ? { code: 0, out: "[]", err: "" } : expired;
  };
  const w = ticker(o, runner);
  // When: the third -950 reply asks for the refresh, then a later -950 asks again
  for (const t of [0, 60_000, 180_000, 420_000]) await w.at(t);
  // Then: one busy line, then the refresh that got the lock; no expired login and no inbox alert
  expect(w.lines.filter((l) => /^KAKAO_(LOCK|AUTH)_/.test(l)).map((l) => l.split(" ")[0])).toEqual(["KAKAO_LOCK_BUSY", "KAKAO_AUTH_REFRESHED"]);
  expect(w.state.expiredLogin).toBeNull();
  expect(inbox(o)).toEqual([]);
});

const windows = process.platform === "win32";

test.skipIf(windows)("--bounded takes kakao.lock as flock -w -E does: LOCK_BUSY having run nothing once the wait is up, else it waits for the holder and runs the command holding the lock", async () => {
  // Given: the lock held by another caller, and a marker the first command would create
  const o = setup({});
  const marker = join(dirname(o.lock), "ran");
  const kill = async (pid: number) => void process.kill(pid, "SIGKILL");
  const other = holdAdmission(o.lock, "exclusive");
  if (!other) throw new Error("the lock was not free");
  // When: one call gives up after 150 ms; another waits, and a third 150 ms wait passes while it does
  expect(await runBounded(o.lock, 5, ["touch", marker], kill, 150)).toBe(LOCK_BUSY);
  let settled = false;
  const waiting = runBounded(o.lock, 5, ["flock", "-n", o.lock, "true"], kill, 60_000).finally(() => {
    settled = true;
  });
  expect(await runBounded(o.lock, 5, ["true"], kill, 150)).toBe(LOCK_BUSY);
  const settledWhileHeld = settled;
  other();
  // Then: nothing ran while busy; the waiting call ran only after the holder let go, and its command found the lock held
  // (flock -n exits 1), which is free again afterwards
  expect([existsSync(marker), settledWhileHeld, await waiting, held(o.lock)]).toEqual([false, false, 1, false]);
});

test("a bounded command past its limit has its process tree ended and exits 124, and is killed itself when the tree killer fails or leaves it; one within its limit keeps its code; a bad call is refused and a command that cannot start is 127", async () => {
  // Given: a tree killer that records the pid it was given (taskkill /T on Windows; a kill stands in here), one that
  // leaves the command running, and a command that runs 30 s (each with a 0.2 s limit)
  const { lock } = setup({});
  const killed: number[] = [];
  const kill = async (pid: number) => {
    killed.push(pid);
    process.kill(pid, "SIGKILL");
  };
  const long = [process.execPath, "-e", "setTimeout(() => {}, 30000)"];
  // When / Then
  expect(await runBounded(lock, 0.2, long, kill)).toBe(124);
  expect(killed.length).toBe(1);
  expect(await runBounded(lock, 0.2, long, async () => undefined, 60_000, 100)).toBe(124);
  expect(await runBounded(lock, 0.2, long, async () => Promise.reject(new Error("no taskkill")), 60_000, 100)).toBe(124);
  expect(await runBounded(lock, 5, [process.execPath, "-e", "process.exit(3)"], kill)).toBe(3);
  expect([await runBounded("", 5, ["x"], kill), await runBounded(lock, Number.NaN, ["x"], kill), await runBounded(lock, Number.POSITIVE_INFINITY, ["x"], kill), await runBounded(lock, 5, [], kill)]).toEqual([2, 2, 2, 2]);
  expect(await runBounded(lock, 5, [join(dirname(lock), "no-such-cli")], kill)).toBe(127);
  expect([killed.length, held(lock)]).toEqual([1, false]);
});

test("on native Windows and macOS every call of a tick runs through --bounded with the call's lock, limit and timeout; on Linux the same calls run under flock", async () => {
  // Given: the same rooms, once as native Windows and once as Linux
  const ticks = async (platform: string) => {
    const o = { ...setup({ rooms: { R: { id: "100" } }, cursors: { "100": "5" }, marked: { "100": "5" } }), platform };
    const calls: { how: string; lock: string; what: string; timeoutMs: number | undefined }[] = [];
    const runner: Runner = async (raw, opts) => {
      // the command inside the lock prefix: --bounded <lock> <limit> on Windows, flock ... on Linux
      const bounded = raw[2] === "--bounded";
      const cmd = bounded ? raw.slice(5) : plain(raw).slice(2);
      const what = cmd[0] === o.cli ? cmd.slice(2, 4).join(" ") : (cmd[2] ?? "");
      calls.push({ how: bounded ? `--bounded ${raw[4]}` : (raw[0] ?? ""), lock: bounded ? (raw[3] ?? "") : (raw[5] ?? ""), what, timeoutMs: opts?.timeoutMs });
      if (what === "--mark-read") return { code: 0, out: JSON.stringify({ status: 0, watermark: cmd[4] }), err: "" };
      if (what === "chat list") return { code: 0, out: "[]", err: "" };
      return { code: 0, out: JSON.stringify([{ log_id: "6", author_id: 2, message: "new", sent_at: 0 }]), err: "" };
    };
    await kakaoTick(o, loadKakaoState(o), runner, () => 0, () => undefined);
    return { o, calls };
  };
  const win = await ticks("win32");
  const mac = await ticks("darwin");
  const linux = await ticks("linux");
  // Then: the same calls with the same timeouts; Windows and macOS name the lock and each call's limit to --bounded
  expect(win.calls.map((c) => [c.what, c.timeoutMs])).toEqual(linux.calls.map((c) => [c.what, c.timeoutMs]));
  expect(mac.calls.map((c) => [c.how, c.what, c.timeoutMs])).toEqual(win.calls.map((c) => [c.how, c.what, c.timeoutMs]));
  expect([...new Set(win.calls.map((c) => c.what))]).toEqual(["chat list", "message list", "--mark-read"]);
  expect(win.calls.map((c) => c.how)).toEqual(win.calls.map((c) => `--bounded ${c.what === "chat list" ? 90 : 60}`));
  expect(mac.calls.every((c) => c.lock === mac.o.lock) && win.calls.every((c) => c.lock === win.o.lock) && linux.calls.every((c) => c.how === "flock" && c.lock === linux.o.lock)).toBe(true);
  expect(boundedArgv("L", 60, ["am", "b"])).toEqual([process.execPath, join(import.meta.dir, "..", "..", "setups", "discord-aoe", "kakao-watch.ts"), "--bounded", "L", "60", "am", "b"]);
});

test("on native Windows a LOCK_BUSY answer from --bounded stops the tick with the same KAKAO_LOCK_BUSY line as on Linux", async () => {
  const o = { ...setup({ rooms: { R: { id: "100" } }, cursors: { "100": "5" }, marked: { "100": "5" } }), platform: "win32" };
  const w = ticker(o, async () => ({ code: LOCK_BUSY, out: "", err: "" }));
  await w.at(0);
  expect(w.lines).toEqual([`KAKAO_LOCK_BUSY waited 120s for ${o.lock}: this tick stops`]);
});

test.skipIf(!windows)("on native Windows kakao.lock taken by --bounded stays held by the command it started after the taker lets go", async () => {
  // Given: the lock taken as --bounded takes it, and a command started while it is held that runs until its stdin closes
  const { lock } = setup({});
  const release = holdAdmission(lock, "exclusive", true);
  if (!release) throw new Error("the lock was not free");
  const child = Bun.spawn([process.execPath, "-e", "await Bun.stdin.text()"], { stdin: "pipe" });
  // When: the taker lets go while the command still runs
  release();
  const whileRunning = held(lock);
  child.stdin.end();
  await child.exited;
  // Then: the command's inherited handle kept the lock until it was gone
  expect([whileRunning, held(lock)]).toEqual([true, false]);
});

test("the SDK is found beside the script an npm .cmd shim on native Windows starts; any other path is the script", () => {
  const dir = dirname(setup({}).rooms);
  const shim = join(dir, "agent-messenger.cmd");
  writeFileSync(shim, '@ECHO off\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\agent-messenger\\dist\\src\\cli.js" %*\r\n');
  expect(cliScript(shim)).toBe(join(dir, "node_modules", "agent-messenger", "dist", "src", "cli.js"));
  expect(cliScript("/usr/lib/node_modules/agent-messenger/dist/src/cli.js")).toBe("/usr/lib/node_modules/agent-messenger/dist/src/cli.js");
});

// Two Dori on one computer, each with its own state directory, that use the same agent-messenger login.
const twoDori = () => {
  const a = setup({});
  return { a, b: setup({}, { AGENT_MESSENGER_CONFIG_DIR: a.syncDir }) };
};

test("two Dori with their own state directories take the one kakao.lock beside the login they share", () => {
  const { a, b } = twoDori();
  expect([a.rooms === b.rooms, a.lock, b.lock]).toEqual([false, join(a.syncDir, "kakao.lock"), join(a.syncDir, "kakao.lock")]);
});

test.skipIf(windows)("calls of two Dori on one login, started together in two processes, run one at a time", async () => {
  // Given: a fake agent-messenger that records when each call starts and ends
  const { a, b } = twoDori();
  const log = join(dirname(a.rooms), "calls.log");
  const cli = join(dirname(a.rooms), "fake-am");
  writeFileSync(cli, `#!/bin/sh\necho "start $1" >> ${log}\nsleep 1\necho "end $1" >> ${log}\n`);
  chmodSync(cli, 0o755);
  // When: each Dori runs one call through its own lock path at the same time
  const codes = await Promise.all([run(underLock(a.lock, 10, [cli, "A"])), run(underLock(b.lock, 10, [cli, "B"]))]);
  // Then: both ran, and one call ended before the other started
  const lines = readFileSync(log, "utf8").trim().split("\n");
  const first = lines[0]?.split(" ")[1];
  const second = first === "A" ? "B" : "A";
  expect([codes.map((r) => r.code), lines]).toEqual([[0, 0], [`start ${first}`, `end ${first}`, `start ${second}`, `end ${second}`]]);
});

test.skipIf(windows)("a call while another process holds the shared lock runs nothing and answers LOCK_BUSY; once that process is killed the next call runs, and calls one after another in one process each run", async () => {
  // Given: another process that holds the lock beside the login, and a marker each call creates
  const { a, b } = twoDori();
  const marker = join(dirname(b.rooms), "ran");
  const kill = async (pid: number) => void process.kill(pid, "SIGKILL");
  const code = `const { holdAdmission } = await import(${JSON.stringify(join(import.meta.dir, "../src/checkpoint-lock.ts"))}); if (!holdAdmission(process.env.LOCK, "exclusive")) process.exit(3); console.log("HELD"); await Bun.sleep(600_000);`;
  const holder = Bun.spawn([process.execPath, "-e", code], { env: { ...process.env, LOCK: a.lock }, stdout: "pipe" });
  const reader = holder.stdout.getReader();
  expect(new TextDecoder().decode((await reader.read()).value).trim()).toBe("HELD");
  // When: the other Dori calls while it holds the lock, then after it was killed, then twice more
  const busy = await runBounded(b.lock, 5, ["touch", marker], kill, 150);
  const ranWhileHeld = existsSync(marker);
  holder.kill("SIGKILL");
  await holder.exited;
  const after = await runBounded(b.lock, 5, ["touch", marker], kill, 150);
  const again = [(await run(underLock(b.lock, 5, ["true"]))).code, (await run(underLock(b.lock, 5, ["true"]))).code];
  // Then: nothing ran while held; the dead holder's lock was let go by the kernel, and every later call ran
  expect([busy, ranWhileHeld, after, existsSync(marker), again, held(a.lock)]).toEqual([LOCK_BUSY, false, 0, true, [0, 0], false]);
});

test("on native Windows the proof socket is off with one KAKAO_PROOF_OFF line and the watcher goes on", () => {
  const lines: string[] = [];
  expect(startKakaoProofSocket("dori-kakao-proof", new Map(), (l) => lines.push(l), "win32")).toBeNull();
  expect(lines).toEqual(["KAKAO_PROOF_OFF win32: no abstract Unix sockets on native Windows"]);
});
