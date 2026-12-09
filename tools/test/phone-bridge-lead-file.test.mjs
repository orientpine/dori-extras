import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "bun:test";
import { readLeadFile, writeLeadFile } from "../phone-bridge/lead-file.mjs";

let dir;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "lead-file-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("a small regular file the lead left is read", () => {
  writeFileSync(join(dir, "call-know.md"), "updated: 2026-12-09T20:00:00Z\n일정 없음\n");
  assert.equal(readLeadFile(join(dir, "call-know.md"), 1024), "updated: 2026-12-09T20:00:00Z\n일정 없음\n");
});

test("a link to the bridge's own files is not followed, for reading or for writing", () => {
  const own = join(dir, "own.env");
  writeFileSync(own, "bridge only\n");
  symlinkSync(own, join(dir, "call-know.md"));
  symlinkSync(own, join(dir, "rec-left"));
  assert.throws(() => readLeadFile(join(dir, "call-know.md"), 1024));
  assert.throws(() => writeLeadFile(join(dir, "rec-left"), "0\n"));
  assert.equal(readFileSync(own, "utf8"), "bridge only\n");
});

test("a FIFO is refused at once instead of blocking", () => {
  const fifo = join(dir, "say-once.txt");
  execFileSync("mkfifo", [fifo]);
  assert.throws(() => readLeadFile(fifo, 64));
  assert.throws(() => writeLeadFile(fifo, "0\n"));
});

test("a device is not taken for a file", () => {
  assert.throws(() => readLeadFile("/dev/null", 64));
});

test("a file over the cap is refused, and rec-left is counted down in place", () => {
  writeFileSync(join(dir, "oneshot.json"), "x".repeat(65));
  assert.throws(() => readLeadFile(join(dir, "oneshot.json"), 64));
  assert.throws(() => readLeadFile(join(dir, "oneshot.json"))); // no cap given
  const left = join(dir, "rec-left");
  writeFileSync(left, "12\n");
  writeLeadFile(left, "3\n");
  assert.equal(readFileSync(left, "utf8"), "3\n");
});
