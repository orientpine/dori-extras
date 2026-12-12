import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { ask, calls, fake, finish, promptFile, run, t, useAgyDirs } from "./fixtures/dori-agy-fake.ts";

// --task and --weight pick the model from the table in dori-agy.ts (setups/agy/README.md, "Models by job")
useAgyDirs();

// the --model agy got on the one model call made since the last look ("" when none); the fake records each call in a new file
const seen = new Set<string>();
const sentModel = (): string => {
  const fresh = readdirSync(t.fakeDir).filter((f) => f.startsWith("argv.")).map((f) => join(t.fakeDir, f)).filter((f) => !seen.has(f));
  for (const f of fresh) seen.add(f);
  const calls = fresh.map((f) => readFileSync(f, "utf8").split("\n")).filter((a) => a.includes("--input-format"));
  expect(calls).toHaveLength(1);
  const i = calls[0]!.indexOf("--model");
  return i < 0 ? "" : calls[0]![i + 1]!;
};

test("--task sends the table's first choice to agy and names it in the status line and the record", async () => {
  const r = await finish(run(fake(), [...ask(), "--task", "summarize", "--weight", "normal"]));
  expect(r.code).toBe(0);
  expect(sentModel()).toBe("gemini-4-neon-high");
  expect(r.err).toContain("model=gemini-4-neon-high");
  const rec = JSON.parse(readFileSync(join(t.state, "calls.jsonl"), "utf8").trim());
  expect([rec.task, rec.weight, rec.model]).toEqual(["summarize", "normal", "gemini-4-neon-high"]);
});

test("a short prompt of every document job goes to Hydrogen", async () => {
  for (const task of ["polish", "review", "summarize", "translate", "research"]) {
    expect((await finish(run(fake(), [...ask(), "--task", task]))).code).toBe(0);
    expect(sentModel()).toBe("gemini-4-hydrogen-high");
  }
});

test("--model wins over --task; with neither, agy gets no --model as before", async () => {
  expect((await finish(run(fake(), [...ask(), "--task", "polish", "--model", "claude-sonnet-5-5-low"]))).code).toBe(0);
  expect(sentModel()).toBe("claude-sonnet-5-5-low");
  const r = await finish(run(fake(), ask()));
  expect(r.code).toBe(0);
  expect(sentModel()).toBe("");
  expect(r.err).toContain("model=default");
});

test("an unknown --task is a usage error and reaches nothing", async () => {
  const r = await finish(run(fake(), [...ask(), "--task", "toString"]));
  expect(r.code).toBe(2);
  expect(r.err).toContain("--task must be one of polish|review|summarize|translate|research|design|debug");
  expect(calls()).toBe(0);
});

test("with no --weight a short prompt is light and a longer one normal; heavy is never picked on its own", async () => {
  const light = await finish(run(fake(), [...ask(), "--task", "polish"]));
  expect(light.code).toBe(0);
  expect(sentModel()).toBe("gemini-4-hydrogen-high");
  expect(light.err).toContain("weight=light model=gemini-4-hydrogen-high");
  // 601 characters of Korean is normal, however many bytes it takes
  expect((await finish(run(fake(), [...ask(promptFile("가".repeat(601))), "--task", "polish"]))).code).toBe(0);
  expect(sentModel()).toBe("gemini-4-neon-high");
  expect((await finish(run(fake(), [...ask(promptFile("가".repeat(600))), "--task", "polish"]))).code).toBe(0);
  expect(sentModel()).toBe("gemini-4-hydrogen-high");
  expect((await finish(run(fake(), [...ask(promptFile("가".repeat(5000))), "--task", "debug"]))).code).toBe(0);
  expect(sentModel()).toBe("gemini-4-neon-xhigh");
  expect((await finish(run(fake(), [...ask(), "--task", "debug"]))).code).toBe(0);
  expect(sentModel()).toBe("gemini-4-neon-high");
  const rec = JSON.parse(readFileSync(join(t.state, "calls.jsonl"), "utf8").trim().split("\n").at(-1)!);
  expect([rec.task, rec.weight, rec.model]).toEqual(["debug", "light", "gemini-4-neon-high"]);
});

