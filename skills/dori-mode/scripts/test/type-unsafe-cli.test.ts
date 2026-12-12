import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// dori type with a backtick died with an uncaught UnsafeTextError stack and no NOT_SUBMITTED line; the refusal comes before
// any pane is touched, so the real command runs here against an isolated state dir with no panes.
test("dori type with a backtick prints NOT_SUBMITTED <pane> UNSAFE_TEXT, exits 1 and does not throw", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dori-type-unsafe-"));
  writeFileSync(join(dir, "config.json"), JSON.stringify({ stateDir: join(dir, "state") }));
  const env: Record<string, string | undefined> = { ...process.env, DORI_CONFIG: join(dir, "config.json"), DORI_ENV_FILE: join(dir, "none.env") };
  delete env["DORI_STATE_DIR"];
  const proc = Bun.spawn([join(import.meta.dir, "../src/cli.ts"), "type", "w1:p1", "--text", "run `rm -rf`"], { env, stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  expect(await proc.exited).toBe(1);
  expect(out.trim()).toBe("NOT_SUBMITTED w1:p1 UNSAFE_TEXT the text contains a backtick or $(; nothing was typed; rewrite it without them");
  expect(err).not.toContain("UnsafeTextError");
});
