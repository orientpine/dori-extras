import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const worker = join(import.meta.dir, "gate-answer-handoff.mjs");
const card = { id: "QG42", answer: "private fixture answer" };
let cwd, state;
beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "gate-handoff-"));
  state = join(cwd, "state");
  mkdirSync(state);
  mkdirSync(join(cwd, "src/inbox"), { recursive: true });
  writeFileSync(join(cwd, "src/inbox/contract.ts"), `
    import { appendFileSync } from "node:fs";
    export const handoffFromEnv = () => (answer, source) => {
      appendFileSync("calls", JSON.stringify([answer, source]) + "\\n");
      if (process.env.RESULT === "throw") throw Error(answer);
      if (process.env.RESULT === "exit3") throw Error("send lead exited 3: HELD lead");
      return process.env.RESULT;
    };`);
});
afterEach(() => rmSync(cwd, { recursive: true, force: true }));

async function invoke(payload, result = "DELIVERED", root = state) {
  const child = Bun.spawn([process.execPath, worker], {
    cwd, env: { PATH: process.env.PATH, ...(root && { DORI_TOOLS_STATE: root }), RESULT: result },
    stdin: new Blob([JSON.stringify(payload)]), stdout: "pipe", stderr: "pipe",
  });
  return Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
}
const ok = [0, "OK\n", ""], failed = [1, "FAILED\n", ""];

test("an unused gate ID becomes used; a collision cannot replace or hand off the answer twice", async () => {
  const check = { check_qid: card.id };
  expect(await invoke(check)).toEqual(ok);
  expect(await invoke(card)).toEqual(ok);
  expect(await invoke(check)).toEqual([0, "USED\n", ""]);
  expect(await invoke({ ...card, answer: "second private answer" })).toEqual(failed);
  expect(JSON.parse(readFileSync(join(state, "fork-answers/QG42.json"), "utf8"))).toEqual(card);
  expect(readFileSync(join(cwd, "calls"), "utf8").trim()).toBe(JSON.stringify([card.answer, "discord"]));
});

test("missing state fails closed for both operations", async () => {
  for (const root of [null, join(cwd, "absent")]) {
    for (const payload of [{ check_qid: card.id }, card]) expect(await invoke(payload, "QUEUED", root)).toEqual(failed);
  }
});

test("any other failure is private after the exclusive write", async () => {
  expect(await invoke(card, "throw")).toEqual(failed);
  expect(await invoke({ check_qid: card.id })).toEqual([0, "USED\n", ""]);
});

test.each(["HELD", "exit3"])("%s (the send may have reached the pane, never sent again) counts as handed over", async (result) => {
  expect(await invoke(card, result)).toEqual(ok);
  expect(await invoke({ check_qid: card.id })).toEqual([0, "USED\n", ""]);
});
