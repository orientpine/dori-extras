import { readdir, stat, unlink } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { join } from "node:path";
import {
  atomicJson, boundedJson, INFO_PREFIX, jobPath, kinds, requestId, snowflake, WAIT_MS,
} from "./spool.mjs";

const API = "https://discord.com/api/v10";
const BOT_ID = "1555209184281100320";
const INFO_SEND_BUDGET_MS = 1500;
const MIN_SEND_WINDOW_MS = 350;
const REPLY_RETENTION_MS = 60_000;

function payload(job, owner, nonce) {
  return {
    content: INFO_PREFIX + job.text.slice(0, 2000 - INFO_PREFIX.length),
    allowed_mentions: {
      parse: [], replied_user: false,
      users: job.kind === "late_reply_notice" || job.kind === "voicemail_text" ? [owner] : [],
    },
    flags: 4, // suppress embeds; no attachments or arbitrary message references
    nonce, enforce_nonce: true,
  };
}

export function createPoster({ root, channel, owner, token, log = console.log }, transport = fetch) {
  if (!root || !snowflake.test(channel ?? "") || !snowflake.test(owner ?? "") || !token)
    throw new Error("phone_poster_config_invalid");
  const headers = { Authorization: `Bot ${token}`, "Content-Type": "application/json" };
  let identityVerified = false;
  const verified = async () => {
    if (identityVerified) return true;
    const res = await transport(`${API}/users/@me`, {
      headers, signal: AbortSignal.timeout(3000), redirect: "error",
    });
    if (!res.ok) return false;
    const me = await res.json();
    return identityVerified = me?.bot === true && me?.id === BOT_ID;
  };

  async function post(id, job) {
    const remaining = job?.expires - Date.now();
    // a kind this poster does not know is dropped; say so (kind token and request id only, never text)
    if (job && !kinds.has(job.kind)) log(`phone_poster_unknown_kind ${typeof job.kind === "string" && /^[a-z_]{1,40}$/.test(job.kind) ? job.kind : "?"} ${id}`);
    if (!job || !Number.isSafeInteger(job.expires) || remaining < MIN_SEND_WINDOW_MS || remaining > WAIT_MS ||
        !kinds.has(job.kind) || job.channel !== channel ||
        typeof job.text !== "string" || !job.text.trim() || job.text.length > 2000) return null;
    const res = await transport(`${API}/channels/${channel}/messages`, {
      method: "POST", headers, redirect: "error",
      signal: AbortSignal.timeout(Math.min(INFO_SEND_BUDGET_MS, remaining - 150)),
      body: JSON.stringify(payload(job, owner, id)),
    });
    if (!res.ok) return null;
    const msg = await res.json();
    return msg?.channel_id === channel && msg?.author?.id === BOT_ID &&
      snowflake.test(msg?.id ?? "") ? msg.id : null;
  }

  async function scan() {
    if (!await verified()) throw new Error("phone_poster_identity_refused");
    const names = await readdir(join(root, "requests"));
    for (const name of names) {
      const id = name.slice(0, -5);
      if (!name.endsWith(".json") || !requestId.test(id)) continue;
      const ack = jobPath(root, "replies", id);
      // One worker; a receipt survives restart. Discord nonce covers a restart before receipt.
      if (await stat(ack).then(() => true, () => false)) continue;
      const job = await boundedJson(jobPath(root, "requests", id), 16_384).catch(() => null);
      if (!job) continue;
      const messageId = await post(id, job).catch(() => null);
      await atomicJson(ack, { id: messageId });
    }
  }

  async function sweep() {
    for (const name of await readdir(join(root, "replies"))) {
      if (!/^[A-Za-z0-9_-]{24}\.json(?:\.[a-f0-9]{12}\.tmp)?$/.test(name)) continue;
      const path = join(root, "replies", name);
      if (await stat(path).then((s) => s.mtimeMs < Date.now() - REPLY_RETENTION_MS, () => false))
        await unlink(path).catch(() => {});
    }
  }
  return { scan, sweep };
}

if (import.meta.main) {
  const { DORI_PHONE_POST_SPOOL: root, DORI_PHONE_POST_CHANNEL: channel,
    DORI_PHONE_POST_OWNER: owner, DISCORD_BOT_TOKEN: token } = process.env;
  try {
    const poster = createPoster({ root, channel, owner, token });
    let nextSweep = 0;
    for (;;) {
      await poster.scan();
      if (Date.now() >= nextSweep) {
        await poster.sweep();
        nextSweep = Date.now() + 15_000;
      }
      await delay(75);
    }
  } catch {
    // Never log exceptions, paths from a request, Discord responses, or post text.
    console.error("phone_poster_stopped");
    process.exitCode = 1;
  }
}
