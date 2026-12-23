import { afterEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { coreReceiptNote } from "../src/core-cli.ts";
import { mergePr } from "../src/merge-gate.ts";
import { A, B, cleanup, deps, merges, PR, world } from "./merge-gate-world.ts";

afterEach(cleanup);

// 2026-12-23: the lead reviewed a PR with the core CLI, and the short dori merge only said to review it again.
test("a PR only the core gate reviewed is refused with the core's own merge command, and nothing is merged", async () => {
  const w = world();
  const d = deps(w);
  const home = d.config.stateDir;
  const core = join(home, "src", "src", "cli.ts");
  mkdirSync(join(home, "receipts"));
  const receipt = (sha: string, verdict: string) => writeFileSync(join(home, "receipts", `acme__app_7@${sha}.json`), JSON.stringify({ pr: PR.id, sha, verdict }));
  const merge = (doriHome?: string) => mergePr(d, PR, { coreNote: (pr, sha) => coreReceiptNote(core, doriHome, pr, sha) });

  receipt(B, "CLEAR");
  await expect(merge()).rejects.toThrow(/in a checkout of that head$/); // another head's receipt says nothing
  receipt(A, "BLOCK");
  await expect(merge()).rejects.toThrow(/in a checkout of that head$/);
  receipt(A, "CLEAR");
  await expect(merge()).rejects.toThrow(`merge there: DORI_HOME=${home} bun ${core} merge acme/app#7`);
  await expect(merge("/elsewhere")).rejects.toThrow(`DORI_HOME=${home} `);
  expect(merges(w)).toEqual([]);
});
