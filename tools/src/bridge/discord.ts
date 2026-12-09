import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

export type DiscordPost = (channel: string, text: string) => Promise<void>;

export function discordFromEnv(env = process.env): DiscordPost {
  const shadow = env.DORI_TOOLS_SHADOW;
  if (shadow) return async (channel, text) => {
    appendFileSync(shadow, `${JSON.stringify({ to: `discord:${channel}`, text })}\n`, { mode: 0o600 });
  };
  return async (channel, text) => {
    const dir = mkdtempSync(join(tmpdir(), "dori-bridge-discord-"));
    try {
      const file = join(dir, "message");
      writeFileSync(file, text, { flag: "wx", mode: 0o600 });
      const child = Bun.spawn([join(homedir(), ".bun/bin/dori"), "send", "discord", "--to", channel, "--text-file", file], {
        env, stdin: "ignore", stdout: "ignore", stderr: "ignore", signal: AbortSignal.timeout(25_000),
      });
      const code = await child.exited;
      // The dori CLI reports its own already-sent check as 3.
      if (code !== 0 && code !== 3) throw new Error("Discord send failed");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}
