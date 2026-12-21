// Upstream test/memory.test.ts from https://github.com/sisyphuslabs/dori-superagent/pull/354 (commit 6fe0eca), unchanged.
import { expect, test } from "bun:test";
import { Memory } from "../src/memory-store.ts";
import { digest, search } from "../src/memory-evidence.ts";
import { Worklog } from "../src/worklog.ts";
import { withState } from "./fakes.ts";

const quote = { key: "quote", base: 0, note: "100" };
function publish(store: Memory, ...changes: unknown[]) {
  const { id } = store.stage(JSON.stringify(changes), "reply");
  store.claim(id, "reply");
  store.acknowledge(id, "42");
  expect(store.settle(id).state).toBe("committed");
}

test("a concurrent change to a transitive input rejects the whole delivery batch", () => {
  const state = withState();
  const open = () => new Memory(state.dir, "discord", "1", "2");
  const m = open(),
    other = open();
  try {
    const total = { key: "total", base: 0, note: "100", inputs: [{ key: "quote", revision: 1 }] };
    publish(m, total, quote);
    const batch = JSON.stringify([
      { key: "invoice", base: 0, note: "100", inputs: [{ key: "total", revision: 1 }] },
      { key: "reminder", base: 0, note: "today" },
    ]);
    const { id } = m.stage(batch, "reply");
    const pending = m.stage(batch, "reply");
    m.claim(id, "reply");
    expect(() => other.claim(id, "reply")).toThrow();
    publish(other, { ...quote, base: 1, note: "135" });
    expect(() => m.claim(pending.id, "reply")).toThrow("stale");
    expect(m.discard(pending.id).state).toBe("discarded");
    m.acknowledge(id, "43");
    expect(m.settle(id)).toMatchObject({ state: "conflict", reason: "changed", receipt: "43" });
    expect(other.read("invoice")).toMatchObject({ status: "missing" });
    expect(other.read("reminder")).toMatchObject({ status: "missing" });
    expect(other.read("total")).toMatchObject({ evidence: { status: "changed" } });
    expect(other.read("quote", 1)).toMatchObject({ page: { note: "100" } });
    publish(m, { key: "quote", base: 2, note: null });
    expect(other.read("quote", 1)).toMatchObject({ status: "missing" });
    expect(other.read("total")).toMatchObject({ evidence: { status: "incomplete" } });
    expect(() => m.stage(JSON.stringify([quote]), "reply")).toThrow();
  } finally {
    m.close();
    other.close();
    state.done();
  }
});

test("a receipt survives restart and can settle exactly once in its thread", () => {
  const state = withState();
  const open = (thread = "2") => new Memory(state.dir, "discord", "1", thread);
  let m = open();
  const other = open("3");
  try {
    for (const bad of [{ inputs: null }, { sources: null }, { base: -1 }, { inputs: [{ key: "quote", revision: 1 }] }])
      expect(() => m.stage(JSON.stringify([{ ...quote, ...bad }]), "reply")).toThrow();
    const { id } = m.stage(JSON.stringify([quote]), "reply");
    expect(() => other.claim(id, "reply")).toThrow();
    expect(() => m.claim(id, "wrong")).toThrow();
    m.claim(id, "reply");
    expect(m.settle(id).state).toBe("sending");
    m.acknowledge(id, "42");
    m.close();
    m = open();
    expect(m.settle(id).state).toBe("committed");
    expect(m.settle(id).state).toBe("committed");
    expect(m.history("quote")).toEqual([{ revision: 1, requestId: id }]);
    expect(other.read("")).toEqual([]);
  } finally {
    m.close();
    other.close();
    state.done();
  }
});

test("saved searches detect new matches and exact references detect edits", () => {
  const state = withState();
  const m = new Memory(state.dir, "discord", "1", "");
  try {
    const w = new Worklog(state.dir);
    const item = w.add("Quote", "discord:1", 10);
    const sources = [{ id: item.id, revision: digest(item) }, search(w.read().items, "quote").evidence];
    publish(m, { ...quote, sources });
    w.add("other", "discord:1", 11);
    expect(m.read("quote")).toMatchObject({ evidence: { status: "aligned" } });
    w.add("Quote B", "discord:1", 12);
    expect(m.read("quote")).toMatchObject({ evidence: { changed: ["query:quote"] } });
    w.note(item.id, "updated", 13);
    expect(m.read("quote")).toMatchObject({ evidence: { changed: ["worklog:" + item.id, "query:quote"] } });
    expect(() => m.stage(JSON.stringify([{ ...quote, base: 1 }]), "reply")).toThrow();
  } finally {
    m.close();
    state.done();
  }
});
