import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatOwnerMessage, shadowHandoff } from "../src/inbox/contract.ts";

test("owner message text carries source, place, id and files", () => {
  const t = formatOwnerMessage({ source: "discord", channel: "1", thread: "2", id: "3", text: "hi", attachments: ["/a.png"] });
  expect(t).toBe("[OWNER discord ch=1 thread=2 msg=3] hi\n(files: /a.png)");
});

test("shadow writes one upstream QueuedMessage line per handoff", async () => {
  const f = join(mkdtempSync(join(tmpdir(), "dt-")), "q.jsonl");
  const h = shadowHandoff(f, () => 42);
  expect(await h("x", "discord")).toBe("SHADOW");
  expect(readFileSync(f, "utf8")).toBe('{"at":42,"from":"discord","text":"x"}\n');
});
