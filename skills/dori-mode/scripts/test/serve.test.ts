import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { fileLog, installTaskRefusal, keep, linesOf, type Running, serve, serveLoops, spawnLoop, taskArgv } from "../src/serve.ts";
import { commandArgv } from "../src/run.ts";
import { fakeClock } from "./fakes.ts";

// dori serve keeps each loop up where no systemd does (native Windows): a loop that exits starts again after a pause that
// doubles while it keeps failing, and its lines go to the log tagged.
const once = (lines: string[], code: number): Running => ({ lines: (async function* () { yield* lines; })(), exited: Promise.resolve(code) });

test("a loop that exits starts again after 2, 4, 8 s, its lines tagged; stop ends it", async () => {
  const clock = fakeClock(0);
  const pauses: number[] = [];
  const log: string[] = [];
  let starts = 0;
  await keep({ tag: "watch", argv: ["bun", "cli.ts", "watch"] }, {
    start: () => once([`line ${++starts}`], 1),
    log: (l) => log.push(l),
    clock: { now: clock.now, sleep: async (ms) => { pauses.push(ms); clock.at += ms; } },
    stop: () => starts >= 4,
  });
  expect(pauses).toEqual([2_000, 4_000, 8_000]);
  expect(log.slice(0, 3)).toEqual(["watch SERVE_STARTED cli.ts watch", "watch line 1", "watch SERVE_EXITED code 1; again in 2 s"]);
});

test("a loop that ran 10 minutes before it exited starts again after the first pause", async () => {
  const clock = fakeClock(0);
  const pauses: number[] = [];
  let starts = 0;
  await keep({ tag: "inbound", argv: ["bun", "cli.ts", "inbound", "discord"] }, {
    start: () => {
      starts++;
      if (starts === 3) clock.at += 11 * 60_000;
      return once([], 1);
    },
    log: () => undefined,
    clock: { now: clock.now, sleep: async (ms) => { pauses.push(ms); clock.at += ms; } },
    stop: () => starts >= 4,
  });
  expect(pauses).toEqual([2_000, 4_000, 2_000]);
});

test("the loops are the sweeps of dori-lanes.sh, the listener and the session watcher", () => {
  expect(serveLoops("bun", "cli.ts", "sw.ts", "linux").map((l) => l.argv.slice(1).join(" "))).toEqual(["cli.ts watch", "cli.ts freshness --loop 2", "cli.ts dead-panes --loop 5", "cli.ts guard --loop 1", "cli.ts state-git loop", "cli.ts inbound discord", "sw.ts"]);
});

test("on native Windows the host guard, whose sampler needs Unix tools, is not among the loops", () => {
  expect(serveLoops("bun", "cli.ts", "sw.ts", "win32").map((l) => l.tag)).toEqual(["watch", "freshness", "dead-panes", "state-git", "inbound", "session-watch"]);
});

test("the KakaoTalk watcher is a loop only when serve is given it (a Dori with DORI_KAKAO_SELF_ID)", () => {
  expect(serveLoops("bun", "cli.ts", "sw.ts", "win32", "kw.ts").slice(-2)).toEqual([{ tag: "session-watch", argv: ["bun", "sw.ts"] }, { tag: "kakao", argv: ["bun", "kw.ts"] }]);
  expect(serveLoops("bun", "cli.ts", "sw.ts", "win32", undefined).some((l) => l.tag === "kakao")).toBe(false);
  // Linux runs it as dori-kakao-watch.service: a second watcher on the account would evict that login
  expect(serveLoops("bun", "cli.ts", "sw.ts", "linux", "kw.ts").some((l) => l.tag === "kakao")).toBe(false);
});

