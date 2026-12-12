import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// The commands only the upstream core (sisyphuslabs/dori-superagent src/cli.ts) has: dori hands them to it unchanged,
// so one dori runs both. Every other command stays here.
export const CORE_COMMANDS: ReadonlySet<string> = new Set(["up", "role", "start", "ready", "inbox", "duty", "loop", "done", "migrate", "build", "status"]);

// DORI_CORE_CLI, else the core an install puts beside this one (~/.dori/core), else the one 0a83 runs (~/.dori-up/src)
export const coreCli = (env: Readonly<Record<string, string | undefined>>, home = homedir(), exists: (path: string) => boolean = existsSync): string | undefined =>
  env["DORI_CORE_CLI"] || [join(home, ".dori", "core", "src", "cli.ts"), join(home, ".dori-up", "src", "src", "cli.ts")].find(exists);

/** Runs the core CLI with these arguments in this terminal and gives back its exit code. */
export const toCore = async (cli: string, args: readonly string[], bun = process.execPath): Promise<number> => {
  const child = Bun.spawn([bun, cli, ...args], { stdin: "inherit", stdout: "inherit", stderr: "inherit", env: process.env });
  return child.exited;
};
