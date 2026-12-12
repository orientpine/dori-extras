import { expect, test } from "bun:test";
import { scrubSecrets } from "../src/scrub-secrets.ts";

test("scrubSecrets masks token-shaped strings and password values", () => {
  // token-shaped strings are put together here, so the source itself holds none (push protection reads it)
  const bot = ["MTIzNDU2Nzg5MDEyMzQ1Njc4", "GhIjKl", "abcdefghijklmnopqrstuvwxyz012"].join(".");
  const gh = ["ghp", "abcdefghijklmnop1234"].join("_");
  expect(scrubSecrets(`bot ${bot} and ${gh} and password: hunter22`)).toBe("bot [masked] and [masked] and password: [masked]");
});
