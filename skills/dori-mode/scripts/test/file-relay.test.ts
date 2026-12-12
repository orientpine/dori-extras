import { expect, test } from "bun:test";
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { home, inbox, kst, mode, put, relayLog, root, run, serve, sha, useRelayRig } from "./file-relay-rig.ts";

useRelayRig();

test("a file in to-<dori> reaches the other's inbox/from-<me>, wakes its lead once and moves to sent", async () => {
  expect((await serve(1)).code).toBe(0);
  expect(mode(home("mo", "outbox", "to-yoodori"))).toBe(0o700);
  expect(existsSync(home("mo", "outbox", "to-moodori"))).toBe(false);
  const body = `SECRET-MARKER-7731 ${"x".repeat(5000)}`;
  put(home("mo", "outbox", "to-yoodori", "deck", "a b.pdf"), body);

  expect((await serve(1)).code).toBe(0); // seen once: not yet steady
  expect(existsSync(home("yo", "inbox", "from-moodori"))).toBe(false);

  expect((await serve(2)).code).toBe(0);
  const got = home("yo", "inbox", "from-moodori", "deck", "a b.pdf");
  expect(sha(readFileSync(got))).toBe(sha(body));
  expect(mode(got)).toBe(0o600);
  expect(mode(home("yo", "inbox", "from-moodori"))).toBe(0o700);
  expect(mode(home("yo", "inbox", "from-moodori", "deck"))).toBe(0o700);
  expect(readdirSync(home("mo", "outbox", "to-yoodori", "deck"))).toEqual([]);
  expect(readFileSync(home("mo", "outbox", "sent", kst(), "to-yoodori", "deck", "a b.pdf"), "utf8")).toBe(body);

  const rows = inbox("yo");
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ kind: "file-delivered", from: "moodori", to: "yoodori", path: "from-moodori/deck/a b.pdf", bytes: body.length, sha256: sha(body), replaced: false });
  const ok = relayLog().filter((r) => r.result === "ok");
  expect(ok).toHaveLength(1);
  expect(ok[0]).toMatchObject({ mode: "auto", from: "mo", to: "yo", sha256: sha(body), woke: true, sent_as: `sent/${kst()}/to-yoodori/deck/a b.pdf` });
  for (const f of [home("yo", ".yo", "inbox.jsonl"), join(root, "state", "relay.log")]) expect(readFileSync(f, "utf8")).not.toContain("SECRET-MARKER");

  expect((await serve(2)).code).toBe(0); // nothing is sent twice
  expect(inbox("yo")).toHaveLength(1);
  expect(inbox("za")).toHaveLength(0);
});

test("a file in a polish-<name> folder wakes the receiver as a polish request with the return folder; any other folder keeps the plain line", async () => {
  await serve(1);
  put(home("mo", "outbox", "to-zzangdori", "polish-notice", "original.md"), "지킬 것: 숫자 그대로\n마감 18:00 KST\n\n본문");
  put(home("mo", "outbox", "to-zzangdori", "deck", "polish-notes.md"), "not a polish folder");
  put(home("za", "outbox", "to-moodori", "polish-notice", "polished.md"), "윤문본");
  await serve(2);

  const [ask, plain] = [...inbox("za")].sort((a, b) => a.path.localeCompare(b.path)).reverse();
  expect(ask).toMatchObject({ kind: "file-delivered", from: "moodori", path: "from-moodori/polish-notice/original.md", polish: "polish-notice" });
  expect(ask.content).toStartWith("moodori가 윤문 polish-notice 파일을 보냈어: ~/inbox/from-moodori/polish-notice/original.md");
  expect(ask.content).toContain("윤문 부탁이면 윤문해서 ~/outbox/to-moodori/polish-notice/ 로 돌려주고");
  expect(plain).toMatchObject({ path: "from-moodori/deck/polish-notes.md" });
  expect(plain.polish).toBeUndefined();
  expect(plain.content).toStartWith("moodori가 파일을 보냈어: ");
  expect(plain.content).not.toContain("윤문");

  const back = inbox("mo");
  expect(back).toHaveLength(1);
  expect(back[0]).toMatchObject({ from: "zzangdori", path: "from-zzangdori/polish-notice/polished.md", polish: "polish-notice" });
  expect(back[0].content).toContain("~/outbox/to-zzangdori/polish-notice/");
});

test("the subfolder a sent or set-aside file came from stays, so the next file can be copied into it", async () => {
  await serve(1);
  const dir = home("mo", "outbox", "to-yoodori", "nst", "case6");
  put(join(dir, "6.pdf"), "six");
  await serve(2);
  expect(readFileSync(home("yo", "inbox", "from-moodori", "nst", "case6", "6.pdf"), "utf8")).toBe("six");
  expect(readdirSync(dir)).toEqual([]);

  writeFileSync(join(dir, "7.pdf"), "seven", { mode: 0o600 }); // no mkdir: the folder the owner's Dori used before is still there
  symlinkSync("/etc/passwd", join(dir, "7-link"));
  await serve(2);
  expect(readFileSync(home("yo", "inbox", "from-moodori", "nst", "case6", "7.pdf"), "utf8")).toBe("seven");
  expect(readdirSync(dir)).toEqual([]);
  expect(existsSync(home("mo", "outbox", "to-yoodori", ".failed", "nst", "case6", "7-link.why"))).toBe(true);
});

