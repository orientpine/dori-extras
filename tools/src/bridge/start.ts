import { appendFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { object } from "./config.ts";
import { openStatus } from "../discord/lane-opener.ts";

export type LaneStart = (key: string, brief: string, cwd: string) => Promise<void>;
export type OpenLanes = () => readonly string[];

/** Keys of upstream lanes that are still open (`$DORI_HOME/lanes/<key>.json`); none in shadow mode without DORI_HOME. */
export function openLanesFromEnv(env = process.env): OpenLanes {
  return () => {
    const home = env.DORI_HOME;
    if (!home) {
      if (env.DORI_TOOLS_SHADOW) return [];
      throw new Error("set DORI_HOME to count open fix lanes");
    }
    const dir = join(home, "lanes");
    let names: string[];
    try {
      names = readdirSync(dir).filter(name => name.endsWith(".json"));
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
      throw error;
    }
    return names.flatMap(name => {
      try {
        const { key, status } = object(JSON.parse(readFileSync(join(dir, name), "utf8"))) ?? {};
        return typeof key === "string" && openStatus(status) ? [key] : [];
      } catch (error) {
        if (error instanceof SyntaxError || (error instanceof Error && "code" in error)) return [];
        throw error;
      }
    });
  };
}

/** Live: upstream `dori start <key> --brief FILE --cwd DIR`. A lane already open under the key counts as started. */
export function startFromEnv(env = process.env): LaneStart {
  const shadow = env.DORI_TOOLS_SHADOW;
  if (shadow) return async (key, brief, cwd) => {
    appendFileSync(shadow, `${JSON.stringify({ to: `start:${key}`, cwd, brief })}\n`, { mode: 0o600 });
  };
  return async (key, brief, cwd) => {
    const home = env.DORI_HOME;
    const cli = env.DORI_UPSTREAM_CLI;
    if (!home || !cli) throw new Error("set DORI_HOME and DORI_UPSTREAM_CLI to open fix lanes");
    const dir = mkdtempSync(join(tmpdir(), "dori-bridge-brief-"));
    try {
      const file = join(dir, `${key}.md`);
      writeFileSync(file, brief, { flag: "wx", mode: 0o600 });
      const child = Bun.spawn(["bun", cli, "start", key, "--brief", file, "--cwd", cwd], {
        env: { ...env, DORI_HOME: home }, stdin: "ignore", stdout: "ignore", stderr: "pipe",
        signal: AbortSignal.timeout(60_000),
      });
      const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
      if (code !== 0 && !stderr.includes(`lane ${key} is already open`)) throw new Error(`start ${key} exited ${code}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}