test("--weight overrides the length rule, needs --task, and still loses to --model", async () => {
  expect((await finish(run(fake(), [...ask(), "--task", "polish", "--weight", "normal"]))).code).toBe(0);
  expect(sentModel()).toBe("gemini-4-neon-high");
  expect((await finish(run(fake(), [...ask(), "--task", "design", "--weight", "normal"]))).code).toBe(0);
  expect(sentModel()).toBe("gemini-4-neon-xhigh");
  const heavy = await finish(run(fake(), [...ask(), "--task", "debug", "--weight", "heavy"]));
  expect(heavy.code).toBe(0);
  expect(sentModel()).toBe("gemini-4-carbon-high");
  expect(heavy.err).toContain("weight=heavy model=gemini-4-carbon-high");
  const forced = await finish(run(fake(), [...ask(), "--task", "design", "--weight", "heavy", "--model", "claude-sonnet-5-5-low"]));
  expect(forced.code).toBe(0);
  expect(sentModel()).toBe("claude-sonnet-5-5-low");
  // the weight picked nothing, so it is neither shown nor recorded
  expect(forced.err).not.toContain("weight=");
  expect(JSON.parse(readFileSync(join(t.state, "calls.jsonl"), "utf8").trim().split("\n").at(-1)!).weight).toBeNull();
  const alone = await finish(run(fake(), [...ask(), "--weight", "light"]));
  expect(alone.code).toBe(2);
  expect(alone.err).toContain("--weight needs --task");
  const bad = await finish(run(fake(), [...ask(), "--task", "polish", "--weight", "huge"]));
  expect(bad.code).toBe(2);
  expect(bad.err).toContain("--weight must be one of light|normal|heavy");
  expect(calls()).toBe(4);
});

test("Carbon goes out only while the Gemini five-hour quota is over the floor; otherwise the job goes to Neon xhigh and says why", async () => {
  const heavy = [...ask(), "--task", "design", "--weight", "heavy"];
  const low = await finish(run(fake({ geminiFiveLeft: "39%" }), heavy));
  expect(low.code).toBe(0);
  expect(sentModel()).toBe("gemini-4-neon-xhigh");
  expect(low.err).toContain("DORI_AGY_SKIP gemini-4-carbon-high: Gemini five-hour quota has 39% left, under 40%");
  expect(low.err.trim().split("\n").at(-1)).toMatch(/^DORI_AGY_OK .* weight=heavy model=gemini-4-neon-xhigh$/);
  const unread = await finish(run(fake({ usageFail: true, geminiFiveLeft: "90%" }), heavy));
  expect(unread.err).toContain("quota could not be read");
  expect(unread.err).not.toContain("under");
  expect(sentModel()).toBe("gemini-4-neon-xhigh");
  expect((await finish(run(fake({ geminiFiveLeft: "40%" }), heavy))).code).toBe(0);
  expect(sentModel()).toBe("gemini-4-carbon-high");
  expect((await finish(run(fake({ geminiFiveLeft: "10%" }), heavy, { DORI_AGY_CARBON_FLOOR: "5" }))).code).toBe(0);
  expect(sentModel()).toBe("gemini-4-carbon-high");
  const bad = await finish(run(fake(), heavy, { DORI_AGY_CARBON_FLOOR: "abc" }));
  expect(bad.code).toBe(2);
  expect(bad.err).toContain("DORI_AGY_CARBON_FLOOR must be a percentage from 0 to 100");
  expect(calls()).toBe(4);
  // a blank floor is the default 40, and a bad one stops only the calls that could pick Carbon
  expect((await finish(run(fake({ geminiFiveLeft: "39%" }), heavy, { DORI_AGY_CARBON_FLOOR: " " }))).err).toContain("has 39% left, under 40%");
  expect(sentModel()).toBe("gemini-4-neon-xhigh");
  expect((await finish(run(fake(), [...ask(), "--task", "polish"], { DORI_AGY_CARBON_FLOOR: "abc" }))).code).toBe(0);
  expect(sentModel()).toBe("gemini-4-hydrogen-high");
});

