import { afterEach, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { boundedArgv, LOCK_BUSY, runBounded, takeKakaoLock } from "../../setups/discord-aoe/kakao-watch.ts";
import { holdAdmission } from "../src/checkpoint-lock.ts";
import { cleanScratch, setup } from "./fixtures/kakao-watch.ts";

afterEach(cleanScratch);

const windows = process.platform === "win32";
const held = (lock: string): boolean => {
  const free = holdAdmission(lock, "exclusive");
  free?.();
  return free === undefined;
};

// macOS (orientpine/cytoplasm#321) has neither flock(1) nor timeout(1): --bounded run as a separate process, as the
// watcher starts it there, with a PATH that has no flock, sh or timeout.
const noFlockEnv = (dir: string): Record<string, string> => ({ ...process.env, PATH: join(dir, "empty-bin") }) as Record<string, string>;
const touch = (file: string): string[] => [process.execPath, "-e", `require("node:fs").writeFileSync(${JSON.stringify(file)}, "")`];
// a command that prints its pid (its process group, since --bounded starts it as a group leader) and runs until killed;
// the wrapper takes stop signals from before it starts the command, so it is listening by the time that line arrives
const holding = (lock: string, env: Record<string, string>) => {
  const p = Bun.spawn(boundedArgv(lock, 30, [process.execPath, "-e", "console.log(process.pid); await Bun.sleep(600_000)"]), { env, stdout: "pipe" });
  const pid = (async () => {
    let text = "";
    for await (const chunk of p.stdout) {
      text += new TextDecoder().decode(chunk);
      if (text.includes("\n")) break;
    }
    return Number(text.split("\n")[0]);
  })();
  return { p, pid };
};
// a pid that was never read (0, NaN) would name this test's own process group
const killGroup = (pid: number) => {
  if (!Number.isInteger(pid) || pid <= 1) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {}
};

test.skipIf(windows)("with no flock, sh or timeout on PATH, --bounded holds kakao.lock for its command: a second call meanwhile runs nothing and answers LOCK_BUSY, and the command keeps the lock after its wrapper is killed", async () => {
  // Given: a call through --bounded, on a PATH with none of flock, sh and timeout, whose command runs until killed
  const { lock, rooms } = setup({});
  const marker = join(dirname(rooms), "ran");
  const first = holding(lock, noFlockEnv(dirname(rooms)));
  const pid = await first.pid;
  try {
    // When: a second call comes while it runs, then the first wrapper alone is SIGKILLed
    const kill = async (p: number) => void process.kill(p, "SIGKILL");
    const second = await runBounded(lock, 5, touch(marker), kill, 150);
    first.p.kill("SIGKILL");
    await first.p.exited;
    // Then: the second call gave up with LOCK_BUSY having run nothing, and the command the killed wrapper started still
    // holds the lock through the inherited fd (no second KakaoTalk session beside it) until it is gone
    const heldByCommand = held(lock);
    killGroup(pid);
    const freed = await takeKakaoLock(lock, Date.now() + 10_000);
    freed?.release();
    expect([pid > 0, second, existsSync(marker), heldByCommand, freed !== undefined]).toEqual([true, LOCK_BUSY, false, true, true]);
  } finally {
    killGroup(pid);
  }
});

test.skipIf(windows)("on Unix a bounded command past its limit has its process group ended, a grandchild ignoring SIGTERM included, so none keeps the lock", async () => {
  // Given: a command whose child outlives it and ignores SIGTERM, as agent-messenger's cli.js child held kakao.lock
  const { lock, rooms } = setup({});
  const pidFile = join(dirname(rooms), "grandchild");
  // When: it runs through --bounded's default tree killer with a 1 s limit
  const code = await runBounded(lock, 1, ["sh", "-c", `(trap '' TERM; exec sleep 30) & echo $! > "$1"; wait`, "sh", pidFile]);
  // Then: 124, and the lock is free for the next caller once the SIGKILL has landed: the grandchild holds the inherited
  // flock fd, so a grandchild left running (it would sleep 30 s) keeps the lock past the 3 s this waits
  const grandchild = Number(readFileSync(pidFile, "utf8").trim());
  const freed = await takeKakaoLock(lock, Date.now() + 3000);
  freed?.release();
  expect([code, grandchild > 0, freed !== undefined]).toEqual([124, true, true]);
});

test.skipIf(windows)("a dead holder leaves no stale lock: a kakao.lock file left with an old owner's pid in it, and a holder killed mid-call, never block the next call", async () => {
  // Given: a lock file a long-gone process left behind with its pid and time in it
  const { lock, rooms } = setup({});
  const env = noFlockEnv(dirname(rooms));
  writeFileSync(lock, "pid=1 at=2026-12-01T00:00:00Z\n");
  const marker = join(dirname(rooms), "ran");
  // When: a call runs; then another, after a holder that was SIGKILLed with its command mid-call
  const leftover = Bun.spawnSync(boundedArgv(lock, 5, touch(marker)), { env }).exitCode;
  const holder = holding(lock, env);
  const pid = await holder.pid;
  killGroup(pid);
  holder.p.kill("SIGKILL");
  await holder.p.exited;
  rmSync(marker);
  const afterKill = Bun.spawnSync(boundedArgv(lock, 5, touch(marker)), { env }).exitCode;
  // Then: both calls ran and the lock is free
  expect([leftover, afterKill, existsSync(marker), held(lock)]).toEqual([0, 0, true, false]);
});

test.skipIf(windows)("a --bounded wrapper stopped with SIGTERM ends its command's process group and lets the lock go, answering 143", async () => {
  // Given: a call through --bounded whose command runs until killed
  const { lock, rooms } = setup({});
  const call = holding(lock, noFlockEnv(dirname(rooms)));
  const pid = await call.pid;
  try {
    // When: the wrapper is stopped as a service stop or restart stops it
    call.p.kill("SIGTERM");
    const code = await call.p.exited;
    // Then: it answered 128 + 15, the command's group is gone and the lock is free
    const freed = await takeKakaoLock(lock, Date.now() + 3000);
    freed?.release();
    const groupLeft = (() => {
      try {
        process.kill(-pid, 0);
        return true;
      } catch {
        return false;
      }
    })();
    expect([pid > 0, code, freed !== undefined, groupLeft]).toEqual([true, 143, true, false]);
  } finally {
    killGroup(pid);
  }
});
