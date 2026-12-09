import { appendFileSync } from "node:fs";

/** The upstream harness queue entry (upstream src/store-types.ts QueuedMessage, without delivery state). */
export type QueuedMessage = { readonly at: number; readonly from: string; readonly text: string };

/** One owner message as a tool saw it; the text the lead reads is built from this alone. */
export type OwnerMessage = {
  readonly source: string;
  readonly channel: string;
  readonly thread?: string;
  readonly id: string;
  readonly text: string;
  readonly via?: string;
  readonly attachments?: readonly string[];
  readonly replyTo?: string;
};

export function formatOwnerMessage(m: OwnerMessage): string {
  const where = `${m.source} ch=${m.channel}${m.thread ? ` thread=${m.thread}` : ""} msg=${m.id}${m.via ? ` via=${m.via}` : ""}${m.replyTo ? ` reply=${m.replyTo}` : ""}`;
  const files = m.attachments?.length ? `\n(files: ${m.attachments.join(" ")})` : "";
  return `[OWNER ${where}] ${m.text}${files}`;
}

export type Handoff = (text: string, from: string) => Promise<string>;

/** Live: upstream harness send; returns its first output word (DELIVERED, QUEUED or HELD). */
export const harnessHandoff =
  (doriHome: string, upstreamCli: string, run = Bun.spawn, target = "lead"): Handoff =>
  async (text, from) => {
    const p = run(["bun", upstreamCli, "send", target, "--text", text, "--from", from], {
      env: { ...process.env, DORI_HOME: doriHome },
      stdout: "pipe",
      stderr: "pipe",
    });
    const out = (await new Response(p.stdout).text()).trim();
    const code = await p.exited;
    if (code === 0) return out.split(" ")[0] || "QUEUED";
    if (code === 3) return "HELD";
    throw new Error(`send ${target} exited ${code}: ${(await new Response(p.stderr).text()).trim().slice(0, 200)}`);
  };

/** Shadow: append the exact queue line the live handoff would have produced. */
export const shadowHandoff =
  (file: string, now: () => number = Date.now, target = "lead"): Handoff =>
  async (text, from) => {
    const line: QueuedMessage = { at: now(), from, text };
    appendFileSync(file, `${JSON.stringify(target === "lead" ? line : { ...line, to: `lane:${target}` })}\n`);
    return "SHADOW";
  };

export const handoffFromEnv = (env = process.env, target = "lead"): Handoff => {
  const shadow = env["DORI_TOOLS_SHADOW"];
  if (shadow) return shadowHandoff(shadow, Date.now, target);
  const home = env["DORI_HOME"];
  const cli = env["DORI_UPSTREAM_CLI"];
  if (!home || !cli) throw new Error("set DORI_HOME and DORI_UPSTREAM_CLI (upstream src/cli.ts), or DORI_TOOLS_SHADOW");
  return harnessHandoff(home, cli, Bun.spawn, target);
};

export const isShadow = (env = process.env): boolean => Boolean(env["DORI_TOOLS_SHADOW"]);
