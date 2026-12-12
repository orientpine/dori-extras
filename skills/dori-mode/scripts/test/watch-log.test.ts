import { expect, setDefaultTimeout, test } from "bun:test";
import { parseWatchLine } from "../src/watch-log.ts";

setDefaultTimeout(30_000); // load-proof: the tests here start the dori CLI (bun src/cli.ts) as a child process; a loaded host (40-67 on 20 cores) slows them several times over, so this file, not the suite, gets 30 s

test("a watch-log line reads back as time, source, kind, key and detail; a line without a time is no line", () => {
  expect(parseWatchLine("2026-10-11T09:00:00.000Z freshness NUDGED demo 16 min silent")).toEqual({ at: "2026-10-11T09:00:00.000Z", source: "freshness", kind: "NUDGED", key: "demo", detail: "16 min silent" });
  expect(parseWatchLine("2026-10-11T09:00:00Z dori-lanes LANE_WATCH_READY")).toEqual({ at: "2026-10-11T09:00:00Z", source: "dori-lanes", kind: "LANE_WATCH_READY", key: "", detail: "" });
  expect(parseWatchLine("WARN something broke")).toBeUndefined();
});
