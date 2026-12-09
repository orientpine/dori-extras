import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { isPhoneAskedHandoff } from "../../src/phone-poster/spool.mjs";

const [baselinePath, patchPath] = process.argv.slice(2);
assert.ok(baselinePath && patchPath, "usage: test-bot-preview.mjs BASELINE PHONE-INFO-V2.PATCH");
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const baseline = readFileSync(baselinePath);
const patch = readFileSync(patchPath);
assert.equal(sha256(baseline), "3eb5a652af4127ebeae391dbe9690159a676c7137e33590be0dee30dea8bd646", "baseline sha256");
assert.equal(sha256(patch), "f4de5b4b1621260f1c7887c161d46bb5a3341d5ced27fea391b85d7ca5c4927b", "patch sha256");
const preview = mkdtempSync(join(tmpdir(), "phone-info-preview-"));
let source;
try {
  writeFileSync(join(preview, "bot.mjs"), baseline, { mode: 0o600 });
  execFileSync("git", ["apply", "-"], { cwd: preview, input: patch, stdio: ["pipe", "pipe", "pipe"] });
  source = readFileSync(join(preview, "bot.mjs"), "utf8");
} finally {
  rmSync(preview, { recursive: true, force: true });
}
function block(start, end) {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from, "expected deployed code block missing");
  return source.slice(from, to);
}
const boot = new Function("f", `
  const {client, phone, postOrFallback, isPhoneAskedHandoff, onCall, log, route, readFileSync, renameSync} = f;
  const E = {VC_PHONE_POST_SPOOL: '/fake', VC_PHONE_RING: '1'};
  const TEXT_CHANNEL = f.channel, TEST_CHANNEL = 'qa', GUILD = 'synthetic', OWNER = f.owner;
  const LEAD_REPLY_BOTS = new Set([f.lead]), PHONE_ASK = /phone-marker/, PHONE_MARK = ' (전화로 알림)';
  const handoffIds = new Set([f.ref]), testIds = new Set(), unread = new Map();
  const QA = false, qaAbort = false, thisCall = () => true, ownerOnCall = () => onCall();
  const CALL_WAIT_MS = 600_000, PHONE_ROUTE_INBOX = 'synthetic', waitingSays = [];
  const relayLine = () => 'synthetic relay result';
  const appendFileSync = (_, line) => route.push(JSON.parse(line));
  const expireLater = () => {}, ws = null;
  let lastSay = null;
  ${block("function isLeadReply(", "// what the lead replied")}
  ${block("function sendSay(", "function flushSays(")}
  ${block("async function postInfo(", "async function ringOnce(")}
  ${block("async function onRelayResult(", "function expireLater(")}
  ${block("client.on('messageCreate', async (x)", "let connection = null;")}
  return { onCallEnd, onRelayResult, onSayResult, onVoicemail, sayOnce, waitingSays };
`);
const channel = "123456789012345670";
const owner = "123456789012345671";
const ref = "123456789012345672";
const lead = "1555209184281100320";
const okdori = "123456789012345673";
const reply = "123456789012345674";
const notice = "123456789012345675";
let live = true;
let handler;
let edited = 0, consumed = 0, ringOk = true;
const sent = [], spoken = [], rings = [], route = [], fallback = [];
const f = {
  channel, owner, ref, lead, spoken, rings, route, log: () => {}, onCall: () => live,
  isPhoneAskedHandoff, readFileSync: () => reply, renameSync: () => { consumed++; },
  phone: {
    onCall: () => live,
    say: (text, id) => { spoken.push({ text, id }); return true; },
    ring: async (...args) => { rings.push(args); return { ok: ringOk, why: ringOk ? undefined : "refused" }; },
  },
  client: {
    user: { id: okdori },
    on: (_, fn) => { handler = fn; },
    channels: { fetch: async () => ({
      send: async (body) => { fallback.push(body); return { id: notice }; },
      messages: { fetch: async () => msg },
    }) },
  },
  postOrFallback: async (_, job) => { sent.push(job); return { id: notice }; },
};
const bot = boot(f);
const refMessage = { channelId: channel, author: { id: okdori }, content: "형 통화 지시: synthetic",
  edit: async () => { edited++; } };
const msg = { id: reply, channelId: channel, reference: { messageId: ref },
  author: { id: lead, bot: true }, content: "synthetic lead answer", fetchReference: async () => refMessage };
await handler({ ...msg, reference: { messageId: "123456789012345699" } });
assert.equal(spoken.length, 0);
await handler({ ...msg, author: { id: owner, bot: false }, content: "phone-marker" });
assert.equal(edited, 1, "existing OkDori-owned edit");
await handler(msg);
assert.deepEqual(spoken, [{ text: msg.content, id: ref }]);
assert.equal(sent.length, 0);
bot.onSayResult({ ref, whole: true, fake: false });
bot.onCallEnd({ fake: false, voicemail: false });
assert.equal(sent.length, 0, "whole read should not leave a notice");
await handler(msg);
bot.onCallEnd({ fake: false, voicemail: false });
await setImmediate();
assert.equal(sent.pop().kind, "call_ended_note");
await handler(msg);
await bot.onVoicemail({ fake: false });
bot.onCallEnd({ fake: false, voicemail: true });
assert.equal(sent.pop().kind, "voicemail_text");
live = false;
refMessage.content = "형 통화 질문(통화 중 답 필요) (전화로 알림): synthetic";
await handler(msg);
assert.equal(sent[0].kind, "late_reply_notice");
assert.ok(sent[0].text.endsWith(`/${reply}`));
assert.equal(spoken.length, 3);
assert.equal(bot.waitingSays.length, 0);
assert.deepEqual(rings, []);
await bot.sayOnce("/fake-marker");
assert.equal(consumed, 1);
assert.deepEqual(rings, [], "a manual marker cannot ring for a question");
refMessage.content = "형 통화 지시: marker quoted in body (전화로 알림)";
await handler(msg);
assert.equal(sent.pop().kind, "late_reply_notice");
assert.deepEqual(rings, []);
refMessage.content = "형 통화 지시 (전화로 알림): synthetic";
await handler(msg);
await handler(msg);
assert.deepEqual(rings.map(([why]) => why), ["lead_reply"]);
assert.equal(sent.length, 1, "successful callback should not also post a late notice");
assert.deepEqual(bot.waitingSays.splice(0).map((s) => s.replyId), [reply]);
await bot.sayOnce("/fake-marker");
assert.equal(consumed, 2);
assert.deepEqual(rings.map(([why]) => why), ["lead_reply", "lead_reply"]);
bot.waitingSays.splice(0);
ringOk = false;
await handler(msg);
assert.equal(sent.pop().kind, "late_reply_notice");
assert.equal(bot.waitingSays.length, 0);
ringOk = true;
await bot.onRelayResult({ fake: false });
assert.equal(sent[1].kind, "relay_result");
assert.deepEqual(route, [{ id: notice, kind: "phone_relay_result", channel_id: channel }]);
assert.deepEqual(fallback, []);
await bot.onRelayResult({ fake: false, callback: true });
assert.equal(rings.at(-1)[0], "lead_reply");
assert.equal(sent.at(-1).kind, "relay_result");
console.log("PASS pinned deployed handlers: explicit callbacks, late question text-only, all four poster kinds, relay callback");
