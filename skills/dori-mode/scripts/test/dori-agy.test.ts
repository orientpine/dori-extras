import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { alive, ask, calls, fake, finish, promptFile, run, acct, t, TOOL, useAgyDirs, waitFor } from "./fixtures/dori-agy-fake.ts";

useAgyDirs();

test("answer goes to stdout; prompt goes on stdin only; log, stderr and argv hold neither", async () => {
  const r = await finish(run(fake(), ask()));
  expect(r.code).toBe(0);
  expect(r.out).toBe("ANSWER-SECRET-42\n");
  expect(r.err).toContain("DORI_AGY_OK conversation=c-1");
  const log = readFileSync(join(t.state, "calls.jsonl"), "utf8");
  for (const leak of ["PROMPT-SECRET", "ANSWER-SECRET"]) {
    expect(log).not.toContain(leak);
    expect(r.err).not.toContain(leak);
  }
  const [argvFile] = readdirSync(t.fakeDir).filter((f) => f.startsWith("argv."));
  const argv = readFileSync(join(t.fakeDir, argvFile!), "utf8");
  expect(argv).not.toContain("PROMPT-SECRET");
  expect(argv).not.toContain("dangerously-skip-permissions");
  expect(argv).toContain("--mode\nplan\n");
  expect(readFileSync(join(t.fakeDir, argvFile!.replace("argv.", "stdin.")), "utf8")).toContain("PROMPT-SECRET-7");
  const childEnv = readFileSync(join(t.fakeDir, argvFile!.replace("argv.", "env.")), "utf8");
  expect(childEnv).not.toContain("LEAK-CANARY");
  expect(childEnv).toContain("AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1\n");
});

test("two calls at once run one after the other", async () => {
  const bin = fake({ sleep: 1 });
  const [a, b] = await Promise.all([finish(run(bin, ask())), finish(run(bin, ask()))]);
  expect([a.code, b.code]).toEqual([0, 0]);
  const starts = readFileSync(join(t.fakeDir, "start"), "utf8").trim().split("\n").map(BigInt);
  const ends = readFileSync(join(t.fakeDir, "end"), "utf8").trim().split("\n").map(BigInt);
  expect(starts[1]! >= ends[0]!).toBe(true);
});

test("with no lock wait, a second call while one runs is refused as busy and never reaches agy", async () => {
  const bin = fake({ sleep: 3 });
  const first = run(bin, ask(), { DORI_AGY_LOCK_WAIT: "0" });
  await waitFor(join(t.fakeDir, "started"));
  const second = await finish(run(bin, ask(), { DORI_AGY_LOCK_WAIT: "0" }));
  expect(second.code).toBe(75);
  expect((await finish(first)).code).toBe(0);
  expect(calls()).toBe(1);
});

test("there is no count cap: 21 calls in one day all reach agy", async () => {
  const bin = fake();
  for (let i = 0; i < 21; i++) expect((await finish(run(bin, ask()))).code).toBe(0);
  expect(calls()).toBe(21);
});

test("a call over its time cap is killed with everything it started", async () => {
  const r = await finish(run(fake({ sleep: 300, child: true }), [...ask(), "--timeout", "1"]));
  expect(r.code).toBe(5);
  expect(r.err).toContain("DORI_AGY_TIMEOUT");
  expect(alive(Number(readFileSync(join(t.fakeDir, "pid"), "utf8")))).toBe(false);
  expect(alive(Number(readFileSync(join(t.fakeDir, "childpid"), "utf8")))).toBe(false);
});

test("--timeout cannot raise the per-call cap", async () => {
  const r = await finish(run(fake({ sleep: 300 }), [...ask(), "--timeout", "999"], { DORI_AGY_TIMEOUT_MAX: "1" }));
  expect(r.code).toBe(5);
});

test("a suspension-style refusal halts this and every later call", async () => {
  const banned = await finish(run(fake({ mode: "ban" }), ask()));
  expect(banned.code).toBe(4);
  expect(existsSync(acct("HALTED"))).toBe(true);
  const later = await finish(run(fake(), ask()));
  expect(later.code).toBe(4);
  expect(calls()).toBe(1);
});

test("an ordinary agy error is reported without halting", async () => {
  const r = await finish(run(fake({ mode: "error" }), ask()));
  expect(r.code).toBe(6);
  expect(existsSync(acct("HALTED"))).toBe(false);
});

test("an empty answer is DORI_AGY_EMPTY with a non-zero exit", async () => {
  const r = await finish(run(fake({ mode: "empty" }), ask()));
  expect(r.code).toBe(7);
  expect(r.out).toBe("");
  expect(r.err).toContain("DORI_AGY_EMPTY conversation=c-2");
  expect(r.err).not.toContain("DORI_AGY_OK");
  expect(existsSync(acct("HALTED"))).toBe(false);
});

