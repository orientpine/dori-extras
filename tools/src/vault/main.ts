import { isShadow } from "../inbox/contract.ts";

const VAULT = "/usr/local/bin/vault-request";
const CHECKER = "/usr/local/libexec/dori-vault/check-card-discord";
const ACCOUNT = /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,63}\$?$/;
const NAME = /^[a-z][a-z0-9_.-]{0,63}$/;
const REASONS = new Set(["unknown", "argument", "config", "secret", "card", "execution", "audit"]);

type Result = {
  readonly code: number;
  readonly stdout: string | Uint8Array;
  readonly stderr: string;
};
type Run = (argv: string[]) => Promise<{
  readonly code: number;
  readonly stdout: Uint8Array;
  readonly stderr: string;
}>;

const runCommand: Run = async (argv) => {
  const child = Bun.spawn(argv, { env: process.env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([
    child.exited, new Response(child.stdout).arrayBuffer(), new Response(child.stderr).text(),
  ]);
  return { code, stdout: new Uint8Array(stdout), stderr };
};

const error = (code: number, message: string): Result => ({ code, stdout: "", stderr: `${message}\n` });

export async function vaultCli(
  words: readonly string[],
  { run = runCommand, shadow = isShadow() }: { readonly run?: Run; readonly shadow?: boolean } = {},
): Promise<Result> {
  const [verb, account, name, ...operands] = words;
  if (verb !== "call" && verb !== "card-text") {
    return error(2, "Usage: vault call <account> <name> [args...] [--card <link>] | vault card-text <account> <name> [args...]");
  }
  if (!account || !ACCOUNT.test(account)) return error(2, "VAULT_INVALID account");
  if (!name || !NAME.test(name)) return error(2, "VAULT_INVALID name");

  const card = operands.indexOf("--card");
  if (card !== -1 && (verb !== "call" || card !== operands.length - 2
    || !operands[card + 1] || operands[card + 1] === "--card")) {
    return error(2, "VAULT_INVALID card");
  }
  const prefix = verb === "call"
    ? ["sudo", "-n", "-u", account, "--", VAULT, name]
    : [CHECKER, "--line", account, name];
  if (shadow) {
    // Positional operands can be opaque secrets; never guess which ones are safe.
    const preview = operands.map((_, i) => i === card ? "--card" : "[REDACTED]");
    return { code: 0, stdout: `${JSON.stringify([...prefix, ...preview])}\n`, stderr: "" };
  }

  try {
    const result = await run([...prefix, ...operands]);
    if (verb === "call") {
      const reason = result.stderr.trim();
      return {
        code: result.code,
        stdout: result.stdout,
        stderr: result.code === 2 && REASONS.has(reason)
          ? `VAULT_REFUSED ${reason}\n`
          : result.code === 0 ? "" : `VAULT_FAILED exit ${result.code}\n`,
      };
    }
    if (result.code !== 0) return error(result.code, `VAULT_CARD_FAILED exit ${result.code}`);
    const line = new TextDecoder().decode(result.stdout);
    const head = `vault: ${account} ${name} `;
    if (!line.startsWith(head) || !/^[a-f0-9]{64}\n$/.test(line.slice(head.length))) {
      return error(1, "VAULT_CARD_FAILED invalid checker output");
    }
    // Keep caller-controlled display data on one line and inside the inline code span.
    const details = JSON.stringify(operands).replace(/[`\p{C}\p{Zl}\p{Zp}]/gu,
      (char) => char.split("").map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`).join(""));
    return { code: 0, stdout: `외부 작업 승인 요청: \`${name}\` · 인수 \`${details}\`\n${line}✅ 실행 · ⛔ 취소\n`, stderr: "" };
  } catch { // no-excuse-ok: catch (subprocess errors can include raw argv)
    return error(1, "VAULT_FAILED subprocess");
  }
}

if (import.meta.main) {
  const result = await vaultCli(process.argv.slice(2));
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  process.exitCode = result.code;
}
