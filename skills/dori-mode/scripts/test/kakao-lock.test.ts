import { afterEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { boundedArgv, cliScript, kakaoTick, loadKakaoState, LOCK_BUSY, runBounded, startKakaoProofSocket, underLock, windowsLocked } from "../../setups/discord-aoe/kakao-watch.ts";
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

test("a command past its limit ends with the children it started, even one ignoring SIGTERM, so none keeps the lock", async () => {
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
  for (const t of [0, 10_000, 20_000]) await w.at(t);
  // Then: one busy line, then the refresh that got the lock; no expired login and no inbox alert
  expect(w.lines.filter((l) => /^KAKAO_(LOCK|AUTH)_/.test(l)).map((l) => l.split(" ")[0])).toEqual(["KAKAO_LOCK_BUSY", "KAKAO_AUTH_REFRESHED"]);
  expect(w.state.expiredLogin).toBeNull();
  expect(inbox(o)).toEqual([]);
});

test("on native Windows a KakaoTalk call waits for kakao.lock apart from its limit, runs bounded holding it, and is LOCK_BUSY having run nothing once the wait is up", async () => {
  // Given: the lock held by another caller, and a runner that records each command and whether the lock was held
  const lock = setup({}).lock;
  const ran: string[] = [];
  const runner: Runner = async (argv, opts) => {
    ran.push(`${argv.slice(2).join(" ")} limit=${opts?.timeoutMs} held=${held(lock)}`);
    return { code: 0, out: "ok", err: "" };
  };
  const other = holdAdmission(lock, "exclusive");
  if (!other) throw new Error("the lock was not free");
  // When: one call gives up waiting, and another waits until the holder lets go
  const busy = await windowsLocked(runner, lock, 60, ["am", "a"], 150);
  const waiting = windowsLocked(runner, lock, 60, ["am", "b"], 60_000);
  const before = [...ran];
  other();
  // Then: LOCK_BUSY with nothing run, then the command through --bounded with its own whole limit, holding the lock
  expect(busy).toEqual({ code: LOCK_BUSY, out: "", err: `${lock} still held by another KakaoTalk call after 0 s` });
  expect(await waiting).toEqual({ code: 0, out: "ok", err: "" });
  expect([before, ran, held(lock)]).toEqual([[], ["--bounded 60 am b limit=90000 held=true"], false]);
  expect(boundedArgv(60, ["am", "b"])).toEqual([process.execPath, join(import.meta.dir, "..", "..", "setups", "discord-aoe", "kakao-watch.ts"), "--bounded", "60", "am", "b"]);
});

test("on native Windows every call of a tick (chat list, message list, the one-session mark) runs bounded holding kakao.lock; on Linux the same tick runs under flock", async () => {
  // Given: the same rooms, once as native Windows and once as Linux
  const ticks = async (platform: string) => {
    const base = setup({ rooms: { R: { id: "100" } }, cursors: { "100": "5" }, marked: { "100": "5" } });
    const o = { ...base, platform };
    const calls: { how: string; what: string; held: boolean }[] = [];
    const runner: Runner = async (raw) => {
      // the command inside the lock prefix: --bounded <limit> on Windows, flock ... on Linux
      const cmd = platform === "win32" ? raw.slice(4) : plain(raw).slice(2);
      const what = cmd[0] === o.cli ? cmd.slice(2, 4).join(" ") : (cmd[2] ?? "");
      calls.push({ how: raw[0] === "flock" ? "flock" : (raw[2] ?? ""), what, held: held(o.lock) });
      if (what === "--mark-read") return { code: 0, out: JSON.stringify({ status: 0, watermark: cmd[4] }), err: "" };
      if (what === "chat list") return { code: 0, out: "[]", err: "" };
      return { code: 0, out: JSON.stringify([{ log_id: "6", author_id: 2, message: "new", sent_at: 0 }]), err: "" };
    };
    await kakaoTick(o, loadKakaoState(o), runner, () => 0, () => undefined);
    return { calls, after: held(o.lock) };
  };
  // Then: on Windows the watcher itself holds the lock around each bounded call and lets it go; on Linux flock does
  const win = await ticks("win32");
  const linux = await ticks("linux");
  expect(win.calls.map((c) => c.what)).toEqual(linux.calls.map((c) => c.what));
  expect([...new Set(win.calls.map((c) => c.what))]).toEqual(["chat list", "message list", "--mark-read"]);
  expect([win.calls.every((c) => c.how === "--bounded" && c.held), win.after]).toEqual([true, false]);
  // (the fake runner never takes flock, so on Linux nothing holds the file while it runs)
  expect([linux.calls.every((c) => c.how === "flock" && !c.held), linux.after]).toEqual([true, false]);
});

test("a bounded command past its limit has its process tree ended while it is still there and exits 124; one within it keeps its code", async () => {
  // Given: a tree killer that records the pid it was given (taskkill /T on Windows; a plain kill stands in here)
  const killed: number[] = [];
  const kill = async (pid: number) => {
    killed.push(pid);
    process.kill(pid, "SIGKILL");
  };
  // When / Then: a command that runs 30 s with a 1 s limit, and one that exits 3 at once
  const started = Date.now();
  expect(await runBounded(1, ["sleep", "30"], kill)).toBe(124);
  expect([killed.length, Date.now() - started < 10_000]).toEqual([1, true]);
  expect(await runBounded(5, ["sh", "-c", "exit 3"], kill)).toBe(3);
  expect(killed.length).toBe(1);
});

test("the SDK is found beside the script an npm .cmd shim on native Windows starts; any other path is the script", () => {
  const dir = dirname(setup({}).lock);
  const shim = join(dir, "agent-messenger.cmd");
  writeFileSync(shim, '@ECHO off\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\agent-messenger\\dist\\src\\cli.js" %*\r\n');
  expect(cliScript(shim)).toBe(join(dir, "node_modules", "agent-messenger", "dist", "src", "cli.js"));
  expect(cliScript("/usr/lib/node_modules/agent-messenger/dist/src/cli.js")).toBe("/usr/lib/node_modules/agent-messenger/dist/src/cli.js");
});

test("on native Windows the proof socket is off with one KAKAO_PROOF_OFF line and the watcher goes on", () => {
  const lines: string[] = [];
  expect(startKakaoProofSocket("dori-kakao-proof", new Map(), (l) => lines.push(l), "win32")).toBeNull();
  expect(lines).toEqual(["KAKAO_PROOF_OFF win32: no abstract Unix sockets on native Windows"]);
});