test("a text-only guard goes before the prompt by default; --raw sends the prompt as it is", async () => {
  const bin = fake();
  const prompt = "PROMPT-SECRET-7 please answer";
  expect((await finish(run(bin, ask(promptFile(prompt))))).code).toBe(0);
  expect((await finish(run(bin, [...ask(promptFile(prompt)), "--raw"]))).code).toBe(0);
  const sent = readdirSync(t.fakeDir).filter((f) => f.startsWith("stdin.")).map((f) => readFileSync(join(t.fakeDir, f), "utf8"))
    .map((s) => (JSON.parse(s) as { message: { content: string } }).message.content);
  const guarded = sent.filter((c) => c !== prompt);
  expect(guarded).toHaveLength(1);
  expect(guarded[0]!.endsWith(prompt)).toBe(true);
  expect(sent.filter((c) => c === prompt)).toHaveLength(1);
});

test("a missing prompt file, an empty one, or an unknown flag is a usage error that sends nothing", async () => {
  const bin = fake();
  expect((await finish(run(bin, []))).code).toBe(2);
  expect((await finish(run(bin, ask(promptFile("   \n"))))).code).toBe(2);
  expect((await finish(run(bin, [...ask(), "--dangerously-skip-permissions"]))).code).toBe(2);
  expect((await finish(run(bin, ["-f", promptFile()]))).code).toBe(2);
  expect((await finish(run(bin, ask(promptFile(), "secret")))).code).toBe(2);
  expect(calls()).toBe(0);
});

test("a quota answer stops at once with no retry, and later calls are refused while agy usage shows the quota used up", async () => {
  const stopped = await finish(run(fake({ mode: "quota" }), ask()));
  expect(stopped.code).toBe(8);
  expect(stopped.err).toContain("DORI_AGY_QUOTA");
  expect(calls()).toBe(1);
  expect(existsSync(acct("QUOTA_STOP"))).toBe(true);
  expect(existsSync(acct("HALTED"))).toBe(false);
  const later = await finish(run(fake({ geminiLeft: "0%" }), ask()));
  expect(later.code).toBe(8);
  expect(later.err).toContain("used up until 2026-12-12T22:22:15Z");
  expect(calls()).toBe(1);
});

test("the quota stop lifts by itself once agy usage shows the quota back", async () => {
  expect((await finish(run(fake({ mode: "quota" }), ask()))).code).toBe(8);
  const back = await finish(run(fake({ geminiLeft: "40%" }), ask()));
  expect(back.code).toBe(0);
  expect(existsSync(acct("QUOTA_STOP"))).toBe(false);
  expect(calls()).toBe(2);
});

test("personal and company material is refused before anything is sent, until PRIVATE_OK exists", async () => {
  const bin = fake();
  for (const data of ["personal", "company"]) {
    const r = await finish(run(bin, ask(promptFile(), data)));
    expect(r.code).toBe(9);
    expect(r.err).toContain(`DORI_AGY_PRIVATE --data ${data}`);
    expect(r.err).not.toContain("PROMPT-SECRET");
  }
  expect(calls()).toBe(0);
  writeFileSync(join(t.state, "PRIVATE_OK"), "owner turned training use off\n");
  expect((await finish(run(bin, ask(promptFile(), "personal")))).code).toBe(0);
  expect(calls()).toBe(1);
});

test("a prompt declared public is still refused when it sits under private/ or holds a resident or mobile number", async () => {
  const bin = fake();
  Bun.spawnSync(["mkdir", "-p", join(t.dir, "private")]);
  const underPrivate = join(t.dir, "private", "note.txt");
  writeFileSync(underPrivate, "plain text");
  expect((await finish(run(bin, ask(underPrivate)))).code).toBe(9);
  expect((await finish(run(bin, ask(promptFile("call 010-1234-5678 today"))))).code).toBe(9);
  expect((await finish(run(bin, ask(promptFile("id 900101-1234567"))))).code).toBe(9);
  expect(calls()).toBe(0);
  expect((await finish(run(bin, ask(promptFile("version 2026-12-08, build 1234567"))))).code).toBe(0);
});

// a host where agy was never set up: no DORI_AGY_BIN, a HOME with no agy, a PATH with only bun and the system tools
const bare = (home: string): Record<string, string> => ({ HOME: home, PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, DORI_AGY_STATE: t.state });
const runBare = (args: string[], home: string) => Bun.spawn([TOOL, ...args], { env: bare(home), stdin: "ignore", stdout: "pipe", stderr: "pipe" });

test("with no agy installed the call says how to connect Antigravity, sends nothing and exits 3", async () => {
  const r = await finish(runBare(ask(), t.dir));
  expect(r.code).toBe(3);
  expect(r.out).toBe("");
  expect(r.err).toContain("DORI_AGY_NOT_INSTALLED");
  expect(r.err).toContain("setups/agy/README.md");
  expect(r.err).not.toContain("PROMPT-SECRET");
  expect(existsSync(join(t.state, "calls.jsonl"))).toBe(false);
  const named = await finish(run(join(t.dir, "no-such-agy"), ask()));
  expect(named.code).toBe(3);
  expect(named.err).toContain("DORI_AGY_BIN=");
});

test("agy where the official installer puts it (~/.local/bin/agy) is found without DORI_AGY_BIN", async () => {
  Bun.spawnSync(["mkdir", "-p", join(t.dir, ".local/bin")]);
  Bun.spawnSync(["mv", fake(), join(t.dir, ".local/bin/agy")]);
  const r = await finish(runBare(ask(), t.dir));
  expect(r.code).toBe(0);
  expect(r.out).toBe("ANSWER-SECRET-42\n");
  expect(calls()).toBe(1);
});