test("a symlink, a hard link, a fifo and a file over the cap are set aside in .failed with the reason, never delivered", async () => {
  await serve(1);
  const to = home("mo", "outbox", "to-zzangdori");
  symlinkSync("/etc/passwd", join(to, "link"));
  put(join(to, "h1"), "hard");
  linkSync(join(to, "h1"), home("mo", "outbox", "h2"));
  expect((await Bun.spawn(["mkfifo", join(to, "pipe")]).exited)).toBe(0);
  put(join(to, "big.bin"), "y".repeat(64));

  expect((await serve(2, { DORI_FILE_RELAY_MAX_BYTES: "32" })).code).toBe(0);
  expect(existsSync(home("za", "inbox"))).toBe(false);
  expect(inbox("za")).toHaveLength(0);
  const why = (n: string) => JSON.parse(readFileSync(join(to, ".failed", `${n}.why`), "utf8")).reason;
  expect(why("link")).toBe("symlink");
  expect(why("h1")).toBe("hard-link");
  expect(why("pipe")).toBe("not-a-regular-file");
  expect(why("big.bin")).toBe("too-large");
  expect(readdirSync(to)).toEqual([".failed"]);
  expect(relayLog().filter((r) => r.result === "failed").map((r) => r.failed_as).sort()).toEqual([".failed/big.bin", ".failed/h1", ".failed/link", ".failed/pipe"]);
  mkdirSync(join(to, "sub", "deep"), { recursive: true });
  symlinkSync("/etc/passwd", join(to, "sub", "deep", "link2"));
  await serve(1);
  expect(relayLog().at(-1)).toMatchObject({ result: "failed", reason: "symlink", failed_as: ".failed/sub/deep/link2" });
  expect(existsSync(join(to, ".failed", "sub", "deep", "link2.why"))).toBe(true);
});

test("a file still open for writing, and a .part name, wait until the writer is done", async () => {
  await serve(1);
  const path = home("mo", "outbox", "to-yoodori", "rec.wav");
  put(home("mo", "outbox", "to-yoodori", "half.pdf.part"), "partial");
  const w = Bun.spawn(["/usr/bin/python3", "-c", "import sys; f = open(sys.argv[1], 'a'); f.write('one'); f.flush(); print('READY', flush=True); sys.stdin.read(); f.write('two'); f.close()", path], { stdin: "pipe", stdout: "pipe" });
  const reader = w.stdout.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toContain("READY");

  await serve(3);
  expect(existsSync(home("yo", "inbox", "from-moodori", "rec.wav"))).toBe(false);

  w.stdin.end();
  expect(await w.exited).toBe(0);
  await serve(2);
  expect(readFileSync(home("yo", "inbox", "from-moodori", "rec.wav"), "utf8")).toBe("onetwo");
  expect(existsSync(home("yo", "inbox", "from-moodori", "half.pdf.part"))).toBe(false);
  expect(existsSync(home("mo", "outbox", "to-yoodori", "half.pdf.part"))).toBe(true);
});

test("the same name sent again replaces the receiver's copy and says so", async () => {
  await serve(1);
  const path = home("za", "outbox", "to-moodori", "brief.md");
  put(path, "v1");
  await serve(2);
  put(path, "v2 longer");
  await serve(2);
  expect(readFileSync(home("mo", "inbox", "from-zzangdori", "brief.md"), "utf8")).toBe("v2 longer");
  expect(inbox("mo").map((r) => [r.sha256, r.replaced])).toEqual([[sha("v1"), false], [sha("v2 longer"), true]]);
  const sent = readdirSync(home("za", "outbox", "sent", kst(), "to-moodori"));
  expect(sent).toHaveLength(2);
  expect(sent).toContain("brief.md");
});

test("by hand, one file still goes outbox to inbox and an existing dest still needs --replace", async () => {
  put(home("mo", "outbox", "deck.pdf"), "deck");
  const a = await run(["mo", "deck.pdf", "yo", "axmvp/"]);
  expect(a.code).toBe(0);
  expect(a.out).toBe(`RELAYED yo:${home("yo", "inbox", "axmvp", "deck.pdf")} bytes=4 sha256=${sha("deck")}\n`);
  expect(await run(["mo", "deck.pdf", "yo", "axmvp/"])).toMatchObject({ code: 3, out: "RELAY_REFUSED dest-exists\n" });
  expect((await run(["--replace", "mo", "deck.pdf", "yo", "axmvp/"])).code).toBe(0);
  expect(await run(["mo", "../yo/inbox/axmvp/deck.pdf", "za"])).toMatchObject({ code: 3, out: "RELAY_REFUSED path-escape\n" });
  expect(relayLog().map((r) => r.result)).toEqual(["ok", "refused", "ok", "refused"]);
});
