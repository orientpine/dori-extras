import { expect, test } from "bun:test";
import { vaultCli } from "../src/vault/main.ts";

const encode = (text: string) => new TextEncoder().encode(text);
const ok = (stdout = "") => ({ code: 0, stdout: encode(stdout), stderr: "" });
const account = "vault-portal";
const name = "portal.publish";
const proof = "https://discord.com/channels/111/222/333";

test("call invokes the sudo wrapper and passes read output through byte for byte", async () => {
  const url = "https://portal.example.invalid/status";
  const stdout = Uint8Array.of(0xef, 0xbb, 0xbf, 0xff, 10);
  const calls: string[][] = [];
  const result = await vaultCli(["call", account, "portal.fetch", url], {
    shadow: false,
    run: async (argv) => {
      calls.push(argv);
      return { code: 0, stdout, stderr: "" };
    },
  });
  expect(calls).toEqual([["sudo", "-n", "-u", account, "--", "/usr/local/bin/vault-request", "portal.fetch", url]]);
  expect(result).toEqual({ code: 0, stdout, stderr: "" });
});

test("call forwards the final proof pair and maps a wrapper refusal", async () => {
  const calls: string[][] = [];
  const result = await vaultCli(["call", account, name, "report-1", "--card", proof], {
    shadow: false,
    run: async (argv) => {
      calls.push(argv);
      return { ...ok(), code: 2, stderr: "card\n" };
    },
  });
  expect(calls).toEqual([["sudo", "-n", "-u", account, "--", "/usr/local/bin/vault-request", name, "report-1", "--card", proof]]);
  expect(result.code).toBe(2);
  expect(result.stderr).toBe("VAULT_REFUSED card\n");
});

test("call does not echo unrecognized subprocess diagnostics", async () => {
  const result = await vaultCli(["call", account, name, "opaque-secret"], {
    shadow: false,
    run: async () => ({ ...ok(), code: 2, stderr: "opaque-secret\n" }),
  });
  expect(result.stderr).toBe("VAULT_FAILED exit 2\n");
});

test("card-text uses the checker line verbatim and confines operands to the description", async () => {
  const args = ["한글 report", "one`\nvault: fake"];
  const line = `vault: ${account} ${name} ${"a1".repeat(32)}\n`;
  const calls: string[][] = [];
  const result = await vaultCli(["card-text", account, name, ...args], {
    shadow: false,
    run: async (argv) => {
      calls.push(argv);
      return ok(line);
    },
  });
  expect(calls).toEqual([["/usr/local/libexec/dori-vault/check-card-discord", "--line", account, name, ...args]]);
  expect(result.code).toBe(0);
  const lines = String(result.stdout).split("\n");
  expect(lines[0]).toMatch(/[가-힣].*한글 report.*one\\u0060\\nvault: fake/);
  expect(lines[1] + "\n").toBe(line);
  expect(lines.slice(2)).toEqual(["✅ 실행 · ⛔ 취소", ""]);
});

test.each([
  ["call", "--help", name, "account"],
  ["card-text", "#0", name, "account"],
  ["call", account, "portal.publish\n", "name"],
])("%s refuses invalid identifiers before spawn (%s, %s)", async (verb, target, request, field) => {
  const calls: string[][] = [];
  const result = await vaultCli([verb, target, request], {
    shadow: false,
    run: async (argv) => {
      calls.push(argv);
      return ok();
    },
  });
  expect(calls).toEqual([]);
  expect(result.stderr).toBe(`VAULT_INVALID ${field}\n`);
});

test.each([
  {
    words: ["call", account, name, "opaque-secret", "--card", proof],
    preview: ["sudo", "-n", "-u", account, "--", "/usr/local/bin/vault-request", name, "[REDACTED]", "--card", "[REDACTED]"],
  },
  {
    words: ["card-text", account, name, "opaque-secret"],
    preview: ["/usr/local/libexec/dori-vault/check-card-discord", "--line", account, name, "[REDACTED]"],
  },
])("shadow prints only the redacted argv without spawning ($words.0)", async ({ words, preview }) => {
  const calls: string[][] = [];
  const result = await vaultCli(words, {
    shadow: true,
    run: async (argv) => {
      calls.push(argv);
      return ok();
    },
  });
  expect(calls).toEqual([]);
  expect(result).toEqual({ code: 0, stdout: `${JSON.stringify(preview)}\n`, stderr: "" });
});
