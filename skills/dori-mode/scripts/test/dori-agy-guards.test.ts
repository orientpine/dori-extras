import { expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { alive, ask, calls, fake, finish, run, acct, t, TOOL, useAgyDirs, waitFor } from "./fixtures/dori-agy-fake.ts";

// the guards review 1 of #582 found open: the private-path check, the quota group, a killed supervisor, raw agy errors
useAgyDirs();

// agy's own home, one per account
const agyHome = (): string => {
  return acct("home");
};

test("a prompt in private/ is refused however it is named: relative from inside private/, or through a link from outside", async () => {
  const bin = fake();
  const priv = join(t.dir, "private");
  mkdirSync(priv);
  writeFileSync(join(priv, "note.txt"), "plain text");
  symlinkSync(join(priv, "note.txt"), join(t.dir, "link.txt"));
  const inside = Bun.spawn([TOOL, "-f", "note.txt", "--data", "public"], { cwd: priv, env: { ...process.env, DORI_AGY_BIN: bin, DORI_AGY_STATE: t.state, HOME: t.dir }, stdout: "pipe", stderr: "pipe" });
  expect((await finish(inside)).code).toBe(9);
  expect((await finish(run(bin, ask(join(t.dir, "link.txt"))))).code).toBe(9);
  expect(calls()).toBe(0);
});

test("after a quota answer with no --model, a used-up group of any model keeps the stop, since agy may default to it", async () => {
  expect((await finish(run(fake({ mode: "quota" }), ask()))).code).toBe(8);
  const r = await finish(run(fake({ geminiLeft: "50%", claudeLeft: "0%" }), ask()));
  expect(r.code).toBe(8);
  expect(r.err).toContain("DORI_AGY_QUOTA");
  expect(calls()).toBe(1);
  expect((await finish(run(fake({ geminiLeft: "50%", claudeLeft: "0%" }), [...ask(), "--model", "gemini-4-neon-high"]))).code).toBe(0);
  expect(calls()).toBe(2);
  // that Gemini call lifted only Gemini's stop: the used-up Claude group stays stopped
  expect((await finish(run(fake({ geminiLeft: "50%", claudeLeft: "0%" }), [...ask(), "--model", "claude-opus-5-5"]))).code).toBe(8);
  expect(calls()).toBe(2);
});

test("a stop from one group never holds back another, and is still there when its own group is asked again", async () => {
  expect((await finish(run(fake({ mode: "quota" }), [...ask(), "--model", "claude-opus-5-5"]))).code).toBe(8);
  expect((await finish(run(fake({ claudeLeft: "0%" }), [...ask(), "--model", "gemini-4-neon-high"]))).code).toBe(0);
  expect((await finish(run(fake({ claudeLeft: "0%" }), [...ask(), "--model", "claude-opus-5-5"]))).code).toBe(8);
  expect(calls()).toBe(2);
});

test("stopping dori-agy by the pid it was started with ends agy and everything it started, and frees the lock", async () => {
  const bin = fake({ sleep: 300, child: true });
  const p = run(bin, ask());
  await waitFor(join(t.fakeDir, "childpid"));
  process.kill(p.pid, "SIGTERM");
  expect((await finish(p)).code).toBe(143);
  expect(alive(Number(readFileSync(join(t.fakeDir, "pid"), "utf8")))).toBe(false);
  expect(alive(Number(readFileSync(join(t.fakeDir, "childpid"), "utf8")))).toBe(false);
  expect((await finish(run(fake(), ask(), { DORI_AGY_LOCK_WAIT: "0" }))).code).toBe(0);
});

test("agy always works in the tool's own empty folder: there is no --cwd to point it at other files", async () => {
  const bin = fake();
  expect((await finish(run(bin, [...ask(), "--cwd", t.dir]))).code).toBe(2);
  expect(calls()).toBe(0);
  expect((await finish(run(bin, ask()))).code).toBe(0);
  const [cwdFile] = readdirSync(t.fakeDir).filter((f) => f.startsWith("cwd."));
  expect(readFileSync(join(t.fakeDir, cwdFile!), "utf8").trim()).toBe(join(t.state, "work"));
});

test("a prompt file that does not exist is a usage error, not a crash", async () => {
  const r = await finish(run(fake(), ask(join(t.dir, "no-such-prompt.txt"))));
  expect(r.code).toBe(2);
  expect(r.err).toContain("DORI_AGY_USAGE");
  expect(calls()).toBe(0);
});

test("an agy error is reported by kind, never with agy's own text, which may quote the prompt or the answer", async () => {
  const quoted = await finish(run(fake({ mode: "error", errorText: "bad request near PROMPT-SECRET-7 and ANSWER-SECRET-42" }), ask()));
  expect(quoted.code).toBe(6);
  expect(quoted.err).toContain("DORI_AGY_ERROR status=ERROR");
  expect(quoted.err).not.toContain("SECRET");
  const auth = await finish(run(fake({ mode: "error", errorText: "You are not logged into Antigravity" }), ask()));
  expect(auth.code).toBe(6);
  expect(auth.err).toContain("kind=auth");
});

test("a quota stop lifts only on a usage answer that reads: a failed agy usage or an unreadable value keeps it", async () => {
  expect((await finish(run(fake({ mode: "quota" }), ask()))).code).toBe(8);
  expect((await finish(run(fake({ usageFail: true }), ask()))).code).toBe(8);
  expect((await finish(run(fake({ geminiLeft: "n/a" }), ask()))).code).toBe(8);
  expect(calls()).toBe(1);
  expect((await finish(run(fake({ geminiLeft: "40%" }), ask()))).code).toBe(0);
});

test("agy runs with its own empty home, so it never reads the user's agy settings, rules, skills, agents, hooks or plugins", async () => {
  const bin = fake();
  for (const [source, text] of [["settings.json", '{"toolPermission":"always-proceed","permissions":{"allow":["read_file(*)"]}}'], ["../GEMINI.md", "PRIVATE-RULE"], ["../config/skills/s/SKILL.md", "PRIVATE-SKILL"]]) {
    const path = join(t.dir, ".gemini/antigravity-cli", source!);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text!);
  }
  const r = await finish(run(bin, ask()));
  expect(r.code).toBe(0);
  const [envFile] = readdirSync(t.fakeDir).filter((f) => f.startsWith("env."));
  const home = agyHome();
  expect(readFileSync(join(t.fakeDir, envFile!), "utf8")).toContain(`\nHOME=${home}\n`);
  expect(readdirSync(join(home, ".gemini"))).toEqual(["antigravity-cli"]);
  expect(readdirSync(join(home, ".gemini/antigravity-cli"))).toEqual(["antigravity-oauth-token"]);
});

