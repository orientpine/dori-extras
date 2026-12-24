import { chmodSync, mkdirSync, rmSync } from "node:fs";
import { extname, join } from "node:path";
import type { Attachment, DiscordMessage, IntakeConfig } from "./message.ts";
import type { DiscordRest } from "./rest.ts";

const AUDIO = /\.(m4a|mp4|caf|wav|mp3|ogg|oga|opus|aac|flac|webm)$/i;
const VOICE = 1 << 13;

export const isAudio = (a: Attachment): boolean =>
  Boolean(a.content_type?.startsWith("audio/") || AUDIO.test(a.filename));

// Discord drops Hangul (and any other non-ASCII) from `filename`: 시험_1회.txt arrives as 1_.txt, title 시험_1회.
export const originalName = (a: Attachment): string =>
  (a.title ? a.title + extname(a.filename) : a.filename).normalize("NFC");

// Letters of any script stay. A file name holds 255 bytes, so the end (with the extension) is kept by bytes.
const safeName = (a: Attachment): string =>
  Buffer.from(originalName(a).replace(/[^\p{L}\p{M}\p{N}_.-]/gu, "_")).subarray(-180).toString().replace(/^\uFFFD+/, "");

export async function readMedia(
  message: DiscordMessage,
  deps: { readonly config: IntakeConfig; readonly rest: DiscordRest; readonly warn: (event: string) => void },
): Promise<{ readonly paths: string[]; readonly transcript?: string }> {
  const { config, rest, warn } = deps;
  const paths: string[] = [];
  const attachments = message.attachments ?? [];
  // A file not saved here is still named, so the lead knows the owner sent one (a voice note has no text).
  if (!config.downloads) return { paths: attachments.map((a) => `undownloaded:${safeName(a)}`) };
  if (!attachments.length) return { paths };
  const dir = join(config.stateDir, "files", message.id);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  let audio: string | undefined;
  for (const [index, attachment] of attachments.entries()) {
    const name = safeName(attachment);
    const path = join(dir, `${index}-${name}`);
    try {
      await Bun.write(path, await rest.download(attachment.url));
      chmodSync(path, 0o600);
      paths.push(path);
      if ((message.flags ?? 0) & VOICE || isAudio(attachment)) audio ??= path;
    } catch {
      rmSync(path, { force: true });
      paths.push(`undownloaded:${name}`);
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
