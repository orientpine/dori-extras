import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { UpdateService } from "../src/config-types.ts";
import type { Runner } from "../src/run.ts";
import { restartTerminal } from "../src/update-terminal.ts";
import { withState } from "./fakes.ts";

let state: ReturnType<typeof withState>;
let clone: string;
beforeEach(() => { state = withState(); clone = join(state.dir, "clone"); mkdirSync(join(clone, "src"), { recursive: true }); });
afterEach(() => state.done());
const duty: UpdateService = { unit: "", terminal: "dori.role=duty-loop", paths: ["src/"], log: "", ready: "" };

// restartTerminal on its own, against a scripted hc: ls answers `terminals`, get answers the front of the moment,
// interrupt and send move it only when told to.
const scripted = (terminals: string[], fronts: { pid: number; argv: string[]; cwd?: string }[], moves = { stop: true, start: true }) => {
  let at = 0;
  const runner: Runner = async (argv) => {
    const verb = argv[2];
    const reply = (value: unknown) => ({ code: 0, out: JSON.stringify(value), err: "" });
    if (verb === "ls") return reply({ terminals: terminals.map((address) => ({ address, state: "live" })) });
    if (verb === "interrupt" && moves.stop) at = Math.min(at + 1, fronts.length - 1);
    if (verb === "send" && moves.start) at = Math.min(at + 1, fronts.length - 1);
    return reply({ address: terminals[0], foreground: fronts[at] });
  };
  let time = 0;
  return { run: runner, clock: { now: () => time, sleep: async (ms: number) => { time += ms; } }, timeoutSec: 1, repo: clone };
};
const loopAt = (pid: number, cwd = "/elsewhere") => ({ pid, argv: ["bun", `${clone}/src/cli.ts`, "loop"], cwd });

test("a terminal restart refuses no terminal, two terminals and a bare shell, and says which", async () => {
  // When
  const none = await restartTerminal(scripted([], [loopAt(1)]), duty);
  const two = await restartTerminal(scripted(["t1", "t2"], [loopAt(1)]), duty);
  const shell = await restartTerminal(scripted(["t1"], [{ pid: 1, argv: ["bash"] }]), duty);
  // Then
  expect(none).toBe("terminal dori.role=duty-loop: 0 live terminals carry this label");
  expect(two).toBe("terminal dori.role=duty-loop: 2 live terminals carry this label");
  expect(shell).toBe("terminal t1 (dori.role=duty-loop): nothing runs in front of its shell");
});

test("a terminal restart times out on a program that will not stop, and on one that does not come back", async () => {
  // When
  const stuck = await restartTerminal(scripted(["t1"], [loopAt(1), { pid: 2, argv: ["bash"] }, loopAt(3)], { stop: false, start: true }), duty);
  const gone = await restartTerminal(scripted(["t1"], [loopAt(1), { pid: 2, argv: ["bash"] }], { stop: true, start: false }), duty);
  // Then
  expect(stuck).toBe("terminal t1 (dori.role=duty-loop): still running after 1s");
  expect(gone).toBe("terminal t1 (dori.role=duty-loop): not running again after 1s");
});

test("a loop started with a path relative to a cwd inside the clone is the clone's own and is restarted", async () => {
  // Given
  const relative = (pid: number) => ({ pid, argv: ["bun", "src/cli.ts", "duty"], cwd: clone });
  // When
  const why = await restartTerminal(scripted(["t1"], [relative(1), { pid: 2, argv: ["bash"] }, relative(3)]), duty);
  // Then
  expect(why).toBeUndefined();
});

test("a program whose only path into the clone is an option value is no loop of the clone and is left alone", async () => {
  // When
  const why = await restartTerminal(scripted(["t1"], [{ pid: 1, argv: ["omo", "--log-dir", `${clone}/logs`] }]), duty);
  // Then
  expect(why).toBe(`terminal t1 (dori.role=duty-loop) runs omo, not code from ${clone}; left alone`);
});

test("a program that took the loop's place in front is not typed into: only the shell back in front takes the argv", async () => {
  // When
  const why = await restartTerminal(scripted(["t1"], [loopAt(1), { pid: 2, argv: ["node", "respawn.js"] }], { stop: true, start: true }), duty);
  // Then
  expect(why).toBe("terminal t1 (dori.role=duty-loop): still running after 1s");
});
