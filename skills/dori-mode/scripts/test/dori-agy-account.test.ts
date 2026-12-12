import { expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { acct, alive, ask, calls, fake, finish, run, t, useAgyDirs, waitFor } from "./fixtures/dori-agy-fake.ts";

// one Google account under one HOME, whatever state folder a caller uses: the lead's audit after review 8 of #582
useAgyDirs();

const login = (): string => {
  const real = join(t.dir, ".gemini/antigravity-cli/antigravity-oauth-token");
  mkdirSync(dirname(real), { recursive: true });
  writeFileSync(real, "OLD-TOKEN");
  return real;
};

test("calls with different state folders on one account run one after the other, in one agy home, and the login stays a file", async () => {
  const real = login();
  const bin = fake({ sleep: 1, rewriteToken: "NEW-TOKEN" });
  const [a, b] = await Promise.all([finish(run(bin, ask())), finish(run(bin, ask(), { DORI_AGY_STATE: join(t.dir, "state-b") }))]);
  expect([a.code, b.code]).toEqual([0, 0]);
  const starts = readFileSync(join(t.fakeDir, "start"), "utf8").trim().split("\n").map(BigInt);
  const ends = readFileSync(join(t.fakeDir, "end"), "utf8").trim().split("\n").map(BigInt);
  expect(starts[1]! >= ends[0]!).toBe(true);
  expect(readdirSync(acct("home/.gemini"))).toEqual(["antigravity-cli"]);
  expect(lstatSync(real).isFile()).toBe(true);
  expect(readlinkSync(acct("home/.gemini/antigravity-cli/antigravity-oauth-token"))).toBe(real);
});

test("a suspension or quota stop is the account's: a caller with another state folder is stopped too", async () => {
  expect((await finish(run(fake({ mode: "quota" }), ask()))).code).toBe(8);
  const other = { DORI_AGY_STATE: join(t.dir, "state-b") };
  expect((await finish(run(fake({ geminiLeft: "0%" }), ask(), other))).code).toBe(8);
  expect((await finish(run(fake({ mode: "ban" }), [...ask(), "--model", "claude-opus-5-5"], other))).code).toBe(4);
  expect((await finish(run(fake(), ask()))).code).toBe(4);
  expect(calls()).toBe(2);
});

test("a stop an older dori-agy left in the state folder still counts", async () => {
  mkdirSync(t.state, { recursive: true });
  writeFileSync(join(t.state, "HALTED"), "2026-12-01 status=ERROR\n");
  expect((await finish(run(fake(), ask()))).code).toBe(4);
  expect(calls()).toBe(0);
});

test("a login link that cannot be set up ends the call as a login error before anything is sent", async () => {
  login();
  mkdirSync(acct("home/.gemini/antigravity-cli"), { recursive: true });
  chmodSync(acct("home/.gemini/antigravity-cli"), 0o500);
  try {
    const r = await finish(run(fake(), ask()));
    expect(r.code).toBe(6);
    expect(r.err).toContain("DORI_AGY_ERROR kind=login");
  } finally {
    chmodSync(acct("home/.gemini/antigravity-cli"), 0o700);
  }
  expect(calls()).toBe(0);
});

test("a record that cannot be written (a full disk) loses neither the answer nor a stop", async () => {
  mkdirSync(join(t.state, "calls.jsonl"), { recursive: true });
  const ok = await finish(run(fake(), ask()));
  expect(ok.code).toBe(0);
  expect(ok.out).toBe("ANSWER-SECRET-42\n");
  expect(ok.err).toContain("DORI_AGY_RECORD_FAILED");
  expect((await finish(run(fake({ mode: "ban" }), ask()))).code).toBe(4);
  expect(existsSync(acct("HALTED"))).toBe(true);
});

test("a stopped dori-agy puts a login agy rewrote back before it exits", async () => {
  const real = login();
  const p = run(fake({ sleep: 300, child: true, rewriteToken: "NEW-TOKEN" }), ask());
  await waitFor(join(t.fakeDir, "childpid"));
  process.kill(p.pid, "SIGTERM");
  expect((await finish(p)).code).toBe(143);
  expect(lstatSync(acct("home/.gemini/antigravity-cli/antigravity-oauth-token")).isSymbolicLink()).toBe(true);
  expect(readFileSync(real, "utf8")).toBe("NEW-TOKEN");
});

test("a supervisor killed outright leaves the lock with agy until agy ends, so no other call shares its home meanwhile", async () => {
  const p = run(fake({ sleep: 300 }), ask());
  await waitFor(join(t.fakeDir, "started"));
  process.kill(p.pid, "SIGKILL");
  await finish(p);
  const agy = Number(readFileSync(join(t.fakeDir, "pid"), "utf8"));
  try {
    expect((await finish(run(fake(), ask(), { DORI_AGY_LOCK_WAIT: "0" }))).code).toBe(75);
    expect(calls()).toBe(1);
  } finally {
    // agy leads its own process group (setsid): end its sleep with it
    if (alive(agy)) process.kill(-agy, "SIGKILL");
  }
});

test("the fake for a next call leaves a fake that is still running on its own script", async () => {
  // bash reads its script as it runs: after an outside command (here cat on the gate) it reads on from the file
  const gate = join(t.fakeDir, "gate");
  Bun.spawnSync(["mkfifo", gate]);
  const p = run(fake({ sleep: 300, gate: true }), ask());
  await waitFor(join(t.fakeDir, "started"));
  fake();
  await writeFile(gate, "go\n");
  try {
    await waitFor(join(t.fakeDir, "resumed"));
  } finally {
    p.kill("SIGTERM");
    await finish(p);
  }
});
