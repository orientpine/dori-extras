import { chmodSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { DiscordMessage, IntakeConfig } from "./message.ts";
import type { DiscordRest } from "./rest.ts";

const AUDIO = /\.(m4a|mp4|caf|wav|mp3|ogg|oga|opus|aac|flac|webm)$/i;
const VOICE = 1 << 13;

export async function readMedia(
  message: DiscordMessage,
  deps: { readonly config: IntakeConfig; readonly rest: DiscordRest; readonly warn: (event: string) => void },
): Promise<{ readonly paths: string[]; readonly transcript?: string }> {
  const { config, rest, warn } = deps;
  const paths: string[] = [];
  const attachments = message.attachments ?? [];
  if (!config.downloads || !attachments.length) return { paths };
  const dir = join(config.stateDir, "files", message.id);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  let audio: string | undefined;
  for (const [index, attachment] of attachments.entries()) {
    const name = attachment.filename.replace(/[^a-zA-Z0-9_.-]/g, "_").slice(-180);
    const path = join(dir, `${index}-${name}`);
    try {
      await Bun.write(path, await rest.download(attachment.url));
      chmodSync(path, 0o600);
      paths.push(path);
      if ((message.flags ?? 0) & VOICE || attachment.content_type?.startsWith("audio/") || AUDIO.test(name)) audio ??= path;
    } catch {
      rmSync(path, { force: true });
      warn(`attachment ${index} unavailable for message ${message.id}`);
    }
  }
  if (!audio || !config.transcribe) return { paths };
  try {
    // The operator supplies argv. No shell or bot credentials reach the transcriber.
    const proc = Bun.spawn([...config.transcribe, audio], {
      env: { PATH: process.env.PATH, HOME: process.env.HOME },
      stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: 120_000,
    });
    const [text, exit] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    if (exit === 0 && text.trim()) return { paths, transcript: text.trim() };
  } catch {
    // Preserve the owner message and its recording if transcription is unavailable.
  }
  warn(`transcription unavailable for message ${message.id}`);
  return { paths };
}
