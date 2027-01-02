import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { defaultConfig } from "../src/config.ts";
import { readReceipt, reviewPr } from "../src/merge-gate.ts";
import { run } from "../src/run.ts";
import { A, cleanup, DIR, deps, PR, world } from "./merge-gate-world.ts";

// dori review with its default reviewer argv, against an omo that is a real process.
const dirs: string[] = [];
afterEach(() => {
  cleanup();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

// With --no-extensions the standalone omo does not load its own plugin, so the plugin's flags are unknown options; an omo
// installed from npm still loads it (a call can then hang) unless the flag or OMO_SENPI_DISABLED=1 turns it off.
const REFUSES = `for a in "$@"; do case "$a" in --omo-senpi-*) echo "Error: Unknown option: $a" >&2; exit 1;; esac; done`;
const LOADS = `[ "$OMO_SENPI_DISABLED" = 1 ] || { echo extension_handler_stalled >&2; exit 1; }`;

const reviewWith = (omo: string) => {
  const dir = mkdtempSync(join(tmpdir(), "reviewer-omo-"));
  dirs.push(dir);
  const bin = join(dir, "omo");
  writeFileSync(bin, `#!/bin/sh\n${omo}\n`);
  chmodSync(bin, 0o755);
  const d = deps(world());
  const [, ...args] = defaultConfig(dir).explore.challengeCommand;
  const config = { ...d.config, explore: { ...d.config.explore, challengeCommand: [bin, ...args] } };
  return { dir, d: { ...d, config, run: ((argv, opts) => (argv[0] === bin ? run(argv, { ...opts, cwd: dir }) : d.run(argv, opts))) as typeof run } };
};

test.if(process.platform !== "win32")("the default reviewer call is taken by an omo that refuses its plugin's flags, with the plugin off for one that still loads it", async () => {
  const { dir, d } = reviewWith(`${REFUSES}\n${LOADS}\nprintf '%s\\n' "$@" > args\necho "VERDICT: CLEAR"`);
  expect((await reviewPr(d, PR, { dir: DIR })).at(-1)).toMatch(/^REVIEW acme\/app#7 head=a+ verdict=CLEAR/);
  expect((await readReceipt(d.config.stateDir, PR, A, "review"))?.verdict).toBe("CLEAR");
  const args = readFileSync(join(dir, "args"), "utf8").split("\n");
  expect(args).toEqual(expect.arrayContaining(["--no-session", "--tools", "read,grep,find,ls", "--no-extensions"]));
});

test.if(process.platform !== "win32")("an omo that refuses the reviewer call still leaves no review receipt", async () => {
  const { d } = reviewWith(`echo "Error: Unknown option: $2" >&2; exit 1`);
  await expect(reviewPr(d, PR, { dir: DIR })).rejects.toThrow(/^REVIEW_FAILED acme\/app#7: .*Unknown option/);
  expect(await readReceipt(d.config.stateDir, PR, A, "review")).toBeUndefined();
});
