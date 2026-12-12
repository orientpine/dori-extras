import { expect, test } from "bun:test";
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { compactionScan, sessionFile } from "../src/session-transcript.ts";
import { withState } from "./fakes.ts";

test("the compaction scanner only counts full records as they are appended", () => {
  const state = withState();
  try {
    const id = "abcdefab-0000-0000-0000-000000000000";
    const file = join(state.dir, `2026-10-11T10-00-00-000Z_${id}.jsonl`);
    writeFileSync(file, JSON.stringify({ type: "message", text: '{"type":"compaction"}' }) + '\n{"type":"compaction","id":"1"}\n');
    expect(sessionFile(state.dir, id)).toBe(file);
    expect(compactionScan(file).count).toBe(1);
    appendFileSync(file, '{"type":"compaction","id":"2"}\n{"type":"compac');
    expect(compactionScan(file).count).toBe(2);
    appendFileSync(file, 'tion","id":"3"}\n');
    expect(compactionScan(file).count).toBe(3);
  } finally {
    state.done();
  }
});
