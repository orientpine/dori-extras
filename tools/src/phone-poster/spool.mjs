import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { open, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export const WAIT_MS = 3000;
export const INFO_PREFIX = "[전화 안내 · 정보만] ";
export const requestId = /^[A-Za-z0-9_-]{24}$/;
export const snowflake = /^\d{17,20}$/;
export const kinds = new Set(["late_reply_notice", "voicemail_text", "call_ended_note", "relay_result"]);
export const jobPath = (root, dir, id) => join(root, dir, `${id}.json`);

// Only an OkDori-authored, explicitly marked order in the owner thread
// may take the phone callback path instead of the informational spool.
export function isPhoneAskedHandoff(post, { channel, author, mark }) {
  return post?.channelId === channel && post.author?.id === author &&
    typeof post.content === "string" && post.content.startsWith(`형 통화 지시${mark}:`);
}

export async function atomicJson(path, value) {
  const temp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  // The two directories' default ACLs give the opposite principal read-only access.
  const file = await open(temp, "wx", 0o640);
  try {
    try { await file.writeFile(JSON.stringify(value)); }
    finally { await file.close(); }
    await rename(temp, path);
  }
  finally { await unlink(temp).catch(() => {}); }
}

export async function boundedJson(path, maxBytes) {
  // Open first: requests are in a directory writable by the producer, not by the poster.
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxBytes) return null;
    const buffer = Buffer.alloc(maxBytes + 1);
    let used = 0;
    while (used < buffer.length) {
      const { bytesRead } = await file.read(buffer, used, buffer.length - used);
      if (!bytesRead) break;
      used += bytesRead;
    }
    return used > maxBytes ? null : JSON.parse(buffer.toString("utf8", 0, used));
  } finally { await file.close(); }
}

export async function postOrFallback(root, request, fallback, { waitMs = WAIT_MS } = {}) {
  if (!root) return fallback();
  const id = randomBytes(18).toString("base64url");
  const expires = Date.now() + waitMs;
  const out = jobPath(root, "requests", id);
  const ack = jobPath(root, "replies", id);
  try {
    await atomicJson(out, { ...request, expires });
    for (;;) {
      const result = await boundedJson(ack, 512).catch((err) => {
        if (err.code !== "ENOENT") throw err;
        return undefined;
      });
      if (snowflake.test(result?.id ?? "")) return { id: result.id };
      if (result?.id === null || Date.now() >= expires) break;
      await delay(Math.min(40, Math.max(0, expires - Date.now())));
    }
  } catch {
    // Any spool failure leaves the existing OkDori Discord path available.
  } finally { await unlink(out).catch(() => {}); }
  return fallback();
}
