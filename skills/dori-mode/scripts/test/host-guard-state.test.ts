import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { defaultConfig } from "../src/config.ts";
import { type GuardDeps, guardPass, readGuardState } from "../src/host-guard.ts";
import { withState } from "./fakes.ts";

// The guard keeps what it printed in <stateDir>/guard.json, so a restarted guard or a one-shot dori guard beside the
// dori-lanes loop does not print one alert again (and the hc pass keeps its count of a stuck core there).
const t = defaultConfig("/home/test").guard;
const sample = (diskFreeGb: number) => ({ load1: 1, memFreePct: 50, diskFreeGb, swapFreeGb: 2, panes: 3 });
const alerts = (lines: readonly string[]): string[] => lines.filter((l) => l.startsWith("HOST_GUARD ALERT"));

let state: ReturnType<typeof withState>;
beforeEach(() => (state = withState()));
afterEach(() => {
  chmodSync(state.dir, 0o700);
  state.done();
});

test("a state file that could not be written is written on a later pass even when nothing changed, so a restart does not print the alert again", async () => {
  const dir = join(state.dir, "ro");
  mkdirSync(dir);
  const deps: GuardDeps = { statePath: join(dir, "guard.json") };
  const st = readGuardState(deps.statePath);
  chmodSync(dir, 0o500);
  const first = await guardPass(sample(10), t, st, deps);
  expect(alerts(first)).toHaveLength(1);
  expect(first.some((l) => l.startsWith(`HOST_GUARD STATE_FAIL ${deps.statePath}`))).toBe(true);
  chmodSync(dir, 0o700);
  // the same alert, nothing new: the file is written now
  expect(alerts(await guardPass(sample(10), t, st, deps))).toEqual([]);
  expect(readGuardState(deps.statePath)).toEqual({ alerting: true, kinds: ["disk"] });
  // a restarted guard reads it and does not print the same alert again
  expect(alerts(await guardPass(sample(10), t, readGuardState(deps.statePath), deps))).toEqual([]);
});

test("a second guard process with stale memory does not print an alert the first one printed", async () => {
  const deps: GuardDeps = { statePath: join(state.dir, "guard.json") };
  // the dori-lanes loop and a one-shot dori guard, each with its own memory, one state file
  expect(alerts(await guardPass(sample(10), t, { alerting: false }, deps))).toHaveLength(1);
  expect(alerts(await guardPass(sample(10), t, { alerting: false }, deps))).toEqual([]);
});

test("dori guard prints its alert on a host without the flock program (macOS) and writes no inbox row", async () => {
  // Given: a PATH with every program of this host but flock(1), a memory floor every host is under
  const bin = join(state.dir, "bin");
  mkdirSync(bin);
  // by name, not existsSync: a dangling link of the host (/usr/bin/grub-ntldr-img on GitHub's runner) would be linked twice
  const linked = new Set(["flock"]);
  for (const d of ["/usr/local/bin", "/usr/bin", "/bin"]) if (existsSync(d)) for (const n of readdirSync(d)) if (!linked.has(n)) {
    linked.add(n);
    symlinkSync(join(d, n), join(bin, n));
  }
  const config = join(state.dir, "config.json");
  writeFileSync(config, JSON.stringify({ stateDir: join(state.dir, "state"), guard: { memFreeMinPct: 101, diskFreeMinGb: 0, panesMax: 0 } }));
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("DORI_"))), PATH: bin, DORI_CONFIG: config, DORI_ENV_FILE: join(state.dir, "none.env") };
  // When
  const p = Bun.spawn([process.execPath, join(import.meta.dir, "../src/cli.ts"), "guard"], { env, stdout: "pipe", stderr: "pipe" });
  const [code, out] = [await p.exited, await new Response(p.stdout).text()];
  // Then
  expect(code).toBe(0);
  expect(out).toContain("HOST_GUARD ALERT memory free");
  expect(existsSync(join(state.dir, "state", "discord", "inbox.jsonl"))).toBe(false);
});
