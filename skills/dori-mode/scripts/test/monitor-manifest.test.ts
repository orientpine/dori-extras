import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { liveMonitors } from "../src/monitor-manifest.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "handover-ended-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const entry = (e: Record<string, unknown>) => ({ persistent: true, suspended: false, expiresAt: null, ...e }) as never;

test("a path watch has ended when its file is there or its folder is gone", () => {
  // Given
  const gone = join(dir, "heavy", "ab3.done");
  const there = join(dir, "ci.done");
  const waiting = join(dir, "build", "done");
  const changed = join(dir, "log.txt");
  mkdirSync(join(dir, "build"));
  writeFileSync(there, "");
  writeFileSync(changed, "");
  const old = [
    entry({ description: "lane folder", path: gone, event: "create" }),
    entry({ description: "ci", path: there, event: "create" }),
    entry({ description: "build", path: waiting, event: "create" }),
    entry({ description: "log changes", path: changed, event: "modify" }),
  ];
  // When
  const monitors = liveMonitors(old, 0, () => true, "/home/test");
  // Then
  expect(monitors.map((m) => [m.description, m.ended])).toEqual([
    ["lane folder", `its folder ${join(dir, "heavy")} is gone, so omo cannot watch it`],
    ["ci", `its file ${there} is there already`],
    ["build", undefined],
    ["log changes", undefined],
  ]);
});

test("a command watch is never taken for ended, whatever paths its command names", () => {
  // Given
  writeFileSync(join(dir, "done"), "");
  const old = [entry({ description: "gate", command: `until [ -f ${join(dir, "done")} ]; do sleep 5; done; echo READY`, runtime: { pid: 7 } })];
  // When
  const monitors = liveMonitors(old, 0, () => true, "/home/test");
  // Then
  expect(monitors[0]?.ended).toBeUndefined();
});
