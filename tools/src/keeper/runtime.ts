import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { basename } from "node:path";

export type Ref = { readonly runtime: "herdr" | "hc"; readonly id: string };
export type Probe = { readonly alive: boolean; readonly cwd?: string; readonly pid?: number };
type Reply = { readonly code: number; readonly stdout: string; readonly stderr: string };
export type Run = (argv: readonly string[]) => Promise<Reply>;
type Env = Readonly<Record<string, string | undefined>>;
type Launch = { readonly cwd: string; readonly command: string };

export const refText = (ref: Ref): string => ref.runtime === "hc" ? `hc:${ref.id}` : ref.id;

export function parseRef(text: unknown): Ref {
  if (typeof text === "string") {
    const pane = /^(?:herdr:)?(w[0-9A-Za-z]+:p[0-9A-Za-z]+)$/.exec(text);
    if (pane) return { runtime: "herdr", id: pane[1] };
    const terminal = /^hc:(t[0-9a-z]+)$/.exec(text);
    if (terminal) return { runtime: "hc", id: terminal[1] };
  }
  throw new Error("expected a herdr or hc lead ref");
}

export function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? Object.fromEntries(Object.entries(value)) : undefined;
}

const text = (value: unknown) => typeof value === "string" && value !== "" ? value : undefined;
const shell = /^(?:a?sh|bash|zsh|fish|dash|m?ksh|t?csh|nu|elvish|xonsh|pwsh|powershell|busybox)$/;
const name = (value: string) => basename(value).replace(/^-/, "").toLowerCase();

function isShell(proc: Record<string, unknown>): boolean {
  const executable = name(text(proc["name"]) ?? "");
  const args = Array.isArray(proc["argv"]) ? proc["argv"].slice(1) : [];
  return shell.test(executable) && !args.some((a: unknown) => typeof a === "string" && /^-[A-Za-z]*c[A-Za-z]*$/.test(a));
}

class CommandError extends Error {
  constructor(readonly reply: Reply, readonly tool: string, action: string) {
    super(`${tool} ${action} exited ${reply.code}`);
  }
}

export function runtime(run: Run, env: Env, home: string) {
  const call = async (kind: Ref["runtime"], args: readonly string[], json = true) => {
    const prefix = kind === "hc"
      ? ["--json"]
      : env["DORI_HERDR_SESSION"] ? ["--session", env["DORI_HERDR_SESSION"]] : [];
    const reply = await run([kind, ...prefix, ...args]);
    if (reply.code !== 0) throw new CommandError(reply, kind, args.slice(0, kind === "hc" ? 1 : 2).join(" "));
    if (!json) return {};
    const data = reply.stdout.trim() ? record(JSON.parse(reply.stdout)) : {};
    const result = kind === "herdr" ? record(data?.["result"]) : data;
    if (!result) throw new Error(`invalid ${kind} response`);
    return result;
  };

  const probe = async (ref: Ref): Promise<Probe> => {
    const { runtime: kind, id } = ref;
    let info: Record<string, unknown>;
    try {
      info = await call(kind, kind === "hc" ? ["get", id] : ["pane", "get", id]);
    } catch (e) {
      if (!(e instanceof CommandError)) throw e;
      const raw = e.reply.stderr.trim() || e.reply.stdout.trim();
      if (kind === "herdr" && /(?:pane.*not.?found|not.?found.*pane)/i.test(raw)) return { alive: false };
      if (kind === "hc") {
        const errorKind = raw.startsWith("{") ? record(record(JSON.parse(raw))?.["error"])?.["kind"] : undefined;
        if (errorKind === "not_found" || errorKind === "finished" ||
          (errorKind === undefined && [3, 11].includes(e.reply.code))) return { alive: false };
      }
      throw e;
    }
    if (kind === "herdr") {
      if (info["pane"] === null) return { alive: false };
      const pane = record(info["pane"]);
      if (!pane) throw new Error("herdr pane get did not return a pane");
      const cwd = text(pane["cwd"]);
      if (!text(pane["agent"])) return { alive: false, cwd };
      const data = record((await call(kind, ["pane", "process-info", "--pane", id]))["process_info"]);
      const procs = data?.["foreground_processes"];
      if (!Array.isArray(procs) || procs.length === 0) throw new Error("herdr foreground unavailable");
      const foreground = procs.map((p: unknown) => record(p));
      if (foreground.some((p) => !p || !text(p["name"]))) throw new Error("invalid herdr foreground");
      return { alive: !foreground.some((p) => p && isShell(p)), cwd };
    }
    const cwd = text(info["cwd"]);
    if (info["state"] === "finished") return { alive: false, cwd };
    const foreground = record(info["foreground"]);
    const executable = text(foreground?.["name"]);
    if (!foreground || !executable) throw new Error("hc foreground unavailable");
    if (isShell(foreground)) return { alive: false, cwd };
    // OSC status identifies reporting agents. A foreground omo can also be alive before its first report.
    const status = info["status"];
    const word = text(record(status)?.["state"]) ?? text(status);
    const configured = name((env["DORI_AGENT_CMD"] ?? "omo").trim().split(/\s+/)[0]);
    const app = name(executable);
    if (/^(idle|working|blocked|error|done)$/.test(word ?? "") ||
      (configured && (app === configured || app.startsWith(`${configured}-`)))) {
      const pid = foreground["pid"];
      return { alive: true, cwd, pid: typeof pid === "number" ? pid : undefined };
    }
    throw new Error("hc foreground is not a recognized agent or shell");
  };

  const open = async (kind: Ref["runtime"], launch: Launch): Promise<Ref> => {
    if (!statSync(launch.cwd).isDirectory()) throw new Error("keeper cwd must be a directory");
    let ref: Ref;
    if (kind === "herdr") {
      const root = await call(kind, ["workspace", "create", "--label", "dori", "--cwd", launch.cwd, "--no-focus"]);
      const id = text(record(root["root_pane"])?.["pane_id"]);
      ref = parseRef(`herdr:${id}`);
    } else {
      // The role/group labels are the identity; omit the optional name so an old shell cannot cause a collision.
      const group = createHash("sha256").update(realpathSync(home)).digest("hex").slice(0, 8);
      const root = await call(kind, ["run", "--bg", "--no-parent", "--no-notify", "--cwd", launch.cwd,
        "--label", `dori.group=${group}`, "--label", "dori.role=lead", "--label", "dori.name=dori",
        "--", "env", env["SHELL"] || "sh"]);
      ref = parseRef(`hc:${text(root["address"])}`);
    }
    try {
      await call(kind, kind === "hc" ? ["send", ref.id, "--", launch.command] : ["pane", "run", ref.id, launch.command], false);
    } catch (e) {
      try {
        // As in upstream openSession, clean up only the shell this attempt just created.
        if (kind === "herdr") await call(kind, ["pane", "close", ref.id], false);
        else {
          await call(kind, ["kill", ref.id], false);
          await call(kind, ["rm", ref.id], false);
        }
      } catch (cleanup) {
        throw new AggregateError([e, cleanup], `start failed and could not clean up ${refText(ref)}`);
      }
      throw e;
    }
    return ref;
  };

  return { probe, open };
}