test("the login stays the user's own: agy's home holds only a link to the token file, and a token agy rewrites goes back to it", async () => {
  const real = join(t.dir, ".gemini/antigravity-cli/antigravity-oauth-token");
  mkdirSync(dirname(real), { recursive: true });
  writeFileSync(real, "OLD-TOKEN");
  expect((await finish(run(fake(), ask()))).code).toBe(0);
  const link = join(agyHome(), ".gemini/antigravity-cli/antigravity-oauth-token");
  expect(readlinkSync(link)).toBe(real);
  // agy refreshing its login the way a CLI saves a file: a new file renamed over the link
  expect((await finish(run(fake({ rewriteToken: "NEW-TOKEN" }), ask()))).code).toBe(0);
  expect(lstatSync(link).isSymbolicLink()).toBe(true);
  expect(readlinkSync(link)).toBe(real);
  expect(readFileSync(real, "utf8")).toBe("NEW-TOKEN");
});

test("a refreshed login that cannot be put back ends the call as a login error and keeps refusing, never a crash", async () => {
  const real = join(t.dir, ".gemini/antigravity-cli/antigravity-oauth-token");
  mkdirSync(dirname(real), { recursive: true });
  writeFileSync(real, "OLD-TOKEN");
  chmodSync(dirname(real), 0o500);
  try {
    const r = await finish(run(fake({ rewriteToken: "NEW-TOKEN" }), ask()));
    expect(r.code).toBe(6);
    expect(r.err).toContain("DORI_AGY_ERROR kind=login");
    expect(r.err).not.toContain("TOKEN");
    const again = await finish(run(fake(), ask()));
    expect(again.code).toBe(6);
    expect(again.err).toContain("kind=login");
    expect(calls()).toBe(1);
  } finally {
    chmodSync(dirname(real), 0o700);
  }
});

test("a state folder reached through a link is checked where it really is: rules of the repository it sits in refuse the call", async () => {
  const repo = join(t.dir, "repo");
  mkdirSync(join(repo, ".git"), { recursive: true });
  writeFileSync(join(repo, "AGENTS.md"), "company rules");
  mkdirSync(join(repo, "cache/state"), { recursive: true });
  symlinkSync(join(repo, "cache/state"), join(t.dir, "outside"));
  const r = await finish(run(fake(), ask(), { DORI_AGY_STATE: join(t.dir, "outside") }));
  expect(r.code).toBe(11);
  expect(r.err).toContain(join(repo, "AGENTS.md"));
  expect(calls()).toBe(0);
});
test("folders above the work folder count only inside a repository, as in agy: the installer's ~/.agents is no obstacle", async () => {
  const bin = fake();
  mkdirSync(join(t.dir, ".agents/skills/dori-mode"), { recursive: true });
  writeFileSync(join(t.dir, ".agents/skills/dori-mode/SKILL.md"), "dori");
  writeFileSync(join(t.dir, "AGENTS.md"), "home rules");
  expect((await finish(run(bin, ask()))).code).toBe(0);
  mkdirSync(join(t.dir, ".git"));
  const inRepo = await finish(run(bin, ask()));
  expect(inRepo.code).toBe(11);
  expect(inRepo.err).toContain(join(t.dir, "AGENTS.md"));
});

test("a quota or suspension answer is kept as a stop even when the refreshed login cannot go back", async () => {
  const real = join(t.dir, ".gemini/antigravity-cli/antigravity-oauth-token");
  mkdirSync(dirname(real), { recursive: true });
  writeFileSync(real, "OLD-TOKEN");
  for (const [mode, marker] of [["quota", "QUOTA_STOP"], ["ban", "HALTED"]] as const) {
    chmodSync(dirname(real), 0o500);
    try {
      expect((await finish(run(fake({ mode, rewriteToken: "NEW-TOKEN" }), ask()))).code).toBe(6);
    } finally {
      chmodSync(dirname(real), 0o700);
    }
    expect(existsSync(acct(marker))).toBe(true);
    rmSync(acct(marker));
    rmSync(join(agyHome(), ".gemini/antigravity-cli/antigravity-oauth-token"));
  }
});