test("Carbon named with --model goes out whatever the floor, without asking agy usage", async () => {
  const asked = (): number => readdirSync(t.fakeDir).filter((f) => f.startsWith("usage.")).length;
  const r = await finish(run(fake({ geminiFiveLeft: "10%" }), [...ask(), "--task", "design", "--weight", "heavy", "--model", "gemini-4-carbon-high"]));
  expect(r.code).toBe(0);
  expect(sentModel()).toBe("gemini-4-carbon-high");
  expect(r.err).not.toContain("DORI_AGY_SKIP");
  expect(asked()).toBe(0);
});

test("a heavy call that lifts a Gemini stop asks agy usage once for both the stop and the Carbon floor", async () => {
  expect((await finish(run(fake({ mode: "quota" }), [...ask(), "--task", "polish"]))).code).toBe(8);
  expect(sentModel()).toBe("gemini-4-hydrogen-high");
  const asked = (): number => readdirSync(t.fakeDir).filter((f) => f.startsWith("usage.")).length;
  const before = asked();
  expect((await finish(run(fake({ geminiLeft: "50%" }), [...ask(), "--task", "design", "--weight", "heavy"]))).code).toBe(0);
  expect(sentModel()).toBe("gemini-4-carbon-high");
  expect(asked() - before).toBe(1);
});

test("a stopped Gemini group sends a heavy job past Carbon and Neon xhigh to Sonnet", async () => {
  const heavy = [...ask(), "--task", "debug", "--weight", "heavy"];
  expect((await finish(run(fake({ mode: "quota" }), heavy))).code).toBe(8);
  expect(sentModel()).toBe("gemini-4-carbon-high");
  const r = await finish(run(fake({ geminiLeft: "0%" }), heavy));
  expect(r.code).toBe(0);
  expect(sentModel()).toBe("claude-sonnet-5-5-high");
  // DORI_AGY_QUOTA is only ever the tag of a refused call; the passed-over candidates are skips
  expect(r.err).not.toContain("DORI_AGY_QUOTA");
  expect(r.err).toContain("DORI_AGY_SKIP gemini-4-carbon-high: its quota group is stopped");
  expect(r.err).toContain("DORI_AGY_SKIP gemini-4-neon-xhigh: its quota group is stopped");
});

test("a quota answer is not retried; the next --task call goes to the second choice while the first one's group stays used up", async () => {
  const stopped = await finish(run(fake({ mode: "quota" }), [...ask(), "--task", "polish"]));
  expect(stopped.code).toBe(8);
  expect(calls()).toBe(1);
  expect(sentModel()).toBe("gemini-4-hydrogen-high");
  const r = await finish(run(fake({ geminiLeft: "0%" }), [...ask(), "--task", "polish"]));
  expect(r.code).toBe(0);
  expect(sentModel()).toBe("claude-sonnet-5-5-high");
  // once Gemini's quota is back, the first choice is used again
  expect((await finish(run(fake({ geminiLeft: "40%" }), [...ask(), "--task", "polish"]))).code).toBe(0);
  expect(sentModel()).toBe("gemini-4-hydrogen-high");
});

test("with both groups used up, a --task call is refused like any quota stop and sends nothing", async () => {
  expect((await finish(run(fake({ mode: "quota" }), ask()))).code).toBe(8);
  const r = await finish(run(fake({ geminiLeft: "0%", claudeLeft: "0%" }), [...ask(), "--task", "review"]));
  expect(r.code).toBe(8);
  expect(r.err).toContain("Gemini Models quota is used up");
  expect(r.err).toContain("Claude and GPT models quota is used up");
  expect(calls()).toBe(1);
});
