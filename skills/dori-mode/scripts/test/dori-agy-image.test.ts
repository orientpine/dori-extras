import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { acct, ask, calls, fake, finish, run, t, useAgyDirs } from "./fixtures/dori-agy-fake.ts";

// dori-agy image: agy's image subagent makes the picture, the tool moves it into --out (setups/agy/README.md, "Images")
useAgyDirs();

// the smallest files the tool's format check reads: a PNG of a colour type (6 = RGBA, 2 = RGB) and a baseline JPEG
const png = (colorType: number, width = 64, height = 32): Buffer => {
  const b = Buffer.alloc(57);
  b.writeUInt32BE(0x89504e47, 0);
  b.writeUInt32BE(0x0d0a1a0a, 4);
  b.writeUInt32BE(13, 8);
  b.write("IHDR", 12, "latin1");
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  b[24] = 8;
  b[25] = colorType;
  b.write("IDAT", 37, "latin1");
  b.write("IEND", 49, "latin1");
  return b;
};
const jpeg = (width = 1024, height = 576): Buffer => Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0, 17, 8, height >> 8, height & 255, width >> 8, width & 255, 3, ...Array(12).fill(0)]);

const out = (): string => join(t.dir, "out");
const image = (...extra: string[]): string[] => ["image", ...ask(), "--out", out(), ...extra];
const recorded = (prefix: string): string => {
  const [f] = readdirSync(t.fakeDir).filter((n) => n.startsWith(`${prefix}.`) && !existsSync(join(t.fakeDir, n.replace(prefix, "usage"))));
  return readFileSync(join(t.fakeDir, f!), "utf8");
};

test("an image call runs agy in accept-edits with every command, web, download and MCP tool denied, and moves the picture into --out", async () => {
  const pic = png(6);
  const r = await finish(run(fake({ picture: pic }), image("--aspect", "16:9")));
  expect(r.code).toBe(0);
  const argv = recorded("argv").split("\n");
  expect(argv[argv.indexOf("--mode") + 1]).toBe("accept-edits");
  expect(argv).not.toContain("plan");
  expect(argv).toContain("--sandbox");
  expect(JSON.parse(argv[argv.indexOf("--settings") + 1]!).permissions.deny).toEqual(["command(*)", "read_url(*)", "execute_url(*)", "download_url(*)", "mcp(*)"]);
  expect(JSON.parse(recorded("stdin")).message.content).toContain("AspectRatio): 16:9");
  const placed = join(out(), "pic_1.png");
  expect(readFileSync(placed).equals(pic)).toBe(true);
  expect(r.out).toBe(`DORI_AGY_IMAGE ${placed} sha256=${new Bun.CryptoHasher("sha256").update(pic).digest("hex")} bytes=57 format=png size=64x32 alpha=yes\n`);
  expect(r.err).toContain("DORI_AGY_OK images=1 conversation=c-1");
  expect(existsSync(join(acct("home"), ".gemini/antigravity-cli/brain/c-1/pic_1.png"))).toBe(false);
  expect(readdirSync(join(t.state, "image-work"))).toEqual([]);
  const rec = JSON.parse(readFileSync(join(t.state, "calls.jsonl"), "utf8").trim());
  expect([rec.image, rec.images, rec.aspect]).toEqual([true, 1, "16:9"]);
});

test("a picture in the image subagent's folder is found, and a name already in --out is never overwritten", async () => {
  mkdirSync(out());
  writeFileSync(join(out(), "pic_1.png"), "EARLIER");
  const r = await finish(run(fake({ picture: jpeg(), pictureIn: "sub" }), image()));
  expect(r.code).toBe(0);
  expect(readFileSync(join(out(), "pic_1.png"), "utf8")).toBe("EARLIER");
  expect(r.out).toContain(`${join(out(), "pic_1-2.png")} `);
  expect(r.out).toContain("format=jpeg size=1024x576 alpha=no");
});

test("--transparent asks for an alpha background and says so when the picture has none", async () => {
  const r = await finish(run(fake({ picture: png(2) }), image("--transparent")));
  expect(r.code).toBe(0);
  expect(JSON.parse(recorded("stdin")).message.content).toContain("알파 채널");
  expect(r.out).toContain("alpha=no");
  expect(r.err).toContain("DORI_AGY_NO_ALPHA");
});

test("a reference is copied into the empty work folder agy sees; one that is not a picture, or is private, reaches nothing", async () => {
  const ref = join(t.dir, "logo.png");
  writeFileSync(ref, png(6));
  expect((await finish(run(fake({ picture: png(6) }), image("--ref", ref)))).code).toBe(0);
  expect(recorded("ls").trim()).toBe("ref-1.png");
  expect(JSON.parse(recorded("stdin")).message.content).toContain("ref-1.png");
  expect(readdirSync(out())).toEqual(["pic_1.png"]);
  const notPicture = join(t.dir, "notes.txt");
  writeFileSync(notPicture, "plain text");
  expect((await finish(run(fake(), image("--ref", notPicture)))).code).toBe(2);
  mkdirSync(join(t.dir, "private"));
  writeFileSync(join(t.dir, "private/face.png"), png(6));
  expect((await finish(run(fake(), image("--ref", join(t.dir, "private/face.png"))))).code).toBe(9);
  expect(calls()).toBe(1);
});

test("personal and company material is refused as for text until PRIVATE_OK exists; text-only and image-only options do not cross", async () => {
  const bin = fake({ picture: png(6) });
  expect((await finish(run(bin, ["image", ...ask(undefined, "personal"), "--out", out()]))).code).toBe(9);
  expect((await finish(run(bin, ["image", ...ask(undefined, "company"), "--out", out()]))).code).toBe(9);
  for (const args of [image("--task", "polish"), image("--raw"), image("--aspect", "7:3"), ["image", ...ask()], [...ask(), "--out", out()], [...ask(), "--transparent"]])
    expect((await finish(run(bin, args))).code).toBe(2);
  expect(calls()).toBe(0);
  writeFileSync(join(t.state, "PRIVATE_OK"), "");
  expect((await finish(run(bin, ["image", ...ask(undefined, "company"), "--out", out()]))).code).toBe(0);
  expect(calls()).toBe(1);
});

test("no picture: no capacity is an agy error, a used-up quota stops the account, anything else is empty", async () => {
  const capacity = await finish(run(fake({ response: "generate_image failed: HTTP 503 No capacity available for model gemini-nano-banana-3" }), image()));
  expect(capacity.code).toBe(6);
  expect(capacity.err).toContain("kind=capacity");
  expect((await finish(run(fake({ response: "I could not draw it." }), image()))).code).toBe(7);
  expect((await finish(run(fake({ response: "generate_image failed: 429 RESOURCE_EXHAUSTED" }), image()))).code).toBe(8);
  expect(existsSync(acct("QUOTA_STOP"))).toBe(true);
  expect(existsSync(out())).toBe(false);
});
