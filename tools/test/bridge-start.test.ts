import { expect, onTestFinished, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLanesFromEnv } from "../src/bridge/start.ts";

function home(lanes: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "dt-lanes-"));
  onTestFinished(() => rmSync(dir, { force: true, recursive: true }));
  mkdirSync(join(dir, "lanes"));
  for (const [name, text] of Object.entries(lanes)) writeFileSync(join(dir, "lanes", name), text);
  return dir;
}

test("open lanes are the working, waiting, ready and paused records; done, lost and unreadable ones are not", () => {
  const lane = (key: string, status: string) => JSON.stringify({ key, status });
  const dir = home({
    "a.json": lane("fix-a-12090100", "working"), "b.json": lane("fix-b-12090100", "waiting"),
    "c.json": lane("fix-c-12090100", "ready"), "d.json": lane("fix-d-12090100", "paused"),
    "e.json": lane("fix-e-12090100", "done"), "f.json": lane("fix-f-12090100", "lost"),
    "g.json": "{not json", "notes.txt": lane("fix-h-12090100", "working"),
  });

  expect([...openLanesFromEnv({ DORI_HOME: dir })()].sort())
    .toEqual(["fix-a-12090100", "fix-b-12090100", "fix-c-12090100", "fix-d-12090100"]);
});

test("without DORI_HOME the lane count fails live and is empty only in shadow mode", () => {
  expect(() => openLanesFromEnv({})()).toThrow("DORI_HOME");
  expect(openLanesFromEnv({ DORI_TOOLS_SHADOW: "/dev/null" })()).toEqual([]);
});
