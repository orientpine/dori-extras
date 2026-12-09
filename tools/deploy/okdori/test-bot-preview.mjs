import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { setImmediate } from "node:timers/promises";

// Input is the patched source, never a running bot, env file, or log.
const source = readFileSync(0, "utf8");
function block(start, end) {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from, "expected deployed code block missing");
  return source.slice(from, to);
}
const boot = new Function("f", `
  const {client, phone, postOrFallback, onCall, log, route, spoken, rings} = f;
  const E = {VC_PHONE_POST_SPOOL: '/fake', VC_PHONE_RING: '1'};
  const TEXT_CHANNEL = f.channel, TEST_CHANNEL = 'qa', GUILD = 'synthetic', OWNER = f.owner;
  const LEAD_REPLY_BOTS = new Set([f.lead]), PHONE_ASK = /phone-marker/, PHONE_MARK = 'phone-marker';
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
  return { onCallEnd, onRelayResult, onSayResult, onVoicemail, waitingSays };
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
let edited = 0;
const sent = [], spoken = [], rings = [], route = [], fallback = [];
const f = {
  channel, owner, ref, lead, spoken, rings, route, log: () => {}, onCall: () => live,
  phone: {
    onCall: () => live,
    say: (text, id) => { spoken.push({ text, id }); return true; },
    ring: async (...args) => { rings.push(args); return { ok: true }; },
  },
  client: {
    user: { id: okdori },
    on: (_, fn) => { handler = fn; },
    channels: { fetch: async () => ({ send: async (body) => { fallback.push(body); return { id: notice }; } }) },
  },
  postOrFallback: async (_, job) => { sent.push(job); return { id: notice }; },
};
const bot = boot(f);
const refMessage = { author: { id: okdori }, content: "형 통화 지시: synthetic",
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
await handler(msg);
assert.equal(sent[0].kind, "late_reply_notice");
assert.ok(sent[0].text.endsWith(`/${reply}`));
assert.equal(spoken.length, 3);
assert.equal(bot.waitingSays.length, 0);
assert.deepEqual(rings, []);
await bot.onRelayResult({ fake: false });
assert.equal(sent[1].kind, "relay_result");
assert.deepEqual(route, [{ id: notice, kind: "phone_relay_result", channel_id: channel }]);
assert.deepEqual(fallback, []);
console.log("PASS deployed handlers: OkDori edit, live read, whole read, interruption, voicemail, late/no ring, relay receipt");
