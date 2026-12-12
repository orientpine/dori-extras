import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hcType } from "../src/hc-pane.ts";
import { submitToPane } from "../src/panes.ts";
import type { Runner } from "../src/run.ts";
import { FakeHc, terminal } from "./fake-hc.ts";
import { depsFor, fakeClock, newWorld, sent, type World } from "./fakes.ts";

// 2026-12-07 hc:t6w: the lane had read aoe.ts, so the regex line itself sat high on its screen over omo's idle input box,
// and every dori type and dori pause into it was PANE_BLOCKED. omo 5.1.100 draws an open question in place of that box,
// between its last two borders (real capture: ~/.soodori/qa/question-guard-false-block/real-question-screen.txt).
const BORDER = "─".repeat(60);
const QUOTED = [" read aoe.ts", " const QUESTION_MARK = /Ask user ·|\\(\\d+\\/\\d+ answered\\)/;", " Submit (0/1 answered) - Enter advances", BORDER, "❯ ", BORDER, " ~/repo • 32K/1M"].join("\n");
const ASKING = [" Ask user · 30m", BORDER, " Ask user · 30m", " → Choice    Submit", " pick A or B?", " → 1. A", "   2. B", " Submit (0/1 answered) - Enter advances", " ↑↓ move  1-9 select", "", BORDER, " ~/repo • 32K/1M", " waiting_human · question"].join("\n");
// the same screens over a running turn (its mark sits on the box's top border) and on a wide pane whose side panel follows
// each border (review 1 of #581; the layouts test/submit.test.ts draws)
const running = (screen: string): string => screen.replace(`${BORDER}\n❯`, `── • Working (2s • esc to interrupt) ${BORDER}\n❯`);
const paneled = (screen: string): string => screen.split("\n").map((l) => (l === BORDER ? `${BORDER}FILES  3 changed` : l)).join("\n");

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "question-open-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const runnerOf = (fake: FakeHc): Runner => async (argv) => {
  if (argv[0] !== "hc") return { code: 1, out: "", err: "not here" };
  const r = await fake.exec("hc", argv.slice(1));
  return { code: r.code, out: r.stdout.trim(), err: r.stderr.trim() };
};

test("on hc, question words in the conversation above omo's input box block nothing, idle, running or beside a side panel; a question drawn in the box still does", async () => {
  const fake = new FakeHc({ t1: terminal({ screen: QUOTED }), t2: terminal({ screen: running(QUOTED) }), t3: terminal({ screen: paneled(QUOTED) }), t4: terminal({ screen: ASKING }), t5: terminal({ screen: paneled(ASKING) }) });
  for (const id of ["t1", "t2", "t3"]) expect(await hcType(runnerOf(fake), `hc:${id}`, "[LEAD] hi")).toBeUndefined();
  for (const id of ["t4", "t5"]) expect(await hcType(runnerOf(fake), `hc:${id}`, "[LEAD] hi")).toStartWith(`PANE_BLOCKED: a question is open in hc:${id}`);
  expect(fake.sent.map((s) => s.id)).toEqual(["t1", "t2", "t3"]);
});

test("on herdr, question words in the conversation above omo's idle input box block nothing; a question drawn in the box still does", async () => {
  const world: World = newWorld();
  const deps = depsFor(world, fakeClock(0), dir, { backend: "herdr" });
  world.screens = { "w1:p1": QUOTED, "w1:p2": ASKING };
  const asked = await submitToPane(deps.run, deps.clock, deps.config, "w1:p2", "[LEAD] hi");
  expect((asked as { reason: string }).reason).toStartWith("PANE_BLOCKED: a question is open in w1:p2");
  expect(sent(world)).toEqual([]);
  const quoted = await submitToPane(deps.run, deps.clock, deps.config, "w1:p1", "[LEAD] hi");
  expect((quoted as { reason?: string }).reason ?? "").not.toStartWith("PANE_BLOCKED");
  expect(sent(world).length).toBeGreaterThan(0);
});
