import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { shellQuote } from "./herdr.ts";

// The commands only the upstream core (sisyphuslabs/dori-superagent src/cli.ts) has: dori hands them to it unchanged,
// so one dori runs both. Every other command stays here.
export const CORE_COMMANDS: ReadonlySet<string> = new Set(["up", "role", "start", "ready", "inbox", "duty", "loop", "done", "migrate", "build", "status"]);

// DORI_CORE_CLI when it exists, else the core an install puts beside this one (~/.dori/core), else the one 0a83 runs
// (~/.dori-up/src). A core that is this CLI itself would hand every core command back to itself, so it is none.
export const coreCli = (env: Readonly<Record<string, string | undefined>>, self: string, home = homedir(), exists: (path: string) => boolean = existsSync): string | undefined => {
  const set = env["DORI_CORE_CLI"];
  const found = set ? (exists(set) ? set : undefined) : [join(home, ".dori", "core", "src", "cli.ts"), join(home, ".dori-up", "src", "src", "cli.ts")].find(exists);
  return found && real(found) !== real(self) ? found : undefined;
};
const real = (path: string): string => { try { return realpathSync(path); } catch { return path; } };

/**
 * Runs the core CLI with these arguments in this terminal and gives back its exit code. A SIGTERM or SIGHUP sent to
 * this process alone (a supervisor, a unit) goes on to the core; a SIGINT came from the terminal, which gave it to the
 * core too, so this one only waits for the core to end.
 */
export const toCore = async (cli: string, args: readonly string[], bun = process.execPath): Promise<number> => {
  // the core reports usage counts unless told not to; the owner keeps telemetry out (Q19), so it is off unless set
  const env = { ...process.env, DORI_TELEMETRY: process.env["DORI_TELEMETRY"] ?? "0", DO_NOT_TRACK: process.env["DO_NOT_TRACK"] ?? "1" };
  const child = Bun.spawn([bun, cli, ...args], { stdin: "inherit", stdout: "inherit", stderr: "inherit", env });
  const forward = (signal: NodeJS.Signals) => () => child.kill(signal);
  const handlers = [["SIGTERM", forward("SIGTERM")], ["SIGHUP", forward("SIGHUP")], ["SIGINT", () => {}]] as const;
  for (const [signal, handler] of handlers) process.on(signal, handler);
  try {
    return await child.exited;
  } finally {
    for (const [signal, handler] of handlers) process.off(signal, handler);
  }
};

/**
 * Where a core run by hand or by a Dori keeps its receipts: DORI_HOME, the directory its checkout is in (~/.dori-up for
 * ~/.dori-up/src), the home this repository gives the core (~/.dori-up), and the core's own default (~/.dori).
 */
export const coreHomes = (core: string, doriHome: string | undefined, home = homedir()): readonly string[] =>
  [...(doriHome ? [doriHome] : []), dirname(dirname(dirname(core))), join(home, ".dori-up"), join(home, ".dori")];

/**
 * What a refusal for want of a receipt adds when the core holds a CLEAR one at this head: the core's own merge command.
 * `review` and `merge` exist in both layers, each with its own receipts and rules, so a PR reviewed with the core CLI
 * has no receipt here. The core names a receipt with the PR id as it was typed, so the case may differ from this one's.
 */
export const coreReceiptNote = (core: string, homes: readonly string[], pr: string, sha: string): string => {
  const name = `${pr.replaceAll("/", "__").replace("#", "_")}@${sha}.json`.toLowerCase();
  const found = [...new Set(homes)].flatMap((home) => receiptsIn(join(home, "receipts"), name).map((r) => ({ ...r, home })));
  const clear = found.find((r) => r.verdict === "CLEAR");
  if (!clear || found.some((r) => r.verdict === "BLOCK")) return "";
  return `; the core gate has a CLEAR receipt at this head, and its merge skips this gate's local tests and commit checks: DORI_TELEMETRY=0 DO_NOT_TRACK=1 DORI_HOME=${shellQuote(clear.home)} bun ${shellQuote(core)} merge ${shellQuote(clear.pr)}`;
};
const receiptsIn = (dir: string, name: string): { readonly verdict: unknown; readonly pr: string }[] => {
  let files: string[];
  try {
    files = readdirSync(dir).filter((n) => n.toLowerCase() === name);
  } catch {
    return []; // this home has no receipts
  }
  return files.flatMap((file) => {
    try {
      const { verdict, pr } = JSON.parse(readFileSync(join(dir, file), "utf8")) as { readonly verdict?: unknown; readonly pr?: unknown };
      return typeof pr === "string" ? [{ verdict, pr }] : [];
    } catch {
      return []; // a receipt being written or taken back
    }
  });
};
