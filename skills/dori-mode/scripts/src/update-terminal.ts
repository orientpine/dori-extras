import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import type { UpdateService } from "./config-types.ts";
import { shellQuote } from "./herdr.ts";
import { execOf, type Clock, type Runner } from "./run.ts";
import { hcCall } from "./runtime/hc/exec.ts";
import { start } from "./runtime/hc/sessions.ts";

export type TerminalRestartDeps = { readonly run: Runner; readonly clock: Clock; readonly timeoutSec: number; readonly repo: string };

type Front = { readonly pid: number; readonly argv: readonly string[]; readonly cwd: string } | undefined;

const front = (terminal: Record<string, unknown>): Front => {
  const fg = terminal["foreground"];
  if (fg === null || typeof fg !== "object") return undefined;
  const { pid, argv, cwd } = fg as Record<string, unknown>;
  if (typeof pid !== "number" || !Array.isArray(argv) || !argv.every((a) => typeof a === "string")) return undefined;
  return { pid, argv, cwd: typeof cwd === "string" ? cwd : "/" };
};
const real = (path: string): string => { try { return realpathSync(path); } catch { return path; } };
// the program's script, its first argument that is no option, is a source file inside the clone (absolute, or relative
// to the program's cwd, through symlinks): only a loop that runs the clone's own code is restarted
const SOURCE = /\.(?:[cm]?[jt]s|py|sh)$/;
const runsFrom = (f: NonNullable<Front>, repo: string): boolean => {
  const script = f.argv.slice(1).find((arg) => !arg.startsWith("-"));
  if (script === undefined || !SOURCE.test(script)) return false;
  const roots = [repo, real(repo)].map((r) => `${r.replace(/\/$/, "")}/`);
  return [resolve(f.cwd, script), real(resolve(f.cwd, script))].some((path) => roots.some((root) => path.startsWith(root)));
};
const SHELLS = new Set(["bash", "sh", "zsh", "fish", "dash"]);
const isShell = (f: Front): boolean => f === undefined || SHELLS.has((f.argv[0] ?? "").split("/").pop()?.replace(/^-/, "") ?? "");

/**
 * Restarts the long-running program of one hc terminal (update.services `terminal`, a `label=value` selector such as
 * `dori.role=duty-loop`): only a program that runs code from the followed clone itself (an argv path under `repo`), so
 * a lead's or a lane's agent, a shell or herdr is never touched. It is interrupted, its shell is waited for, the same
 * argv is typed into that shell again, and it is ready once that argv runs under a new pid. Only the argv is typed again:
 * an environment prefix or a redirect on the line that first started it is not kept.
 * Returns why it failed, or undefined.
 */
export const restartTerminal = async (deps: TerminalRestartDeps, service: UpdateService): Promise<string | undefined> => {
  const exec = execOf(deps.run);
  const selector = service.terminal ?? "";
  const deadline = deps.clock.now() + deps.timeoutSec * 1000;
  const listed = await hcCall(exec, ["ls", "--label", selector]);
  const live = (Array.isArray(listed["terminals"]) ? listed["terminals"] : [])
    .filter((t): t is Record<string, unknown> => typeof t === "object" && t !== null && t["state"] === "live" && typeof t["address"] === "string" && !String(t["address"]).includes("/"));
  if (live.length !== 1) return `terminal ${selector}: ${live.length} live terminals carry this label`;
  const id = String(live[0]?.["address"]);
  const before = front(await hcCall(exec, ["get", id]));
  if (before === undefined || isShell(before)) return `terminal ${id} (${selector}): nothing runs in front of its shell`;
  if (!runsFrom(before, deps.repo)) return `terminal ${id} (${selector}) runs ${before.argv[0]}, not code from ${deps.repo}; left alone`;
  await hcCall(exec, ["interrupt", id]);
  const wait = async (done: (f: Front) => boolean, what: string): Promise<string | undefined> => {
    for (;;) {
      if (done(front(await hcCall(exec, ["get", id])))) return undefined;
      const remaining = deadline - deps.clock.now();
      if (remaining <= 0) return `terminal ${id} (${selector}): ${what} after ${deps.timeoutSec}s`;
      await deps.clock.sleep(Math.min(250, remaining));
    }
  };
  // only the shell back in front takes the typed argv: never another program that took the loop's place
  const stopped = await wait((f) => isShell(f), "still running");
  if (stopped) return stopped;
  await start(exec, id, before.argv.map(shellQuote).join(" "));
  return wait((f) => f !== undefined && f.pid !== before.pid && f.argv.join("\0") === before.argv.join("\0"), "not running again");
};
