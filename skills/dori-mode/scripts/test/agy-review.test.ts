import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { agyReview, dataOf, LIGHT_MAX_CHANGED_LINES, LIMITS, weightOf } from "../../setups/agy/agy-review.ts";
import { DIFF_BYTES, parsePr, receiptPath } from "../src/merge-gate.ts";
import type { Ran, Runner } from "../src/run.ts";

// agy-review (setups/agy/agy-review.ts) with gh and dori-agy faked; receipts are real files in both review harnesses' layouts
const head = "a".repeat(40);
const pr = "o/r#7";
const small = "diff --git a/src/x.ts b/src/x.ts\n--- a/src/x.ts\n+++ b/src/x.ts\n@@ -1 +1 @@\n-old\n+new\n";
let root = "";
const upstream = (): string => join(root, "up", "receipts");
const stateDir = (): string => join(root, "state");
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "agy-review-test-"));
  mkdirSync(upstream(), { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

// the upstream name as dori-superagent src/store.ts receiptPath builds it from the PR id the review was asked with
const upstreamFile = (id: string): string => join(upstream(), `${id.replaceAll("/", "__").replace("#", "_")}@${head}.json`);
const receipt = (verdict: "CLEAR" | "BLOCK", layout: "upstream" | "fork" = "upstream", id = pr): void => {
  const file = layout === "upstream" ? upstreamFile(id) : receiptPath(stateDir(), parsePr(id), head, "review");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(layout === "upstream" ? { pr: id, sha: head, verdict, model: "default", at: 1, summary: "s" } : { pr: id, sha: head, kind: "review", at: "t", verdict }));
};

type Agy = (argv: readonly string[], prompt: string) => Ran;
const world = (agy: Agy, diff = small, id = pr) => {
  const calls: { argv: readonly string[]; env?: Readonly<Record<string, string | undefined>>; timeoutMs?: number }[] = [];
  const run: Runner = async (argv, opts = {}) => {
    calls.push({ argv, ...(opts.env ? { env: opts.env } : {}), ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}) });
    if (argv[0] === "gh" && argv[2] === "view") return { code: 0, out: JSON.stringify({ state: "OPEN", headRefOid: head, title: "t" }), err: "" };
    if (argv[0] === "gh" && argv[2] === "diff") return diff === "FAIL" ? { code: 1, out: "", err: "diff too large" } : { code: 0, out: diff, err: "" };
    if (argv[0] === "fake-agy") return agy(argv, readFileSync(argv[argv.indexOf("-f") + 1]!, "utf8"));
    return { code: 1, out: "", err: "unexpected" };
  };
  return { calls, review: () => agyReview({ run }, id, { agy: "fake-agy", receipts: { upstream: upstream(), stateDir: stateDir() }, limits: LIMITS }) };
};
const ok = (verdict: string): Agy => () => ({ code: 0, out: `MEDIUM src/x.ts:1 thing\nVERDICT: ${verdict}`, err: "DORI_AGY_OK conversation=c-9 seconds=40 tokens=99 weight=light model=gemini-4-hydrogen-high" });
const flag = (argv: readonly string[], name: string): string | undefined => argv[argv.indexOf(name) + 1];
const file = (path: string, line: string, mark = "+"): string => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -0,0 +1 @@\n${mark}${line}\n`;

test("both reviewers CLEAR: combined CLEAR, exit 0, the same diff and review prompt went to agy", async () => {
  receipt("CLEAR");
  let sent = "";
  const w = world((argv, prompt) => {
    sent = prompt;
    return ok("CLEAR")(argv, prompt);
  });
  const r = await w.review();
  expect(r.code).toBe(0);
  expect(r.lines.at(-1)).toBe(`AGY_REVIEW ${pr} head=${head} verdict=CLEAR conversation=c-9 model=gemini-4-hydrogen-high review=CLEAR receipt=upstream combined=CLEAR weight=light data=public`);
  expect(sent).toContain("+new");
  expect(sent).toContain("VERDICT: CLEAR");
  const agy = w.calls.find((c) => c.argv[0] === "fake-agy")!;
  expect([flag(agy.argv, "--task"), flag(agy.argv, "--weight"), flag(agy.argv, "--data")]).toEqual(["review", "light", "public"]);
  expect(agy.env?.["DORI_AGY_LOCK_WAIT"]).toBe("300");
  expect(agy.timeoutMs).toBe((600 + 300 + 60) * 1000);
});

test("agy BLOCK blocks a CLEAR review: combined BLOCK, exit 1, agy's findings printed above the line", async () => {
  receipt("CLEAR");
  const r = await world(ok("BLOCK")).review();
  expect(r.code).toBe(1);
  expect(r.lines.at(-1)).toContain("verdict=BLOCK conversation=c-9");
  expect(r.lines.at(-1)).toContain("review=CLEAR receipt=upstream combined=BLOCK");
  expect(r.lines[0]).toContain("MEDIUM src/x.ts:1");
});

test("agy unavailable (quota): the review receipt alone decides, marked agy 못 봄, and no stderr text leaks", async () => {
  receipt("CLEAR");
  const quota: Agy = () => ({ code: 8, out: "", err: "DORI_AGY_QUOTA group=gemini secret-ish detail token=abc" });
  const r = await world(quota).review();
  expect(r.code).toBe(0);
  expect(r.lines).toEqual([`AGY_REVIEW ${pr} head=${head} verdict=not-reviewed reason="agy 못 봄: quota (exit 8, DORI_AGY_QUOTA)" review=CLEAR receipt=upstream combined=CLEAR weight=light data=public`]);
  receipt("BLOCK");
  const timedOut: Agy = () => ({ code: 124, out: "", err: "killed by SIGKILL (timeout)" });
  const t = await world(timedOut).review();
  expect(t.code).toBe(1);
  expect(t.lines.at(-1)).toContain('reason="agy 못 봄: timeout (exit 124)" review=BLOCK receipt=upstream combined=BLOCK');
});

test("a BLOCK review is not cleared by agy; agy without a verdict keeps its conversation id; an unreadable diff leaves the review alone", async () => {
  receipt("BLOCK");
  expect((await world(ok("CLEAR")).review()).lines.at(-1)).toContain("verdict=CLEAR conversation=c-9 model=gemini-4-hydrogen-high review=BLOCK receipt=upstream combined=BLOCK");
  receipt("CLEAR");
  const silent: Agy = () => ({ code: 0, out: "looks fine", err: "DORI_AGY_OK conversation=c-3 model=gemini-4-neon-high" });
  const s = await world(silent).review();
  expect(s.code).toBe(0);
  expect(s.lines).toEqual([`AGY_REVIEW ${pr} head=${head} verdict=not-reviewed reason="agy 못 봄: no VERDICT line" conversation=c-3 model=gemini-4-neon-high review=CLEAR receipt=upstream combined=CLEAR weight=light data=public`]);
  const w = world(ok("BLOCK"), "FAIL");
  const f = await w.review();
  expect(f.code).toBe(0);
  expect(f.lines).toEqual([`AGY_REVIEW ${pr} head=${head} verdict=not-reviewed reason="agy 못 봄: the PR diff could not be read (exit 1)" review=CLEAR receipt=upstream combined=CLEAR`]);
  expect(w.calls.some((c) => c.argv[0] === "fake-agy")).toBe(false);
  writeFileSync(upstreamFile(pr), "{not json");
  expect((await world(ok("CLEAR")).review()).code).toBe(3);
});

test("receipts: upstream first, matched case-insensitively; then the fork layout; none means exit 3", async () => {
  expect((await world(ok("CLEAR")).review()).lines.at(-1)).toContain("review=none receipt=none combined=none");
  // the fork's dori review, through its own receiptPath (repo lowercased, .review.json), for a mixed-case PR id
  receipt("BLOCK", "fork", "O/R#7");
  const fork = await world(ok("CLEAR"), small, "O/R#7").review();
  expect(fork.code).toBe(1);
  expect(fork.lines.at(-1)).toContain("review=BLOCK receipt=fork combined=BLOCK");
  // upstream named the receipt with the PR id as asked (O/R#7); a lane asking with o/r#7 still finds it, and it wins
  receipt("CLEAR", "upstream", "O/R#7");
  const up = await world(ok("CLEAR"), small, "o/r#7").review();
  expect(up.code).toBe(0);
  expect(up.lines.at(-1)).toContain("review=CLEAR receipt=upstream combined=CLEAR");
});

test("a diff over the prompt's cut is not reviewed by agy: the review alone decides, never a partial CLEAR", async () => {
  receipt("CLEAR");
  const big = file("src/big.ts", "x".repeat(DIFF_BYTES));
  const w = world(ok("CLEAR"), big);
  const r = await w.review();
  expect(w.calls.some((c) => c.argv[0] === "fake-agy")).toBe(false);
  expect(r.code).toBe(0);
  expect(r.lines).toEqual([`AGY_REVIEW ${pr} head=${head} verdict=not-reviewed reason="agy 못 봄: diff over 64 KB" review=CLEAR receipt=upstream combined=CLEAR weight=light data=public`]);
});

test("--data follows the changed paths and lines; personal wins over company", async () => {
  expect(dataOf(small)).toEqual({ data: "public" });
  expect(dataOf(file("notes/private/a.md", "x")).data).toBe("personal");
  expect(dataOf(file("src/a.ts", "call 010-1234-5678")).data).toBe("personal");
  expect(dataOf(file("src/a.ts", 'to: "kim@corp-mail.co.kr"')).data).toBe("personal");
  expect(dataOf(file("src/a.ts", "Co-authored-by: x <1+x@users.noreply.github.com>")).data).toBe("public");
  expect(dataOf(file("setups/vault-read/a.ts", "x")).data).toBe("company");
  expect(dataOf(file("setups/moodori-vpn-keep/mis-status.ts", "x")).data).toBe("company");
  expect(dataOf(file("src/permissions.ts", "x")).data).toBe("public");
  expect(dataOf(file("src/a.ts", "// 대외비 표")).data).toBe("company");
  expect(dataOf(file("setups/vault-read/a.ts", "x") + file("private/b.md", "y")).data).toBe("personal");
  expect(dataOf('diff --git "a/private/\\352\\260\\200.md" "b/private/\\352\\260\\200.md"\n--- "a/private/\\352\\260\\200.md"\n+++ "b/private/\\352\\260\\200.md"\n@@ -1 +1 @@\n-a\n+b\n').data).toBe("personal");
  expect(dataOf(file("private/my file.md", "x")).data).toBe("personal");
  expect(dataOf(file("src/vault_read/a.ts", "x")).data).toBe("company");
  expect(dataOf(`${small.replace("@@ -1 +1 @@", "@@ -1,2 +1,2 @@\n call 010-9876-5432")}`).data).toBe("personal");
  expect(dataOf(small, "대외비 자료 정리").data).toBe("company");
  expect(dataOf(file("src/a.ts", "id 900101-5234567")).data).toBe("personal");
  receipt("CLEAR");
  const w = world(ok("CLEAR"), file("setups/vault-read/a.ts", "x"));
  const r = await w.review();
  expect(flag(w.calls.find((c) => c.argv[0] === "fake-agy")!.argv, "--data")).toBe("company");
  expect(r.lines.at(-1)).toContain('data=company data_why="path part vault"');
});

test("mail addresses count on added lines only, never scp-style git hosts, package@version specs or lockfiles", () => {
  expect(dataOf(file("src/a.ts", "send to kim@corp-mail.co.kr")).why).toBe("an added line holds a mail address");
  expect(dataOf(file("src/a.ts", "send to kim@corp-mail.co.kr", "-")).data).toBe("public");
  expect(dataOf(file("src/a.ts", "send to kim@corp-mail.co.kr", " ")).data).toBe("public");
  expect(dataOf(file("src/a.ts", 'url = "git@github.com:orientpine/x.git"')).data).toBe("public");
  expect(dataOf(file("src/a.ts", "ssh deploy@build.example.org:/srv/app")).data).toBe("public");
  expect(dataOf(file("package.json", '"dep": "@scope/pkg@1.2.3", "b": "left-pad@^1.3.0"')).data).toBe("public");
  expect(dataOf(file("src/a.ts", "user@localhost.localdomain")).data).toBe("public");
  expect(dataOf(file("bun.lock", '"x": ["x@1.0.0", "", {}, "sha512-AAA"], "author": "kim@corp-mail.co.kr"')).data).toBe("public");
  expect(dataOf(file("web/yarn.lock", "resolved kim@corp-mail.co.kr")).data).toBe("public");
  // a number is personal wherever it is, lockfiles aside
  expect(dataOf(file("src/a.ts", "call 010-1234-5678", " ")).data).toBe("personal");
});

test("weight: a small diff is light (Hydrogen), a larger one normal (Neon)", () => {
  const lines = (n: number, line = (i: number) => `+l${i}`): string => `diff --git a/a b/a\n--- a/a\n+++ b/a\n${Array.from({ length: n }, (_, i) => line(i)).join("\n")}\n`;
  expect(weightOf(lines(LIGHT_MAX_CHANGED_LINES))).toBe("light");
  expect(weightOf(lines(LIGHT_MAX_CHANGED_LINES + 1))).toBe("normal");
  // removed SQL comments ("--- x" in the diff) are changed lines, not file headers
  expect(weightOf(lines(LIGHT_MAX_CHANGED_LINES + 1, (i) => `--- note ${i}`))).toBe("normal");
});