test("a supervised child gets the environment as it is when it starts, not as serve started", async () => {
  // Given a variable serve sets after it started (as resolving the instance and loading its env file do).
  const name = `SERVE_ENV_TEST_${process.pid}`;
  process.env[name] = "chosen instance";
  try {
    // When a loop child starts.
    const child = spawnLoop([process.execPath, "--eval", `console.log(process.env[${JSON.stringify(name)}] ?? "unset")`]);
    const lines: string[] = [];
    for await (const line of child.lines) lines.push(line);
    await child.exited;
    // Then it sees that value.
    expect(lines).toEqual(["chosen instance"]);
  } finally {
    delete process.env[name];
  }
});

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test("review 1 serve starts and records real child output with a nonexistent state directory", async () => {
  // Given a fresh installation with no state directory.
  const root = mkdtempSync(join(tmpdir(), "dori-serve-review-"));
  roots.push(root);
  const log = join(root, "missing", "state", "serve.log");
  const output = join(root, "child.json");
  let finished = false;
  let exited = Promise.resolve(0);
  try {
    // When a real supervised child runs after logger preparation.
    await serve([{ tag: "fixture", argv: [process.execPath, "--eval", `await Bun.write(${JSON.stringify(output)}, '{"ran":true}'); console.log("REVIEW_CHILD_READY");`] }], {
      start: (argv) => {
        const child = spawnLoop(argv);
        exited = child.exited;
        void exited.then(() => { finished = true; });
        return child;
      },
      log: fileLog(log, fakeClock(0)), clock: fakeClock(0), stop: () => finished,
    });
    // Then the child completed and its output was persisted in the new directory.
    expect(await Bun.file(output).json()).toEqual({ ran: true });
    expect((await Bun.file(log).text()).split("\n").filter((line) => line.endsWith("fixture REVIEW_CHILD_READY"))).toHaveLength(1);
  } finally {
    await exited;
  }
});

test("review 1 serve refuses an unusable log directory before any child starts", async () => {
  // Given a file where the log's parent directory must be.
  const root = mkdtempSync(join(tmpdir(), "dori-serve-review-"));
  roots.push(root);
  const parent = join(root, "file");
  writeFileSync(parent, "occupied");
  let starts = 0;
  let exited = Promise.resolve(0);
  try {
    // When supervision prepares its logger.
    await expect((async () => serve([{ tag: "fixture", argv: [process.execPath, "--eval", "process.exit(0)"] }], {
      start: (argv) => {
        starts++;
        const child = spawnLoop(argv);
        exited = child.exited;
        return child;
      },
      log: fileLog(join(parent, "serve.log"), fakeClock(0)), clock: fakeClock(0),
    }))()).rejects.toThrow();
    // Then no process was started before the filesystem failure.
    expect(starts).toBe(0);
  } finally {
    await exited;
  }
});

test("a character whose bytes span two output chunks reaches the log whole", async () => {
  const bytes = new TextEncoder().encode("상태 한글 ok\n");
  const stream = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(bytes.slice(0, 4)); c.enqueue(bytes.slice(4)); c.close(); } });
  const lines: string[] = [];
  for await (const line of linesOf([stream])) lines.push(line);
  expect(lines).toEqual(["상태 한글 ok"]);
});

test("--install-task with --only or --log is refused, not registered without them", () => {
  expect(installTaskRefusal(["watch"], undefined)).toStartWith("SERVE_TASK_REFUSED");
  expect(installTaskRefusal([], "C:\\logs\\serve.log")).toStartWith("SERVE_TASK_REFUSED");
  expect(installTaskRefusal([], undefined)).toBeUndefined();
});

test("the logon task starts PowerShell with a hidden window", () => {
  // Given an isolated state directory for the logon task.
  const root = mkdtempSync(join(tmpdir(), "dori-task-hidden-"));
  roots.push(root);
  // When the production registration command is generated.
  const registration = taskArgv("bun", "cli.ts", root).at(-1)!;
  const action = registration.split("; ").find((part) => part.startsWith("$action = "))!;
  const encoded = action.match(/FromBase64String\('([^']+)'\)/)![1]!;
  // Then the action's decoded argument hides the long-running PowerShell window.
  expect(Buffer.from(encoded, "base64").toString("utf8")).toContain("-WindowStyle Hidden");
});

test("on native Windows a hook naming dori runs this CLI with this Bun, the arguments as they are; elsewhere it runs as named", () => {
  const argv = ["dori", "thread", "reply", "chat:1", "a & b | \"c\""];
  const win = commandArgv(argv, "win32");
  expect(win[0]).toBe(process.execPath);
  expect(win[1]?.endsWith("cli.ts")).toBe(true);
  expect(win.slice(2)).toEqual(argv.slice(1));
  expect(commandArgv(argv, "linux")).toEqual(argv);
  expect(commandArgv(["gh", "pr"], "win32")).toEqual(["gh", "pr"]);
});
