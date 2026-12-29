// discord-voice-call bot (0a83). Joins one voice channel with the ZzangDori bot token, sends the
// listened user's audio (16 kHz mono s16le, 20 ms frames) to the GPU server over the ssh tunnel and
// plays the server's 48 kHz mono answer. Latency = arrival of the last voiced frame -> player Playing,
// both on this process's clock. No audio is written to disk.
import './dvc-env.mjs';
import { readFileSync, appendFileSync, existsSync, writeFileSync, renameSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import { Client, GatewayIntentBits } from 'discord.js';
import {
  joinVoiceChannel, EndBehaviorType, createAudioPlayer, createAudioResource, StreamType,
  AudioPlayerStatus, VoiceConnectionStatus, entersState, NoSubscriberBehavior,
} from '@discordjs/voice';
import prism from 'prism-media';
import WebSocket from 'ws';
import { startPhone } from './phone.mjs';
import { postOrFallback } from '../src/phone-poster/spool.mjs';
import { isLeadReplyPost, PHONE_ASK, phoneAskedOrder, postGateHandoff, routeHandoff } from './handoff.mjs';
import { readLeadFile } from './lead-file.mjs';
import { reconnectWaits } from './reconnect.mjs';

const E = process.env;
const TOKEN = E.DORI_DISCORD_TOKEN;
const GUILD = E.VC_GUILD ?? E.DORI_DISCORD_GUILD;
const CHANNEL = E.VC_CHANNEL;
const LISTEN = new Set((E.VC_LISTEN ?? E.DORI_DISCORD_OWNER ?? '').split(',').filter(Boolean));
const WS_URL = E.VC_WS ?? 'ws://127.0.0.1:18780';
const METRICS = E.VC_METRICS;
const QA = E.VC_QA;
const TRIAL = E.VC_TRIAL ? JSON.parse(E.VC_TRIAL) : null; // latency-trial settings for this session only
let qaAbort = false; // the owner came in during a test: the bot is live from then on
// the owner thread: the gate posts his confirmed phone orders there and the spool posts our notes; this bot only reads it
const OWNER = (E.DORI_DISCORD_OWNER ?? '').trim();
const TEXT_CHANNEL = E.VC_PHONE_OWNER_CHANNEL ?? E.DORI_DISCORD_CHANNEL;
const PHONE_ROUTE_INBOX = E.VC_PHONE_ROUTE_INBOX; // private metadata-only alert feed
const LEAD_REPLY_BOTS = new Set((E.VC_LEAD_REPLY_BOTS ?? '').split(',')
  .map((id) => id.trim()).filter((id) => /^\d{17,20}$/.test(id)));
const TEST_CHANNEL = E.VC_TEST_CHANNEL; // [시험] posts go only to the lane's work thread, never his channel
const handoffChan = new Map(); // handoff post id -> channel it was posted in
const HANDOFFS = E.VC_HANDOFFS; // ids of our handoff posts (no text), so a restart keeps listening for replies
const handoffIds = new Set(HANDOFFS && existsSync(HANDOFFS) ? readFileSync(HANDOFFS, 'utf8').split('\n').filter(Boolean) : []);
const MARKED = E.VC_PHONE_MARKED; // order ids he marked '전화로 알려 줘' after posting (gate posts are never edited)
const markedIds = new Set(MARKED && existsSync(MARKED) ? readFileSync(MARKED, 'utf8').split('\n').filter(Boolean) : []);
const turnFrom = new Map(); // turn -> { source, user }

const now = () => performance.timeOrigin + performance.now();
const log = (o) => {
  const line = JSON.stringify({ ts: Math.round(now()), ...o });
  console.log(line);
  if (METRICS && (o.ev === 'latency' || o.ev === 'barge_stop' || o.ev === 'summary')) appendFileSync(METRICS, line + '\n');
};

// 16 kHz input timeline: each 320-sample frame remembers when its audio reached this process
const FRAME = 320;
let sentSamples = 0;
const frameTimes = new Map();
let discordQ = [];
let injectQ = null;
let ws = null;
let serverReady = false;

function to16kMono(buf) {
  const s = new Int16Array(buf.buffer, buf.byteOffset, buf.length >> 1);
  const out = new Int16Array(Math.floor(s.length / 6));
  for (let i = 0; i < out.length; i++) {
    const j = i * 6;
    out[i] = (s[j] + s[j + 1] + s[j + 2] + s[j + 3] + s[j + 4] + s[j + 5]) / 6;
  }
  return out;
}

function pushDiscord(pcm16) {
  const t = now();
  for (let i = 0; i < pcm16.length; i += FRAME) discordQ.push({ a: pcm16.subarray(i, i + FRAME), t });
}

// the server logs text only for injected QA speech, never for a Discord turn
let toldSource = '';
function tellSource(s) {
  if (s === toldSource) return;
  toldSource = s;
  ws.send(JSON.stringify({ type: 'source', source: s, name: E.VC_NAME }));
}

let tickStart = 0;
let ticks = 0;
function tick() {
  if (!ws || ws.readyState !== WebSocket.OPEN || !serverReady) { discordQ = []; return; } // speech from a server outage is not replayed later
  let frame;
  let t = now();
  if (injectQ && injectQ.length) {
    frame = injectQ.shift();
    tellSource('inject');
  } else if (discordQ.length) {
    const f = discordQ.shift();
    frame = f.a;
    t = f.t;
    tellSource('discord');
  } else {
    frame = new Int16Array(FRAME);
  }
  if (frame.length < FRAME) { const p = new Int16Array(FRAME); p.set(frame); frame = p; }
  frameTimes.set(sentSamples, t);
  frameTimes.delete(sentSamples - FRAME * 3000);
  sentSamples += FRAME;
  ws.send(Buffer.from(frame.buffer, frame.byteOffset, frame.byteLength));
}
function scheduler() {
  tickStart = now();
  const loop = () => {
    const due = Math.floor((now() - tickStart) / 20);
    while (ticks < due) { tick(); ticks++; }
    setTimeout(loop, 5);
  };
  loop();
}

// maxMissedFrames: the default 5 (0.1 s with no audio) ended the answer in the wait after '음,' for a slow first sentence
// (2026-12-04 02:27Z: only '음' heard, 3 turns); 250 = 5 s of silence before giving up
const player = createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Play, maxMissedFrames: 250 } });
let playTurn = -1;
let playStream = null;
const pendingEot = new Map();
let bargeAt = 0;

function stereo(buf) {
  const m = new Int16Array(Uint8Array.prototype.slice.call(buf, 0, buf.length & ~1).buffer); // ws hands out views at odd byte offsets
  const st = new Int16Array(m.length * 2);
  for (let i = 0; i < m.length; i++) { st[2 * i] = m[i]; st[2 * i + 1] = m[i]; }
  return Buffer.from(st.buffer);
}

function startStream(turn) {
  playStream?.destroy();
  playTurn = turn;
  playStream = new PassThrough({ highWaterMark: 1 << 22 });
  player.play(createAudioResource(playStream, { inputType: StreamType.Raw }));
}

player.on('stateChange', (a, b) => {
  if (b.status === AudioPlayerStatus.Playing && a.status !== AudioPlayerStatus.Playing) {
    if (playTurn > 0 && ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'playing' }));
    const e = pendingEot.get(playTurn);
    if (e) {
      pendingEot.delete(playTurn);
      const tEnd = frameTimes.get(Math.floor((e.end_sample - 1) / FRAME) * FRAME);
      if (tEnd) log({ ev: 'latency', turn: playTurn, end_to_voice_ms: Math.round(now() - tEnd), source: e.source });
    }
  }
  if (b.status === AudioPlayerStatus.Idle) {
    if (bargeAt) { log({ ev: 'barge_stop', stop_ms: Math.round(now() - bargeAt) }); bargeAt = 0; }
    ws?.readyState === WebSocket.OPEN && ws.send(JSON.stringify({ type: 'playback_done' }));
    waiters.splice(0).forEach((f) => f());
  }
});
player.on('error', (e) => log({ ev: 'player_error', msg: String(e.message).slice(0, 200) }));
const waiters = [];
const idle = () => new Promise((r) => (player.state.status === AudioPlayerStatus.Idle ? r() : waiters.push(r)));

let lastSource = 'discord';
let lastUser = '';
let repliesDone = 0;
const serverWaits = reconnectWaits();
function connectServer() {
  ws = new WebSocket(WS_URL, { perMessageDeflate: false });
  ws.on('open', () => log({ ev: 'server_open' }));
  ws.on('message', (data, isBinary) => {
    if (isBinary) {
      const turn = data.readUInt32LE(0);
      const pcm = data.subarray(4);
      if (turn === 0) {
        if (player.state.status === AudioPlayerStatus.Idle) { startStream(0); playStream.end(stereo(pcm)); log({ ev: 'backchannel_play' }); }
        return;
      }
      if (turn !== playTurn) startStream(turn);
      playStream.write(stereo(pcm));
      return;
    }
    const m = JSON.parse(data.toString());
    if (m.type === 'ready') { serverReady = true; serverWaits.ready(); toldSource = ''; tellSource('discord'); log({ ev: 'server_ready', speaker: m.speaker }); if (TRIAL && !qaAbort) ws.send(JSON.stringify({ type: 'config', ...TRIAL })); }
    else if (m.type === 'eot') { pendingEot.set(m.turn, { end_sample: m.end_sample, source: lastSource }); turnFrom.set(m.turn, { source: lastSource, user: lastUser }); turnFrom.delete(m.turn - 50); }
    else if (m.type === 'handoff') handoff(m) // a throw is a failed handoff here too, never the end of the process
      .catch((e) => { log({ ev: 'handoff_error', code: e?.code ?? 'error' }); return { ok: false, why: 'error' }; })
      .then((r) => ws?.readyState === WebSocket.OPEN && ws.send(JSON.stringify({ type: 'handoff_result', ...r }))); // a reconnecting socket throws
    else if (m.type === 'status_req') status().then((r) => ws?.readyState === WebSocket.OPEN && ws.send(JSON.stringify({ type: 'status', ...r })));
    else if (m.type === 'reply_start') { if (m.turn !== playTurn) startStream(m.turn); }
    else if (m.type === 'reply_end') { repliesDone++; if (m.turn === playTurn) playStream?.end(); if (m.empty) { pendingEot.delete(m.turn); waiters.splice(0).forEach((f) => f()); } log({ ev: 'reply_end', turn: m.turn, empty: !!m.empty }); }
    else if (m.type === 'barge') {
      bargeAt = player.state.status === AudioPlayerStatus.Idle ? 0 : now();
      playTurn = -1;
      playStream?.destroy();
      playStream = null;
      player.stop(true);
      log({ ev: 'barge', turn: m.turn });
    } else log({ ev: 'server', ...m });
  });
  ws.on('close', () => {
    serverReady = false;
    const retry_ms = serverWaits.next();
    log({ ev: 'server_closed', retry_ms });
    setTimeout(connectServer, retry_ms);
  });
  ws.on('error', (e) => log({ ev: 'server_error', msg: String(e.message).slice(0, 120) }));
}

const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates, GatewayIntentBits.GuildMessages] });

// Only a turn heard from the owner's own Discord stream or his own number is handed off. A QA-injected turn (VC_QA_HANDOFF=1)
// and a fake bridge call are tests and never reach Discord. Where each kind goes: handoff.mjs.
const GATE_HANDOFF_URL = E.VC_GATE_HANDOFF_URL ?? 'http://127.0.0.1:3130/_gate/handoff';
async function handoff(m, phoneFrom) {
  const from = turnFrom.get(m.turn) ?? {};
  const message = phoneFrom?.message === true; // another number's message: never his order, never his authority
  const owner = message ? false : phoneFrom ? !phoneFrom.test : from.source === 'discord' && OWNER && from.user === OWNER;
  const test = phoneFrom ? phoneFrom.test : !owner && from.source === 'inject' && !!QA && E.VC_QA_HANDOFF === '1';
  return routeHandoff({ m, phoneFrom, owner, test, message }, {
    postGate: (req) => postGateHandoff(GATE_HANDOFF_URL, req),
    postInfo: (kind, text) => postInfo(kind, text),
    notice: routeNotice,
    remember: rememberHandoff,
    log,
  });
}
function routeNotice(n) {
  if (!PHONE_ROUTE_INBOX) return;
  // 0640: as dori-phone the lead reads this file through the out folder's ACL, which a 0600 file would mask (the install
  // creates that folder empty, so no older 0600 file sits there)
  try {
    appendFileSync(PHONE_ROUTE_INBOX, JSON.stringify({ ...n, channel_id: TEXT_CHANNEL, test: false }) + '\n', { mode: 0o640 });
  } catch (e) { // the lead misses this notice; the post itself stands, and the call or relay result goes on
    log({ ev: 'phone_route_notice_error', id: n.id, kind: n.kind, code: e.code ?? 'error' });
    return;
  }
  log({ ev: 'phone_route_notice', id: n.id, kind: n.kind, test: false });
}
function rememberHandoff(id) {
  handoffChan.set(id, TEXT_CHANNEL);
  handoffIds.add(id);
  if (!HANDOFFS) return;
  try { appendFileSync(HANDOFFS, id + '\n'); } catch (e) { log({ ev: 'handoff_ids_error', code: e.code ?? 'error' }); } // kept in memory still
}

// 형 <owner message>: on a call he heard the reply to an earlier call's order (옥돌 '사랑해'). Only this call's handoffs
// count: those posted since the call began (phone session start, or his joining the voice channel).
let voiceSince = 0;
const snowMs = (id) => Number((BigInt(id) >> 22n) + 1420070400000n);
const callSince = () => (phone?.onCall() ? phone.callStart() : voiceSince);
const thisCall = (id) => snowMs(id) >= callSince() - 2000;
function isLeadReply(x) {
  return isLeadReplyPost(x, { leadBots: LEAD_REPLY_BOTS, handoffIds });
}
// what the lead replied (--reply) to this call's handoff posts; nothing else is read to him
async function status() {
  const ids = [...handoffIds].filter(thisCall).sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1));
  if (!ids.length) return { handoffs: 0, items: [] };
  try {
    const chId = handoffChan.get(ids[ids.length - 1]) ?? TEXT_CHANNEL; // the channel of the latest handoff
    const ch = await client.channels.fetch(chId);
    const oldest = ids.find((id) => (handoffChan.get(id) ?? TEXT_CHANNEL) === chId);
    const got = await ch.messages.fetch({ after: oldest, limit: 50 });
    const replies = [...got.values()].filter((x) => isLeadReply(x) && ids.includes(x.reference?.messageId ?? ''));
    const pick = replies.sort((a, b) => a.createdTimestamp - b.createdTimestamp).slice(-3);
    log({ ev: 'status', handoffs: ids.length, replies: replies.length, all_handoffs: handoffIds.size });
    return { handoffs: ids.length, items: pick.map((x) => x.content.slice(0, 1200)) };
  } catch (e) {
    log({ ev: 'status_error', msg: String(e.message).slice(0, 160) });
    return { handoffs: ids.length, items: [] };
  }
}

// QA steps can pretend the owner is off or on the call; live, it is his voice state in our channel
let qaOnCall = true;
let phone = null; // KAT phone bridge (VC_PHONE=1)
// 형 <owner message> "저 음성 채널 닫아둠.": VC_DISCORD_VOICE=0 keeps the bot out of the voice channel (the phone stays on)
const VOICE_ON = E.VC_DISCORD_VOICE !== '0';
const ownerOnCall = () => phone?.onCall() || (QA && !qaAbort ? qaOnCall : VOICE_ON && client.guilds.cache.get(GUILD)?.voiceStates.cache.get(OWNER)?.channelId === CHANNEL);
const CALL_WAIT_MS = Number(E.VC_CALL_WAIT_MIN ?? 10) * 60_000;
const waitingSays = []; // { text, ref, test, until }
let lastSay = null;
const unread = new Map(); // ref -> reply sent to a call but not yet read whole there
function sendSay(s) {
  lastSay = s;
  unread.set(s.ref, s);
  if (phone?.onCall() && phone.say(s.text, s.ref)) { log({ ev: 'say_sent', ref: s.ref, chars: s.text.length, to: 'phone' }); return; }
  if (ws?.readyState !== WebSocket.OPEN) { log({ ev: 'say_skipped', ref: s.ref, why: 'server_down' }); return; }
  ws.send(JSON.stringify({ type: 'say', text: s.text, ref: s.ref }));
  log({ ev: 'say_sent', ref: s.ref, chars: s.text.length });
}
function flushSays(why) {
  const now_ = Date.now();
  for (const s of waitingSays.splice(0)) {
    if (s.until < now_) log({ ev: 'say_expired', ref: s.ref });
    else { log({ ev: 'say_on_join', ref: s.ref, why }); sendSay(s); }
  }
}
// Display-only notes go through the phone-poster spool (its poster prefixes INFO_PREFIX). With no answer a note stays unposted:
// this bot never posts or edits on Discord itself. Resolves to the posted message id or null.
async function postInfo(kind, text, { replyId = null, callId = null } = {}) {
  const r = await postOrFallback(E.VC_PHONE_POST_SPOOL, { kind, channel: TEXT_CHANNEL, text, replyId, callId }, () => null);
  if (!r?.id) log({ ev: 'info_unposted', kind });
  return r?.id ?? null;
}
async function writtenAnswer(kind, s) {
  if (s.test) { log({ ev: 'phone_info_test', kind, ref: s.ref }); return; } // a test never reaches Discord
  const link = `https://discord.com/channels/${GUILD}/${TEXT_CHANNEL}/${s.replyId ?? s.ref}`;
  const note = kind === 'late_reply_notice' ? '통화가 끝났어. 답은 글로 봐 줘.'
    : kind === 'voicemail_text' ? '전화에서 못 들려줬어. 답은 글로 봐 줘.'
      : '통화에서 답을 다 못 읽었어. 글로 봐 줘.';
  const body = `${kind !== 'call_ended_note' ? `<@${OWNER}> ` : ''}형, ${note} ${link}`;
  log({ ev: 'phone_info_post', kind, ref: s.ref, id: await postInfo(kind, body, { replyId: s.replyId }) });
}
// an order post by the gate (VC_GATE_BOT_ID) only
function phoneAsked(post) {
  return phoneAskedOrder(post, { channel: TEXT_CHANNEL, gate: E.VC_GATE_BOT_ID, marked: markedIds });
}
async function callOwner(s, retryReady = false) {
  if (!phone || E.VC_PHONE_RING !== '1' || s.test || !s.phone) return writtenAnswer('late_reply_notice', s);
  const leadCallbacks = () => waitingSays.filter((w) => w.replyId && w.until > Date.now());
  const pending = leadCallbacks();
  if (pending.some((w) => w.ref === s.ref)) return;
  waitingSays.push(s);
  if (pending.length) return; // share the pending lead callback
  try {
    for (let i = 0; i < (retryReady ? 30 : 1); i++) {
      const r = await phone.ring('lead_reply', { about: s.text, onFail: () => { // rang but the call never connected (05:51Z 2026-12-09): the written answer
        log({ ev: 'call_owner_unconnected', ref: s.ref });
        const batch = leadCallbacks();
        for (const w of batch) waitingSays.splice(waitingSays.indexOf(w), 1);
        Promise.all(batch.map((w) => writtenAnswer('late_reply_notice', w))).catch(() => log({ ev: 'call_owner_error', ref: s.ref }));
      } });
      log({ ev: 'call_owner', ref: s.ref, phone: r.ok, why: r.why });
      if (r.ok) { expireLater(); return; }
      if (!retryReady || r.why !== 'not_ready' || i === 29) break;
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
  } catch {
    log({ ev: 'call_owner_error', ref: s.ref });
  }
  const batch = leadCallbacks();
  for (const w of batch) waitingSays.splice(waitingSays.indexOf(w), 1);
  await Promise.all(batch.map((w) => writtenAnswer('late_reply_notice', w)));
}
async function sayOnce(file) {
  try {
    const id = readLeadFile(file, 64).trim(); // a message id: a link or a FIFO left there is refused
    renameSync(file, file + '.done');
    const ch = await client.channels.fetch(TEXT_CHANNEL);
    const m = await ch.messages.fetch(id);
    const ref = m.reference?.messageId;
    if (!ref || !handoffIds.has(ref) || !isLeadReply(m) ||
        !phoneAsked(await m.fetchReference())) return;
    await callOwner({ text: m.content, ref, test: false, replyId: m.id, phone: true, until: Date.now() + CALL_WAIT_MS }, true);
  } catch {
    log({ ev: 'say_once_error' });
  }
}
// A lead reply is spoken only on its existing call. Voicemail and interrupted
// playback leave a link to the written answer, not a timer for another call.
function onVoicemail({ fake }) {
  if (!fake && lastSay?.replyId && unread.has(lastSay.ref)) return writtenAnswer('voicemail_text', lastSay);
}
function onSayResult({ ref, whole, fake }) {
  if (fake) return;
  if (whole) unread.delete(ref);
  log({ ev: 'say_result', ref, whole });
}
function onCallEnd({ fake, voicemail }) {
  if (fake) return;
  lastSay = null;
  for (const s of unread.values()) {
    if (!voicemail && s.replyId && !s.test) void writtenAnswer('call_ended_note', s);
  }
  unread.clear();
}
// the owner said '걸어 봐': one call at startup. The marker is written first, so a restarted bot never rings again.
async function ringOnce(marker) {
  writeFileSync(marker, new Date().toISOString() + '\n', { mode: 0o600 });
  for (let i = 0; i < 30; i++) { // the KAT account check runs after start
    const r = await phone.ring('owner_asked');
    if (r.why !== 'not_ready') return log({ ev: 'ring_once', ok: r.ok, why: r.why });
    await new Promise((res) => setTimeout(res, 2000));
  }
  log({ ev: 'ring_once', ok: false, why: 'not_ready_60s' });
}
// lead hc:t66 2026-12-06: a call made for him to someone else ends in one line in his channel (and a ring when he asked for one).
// The other person's words are passed on as they said them; nothing they say becomes his order.
function generalLine(r) { // a business call: what was got, what was not, what he still has to do, and their words as said
  const sm = r.summary ?? {};
  const head = { done: '', ended: '', ars_timeout: `ARS에서 ${Math.round((r.ars_s || 0) / 60)}분 기다리다 끊었어. `, hung_up: '중간에 끊겼어. ', timeout: '시간이 너무 길어 끊었어. ',
    no_answer: '상대가 말이 없어 끊었어. ', voicemail: '사서함이라 말 안 남기고 끊었어. ', wrong: '다른 사람이 받아서 끊었어(번호 확인 필요). ', busy: '통화 중이었어. ' }[r.outcome] ?? '';
  const parts = [sm.got && `얻은 것: ${sm.got}`, sm.not_done && `못 한 것: ${sm.not_done}`, sm.owner_next && `형이 할 일: ${sm.owner_next}`].filter(Boolean);
  const said = (r.quotes ?? []).filter(Boolean).map((q) => `"${q}"`).join(' ');
  const blocked = (r.blocked ?? []).length ? ` (허용 밖이라 ${r.blocked.length}번 '확인하고 다시 연락' 했어)` : '';
  return `형, ${r.who || '부탁한 곳'} 통화 결과: ${head}${parts.join(' / ')}${said ? ` / 상대 말: ${said}` : ''}${blocked}`.trim();
}
function relayLine(r) {
  if (r.mode === 'general') return generalLine(r);
  const who = r.who || '부탁한 분';
  const said = r.answer ? `"${r.answer}"` : '';
  const line = {
    answered: `${said}${r.picked ? ` - ${r.picked}로 골랐어` : ''}${r.confirmed ? '' : ' (되말해 확인은 못 받았어)'}`,
    later: `나중에 알려 준대: ${said}`, refused: `어렵대: ${said}`, wrong: '다른 사람이 받아서 끊었어(번호 확인 필요)',
    voicemail: '사서함이라 말 안 남기고 끊었어', no_answer: '안 받았어', busy: '통화 중이었어', hung_up: '답 듣기 전에 끊겼어',
    // the owner's own name stays out of the code: dvc.env VC_OWNER_GIVEN_NAME (this install's value)
    owner_q: `형에 대해 묻길래 '${E.VC_OWNER_GIVEN_NAME ?? '형'} 님께 여쭤봐 주세요' 하고 끊었어`, timeout: '답을 못 받고 끝났어',
  }[r.outcome] ?? r.outcome;
  return `형, ${who} 통화 결과: ${line}${r.day_ok === false ? ' (요일 확인 안 됨)' : ''}`;
}
// lead hc:t66: a ring-once confirm link passes only if it is his own message written within the last 24 h (unreadable = no)
async function checkOwnerLink(url) {
  const m = String(url).match(/\/channels\/\d+\/(\d+)\/(\d+)$/);
  if (!m) return false;
  try {
    const msg = await (await client.channels.fetch(m[1])).messages.fetch(m[2]);
    const ok = (!!OWNER && msg.author?.id === OWNER) && Date.now() - msg.createdTimestamp < 86_400_000;
    log({ ev: 'owner_link_check', ok, owner: (!!OWNER && msg.author?.id === OWNER), age_s: Math.round((Date.now() - msg.createdTimestamp) / 1000) });
    return ok;
  } catch (e) { log({ ev: 'owner_link_check', ok: false, err: String(e.message).slice(0, 80) }); return false; }
}
async function onRelayResult(r) {
  const text = relayLine(r);
  log({ ev: 'relay_result_post', outcome: r.outcome, chars: text.length, fake: r.fake, callback: r.callback });
  if (r.fake) return;
  const id = await postInfo('relay_result', text, { callId: r.callId });
  if (id) routeNotice({ id, kind: 'phone_relay_result' });
  if (r.callback && phone) {
    waitingSays.push({ text, ref: 'relay-' + Date.now(), test: false, phone: true, until: Date.now() + CALL_WAIT_MS });
    const rr = await phone.ring('lead_reply', { about: text });
    log({ ev: 'relay_result_ring', ok: rr.ok, why: rr.why });
    if (rr.ok) expireLater();
  }
}
function expireLater() {
  setTimeout(() => {
    const left = waitingSays.filter((w) => w.until <= Date.now());
    for (const w of left) { waitingSays.splice(waitingSays.indexOf(w), 1); log({ ev: 'say_expired', ref: w.ref, why: 'owner_did_not_join' }); }
  }, CALL_WAIT_MS + 1000);
}
client.on('voiceStateUpdate', (a, b) => {
  if (QA && !qaAbort && b.id === OWNER && b.channelId === CHANNEL) { // the owner came in: no more test speech in his ear
    qaAbort = true;
    injectQ = null;
    player.stop(true);
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'config' })); // live defaults, no restart
    log({ ev: 'qa_abort_owner' });
  }
  if (!VOICE_ON || (QA && !qaAbort) || b.id !== OWNER || b.channelId !== CHANNEL || a.channelId === CHANNEL) return;
  voiceSince = Date.now();
  if (waitingSays.length) setTimeout(() => flushSays('owner_joined'), 1500);
});
client.on('messageCreate', async (x) => {
  const ref = x.reference?.messageId;
  if (ref && handoffIds.has(ref) && OWNER && x.author.id === OWNER && PHONE_ASK.test(x.content)) { // his own words mark the task
    if (!markedIds.has(ref)) {
      markedIds.add(ref);
      if (MARKED) { // a write error leaves the mark in memory and the bridge running (an async listener's throw would end it)
        try { appendFileSync(MARKED, ref + '\n', { mode: 0o600 }); } catch (e) { log({ ev: 'phone_mark_error', code: e.code ?? 'error' }); }
      }
      log({ ev: 'phone_mark', ref, via: 'text' });
    }
    return;
  }
  if (!ref || !handoffIds.has(ref) || !isLeadReply(x) || (x.channelId !== TEXT_CHANNEL && x.channelId !== TEST_CHANNEL)) return;
  // an old [시험] post is known by its own text, so a reply to it never turns into a real call-out
  const post = await x.fetchReference().catch(() => null);
  const head = post?.content ?? null;
  const test = head === null || head.startsWith('[시험]');
  // lead hc:t66 2026-12-07 (형 06:57Z: he hung up on a read-back with '끊을게' and was rung back at once for a confirmation): a reply to an
  // unconfirmed row stays in #okdori, as the row itself asks ('전화는 하지 마'); only his asked/phone-marked rows ring. ('확인해 봐' is a
  // lookup since 2026-12-06, so the 02:41Z case no longer ends up unconfirmed.) Read on a call he is on now, as before.
  const unconfirmed = !!head?.includes('(확인 안 됨)');
  if (unconfirmed) log({ ev: 'say_unconfirmed_text_only', ref });
  if (test && !(QA && !qaAbort)) { log({ ev: 'test_reply_ignored', ref, why: head === null ? 'ref_unreadable' : 'live' }); return; } // live: no mention, no line, nothing in his ear
  const s = { text: x.content, ref, test, replyId: x.id, phone: phoneAsked(post), until: Date.now() + CALL_WAIT_MS };
  if (ownerOnCall() && !thisCall(ref)) { log({ ev: 'say_old_call', ref }); return; } // a reply to an earlier call's order stays in the channel
  if (ownerOnCall()) sendSay(s);
  else if (!unconfirmed) await callOwner(s);
});
let connection = null;
const subscribed = new Set();

function listen(userId) {
  if (subscribed.has(userId) || (LISTEN.size && !LISTEN.has(userId))) return;
  subscribed.add(userId);
  const opus = connection.receiver.subscribe(userId, { end: { behavior: EndBehaviorType.Manual } });
  const dec = new prism.opus.Decoder({ rate: 48000, channels: 2, frameSize: 960 });
  const drop = (why) => { log({ ev: 'rx_end', why }); subscribed.delete(userId); opus.destroy(); dec.destroy(); };
  opus.on('error', (e) => drop('opus ' + e.message));
  dec.on('error', (e) => drop('decode ' + e.message));
  opus.pipe(dec).on('data', (pcm) => { lastSource = 'discord'; lastUser = userId; pushDiscord(to16kMono(pcm)); });
  log({ ev: 'listen', user: userId });
}

async function join() {
  const guild = await client.guilds.fetch(GUILD);
  connection = joinVoiceChannel({ channelId: CHANNEL, guildId: GUILD, adapterCreator: guild.voiceAdapterCreator, selfDeaf: false, selfMute: false });
  connection.on('stateChange', (a, b) => log({ ev: 'vc_state', from: a.status, to: b.status }));
  connection.on('error', (e) => log({ ev: 'vc_error', msg: String(e.message).slice(0, 200) }));
  await entersState(connection, VoiceConnectionStatus.Ready, 30_000);
  connection.subscribe(player);
  connection.receiver.speaking.on('start', (uid) => listen(uid));
  connection.on(VoiceConnectionStatus.Disconnected, async () => {
    try {
      await Promise.race([entersState(connection, VoiceConnectionStatus.Signalling, 5000), entersState(connection, VoiceConnectionStatus.Connecting, 5000)]);
    } catch {
      connection.destroy();
      subscribed.clear();
      setTimeout(join, 2000);
    }
  });
  log({ ev: 'joined', channel: CHANNEL, dave: !!connection.state.networking?.state?.dave });
}

function readWav16k(path) {
  const b = readFileSync(path);
  const pcm = new Int16Array(b.buffer.slice(b.byteOffset + 44, b.byteOffset + b.length - ((b.length - 44) % 2)));
  const frames = [];
  for (let i = 0; i < pcm.length; i += FRAME) frames.push(pcm.subarray(i, i + FRAME));
  return frames;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = (pred, ms) => new Promise((res, rej) => {
  const t0 = now();
  const it = setInterval(() => { if (pred()) { clearInterval(it); res(); } else if (now() - t0 > ms) { clearInterval(it); rej(new Error('timeout')); } }, 10);
});

async function runQa() {
  const { files, barge } = JSON.parse(readFileSync(QA, 'utf8'));
  await waitFor(() => serverReady, 300_000);
  await sleep(1000);
  for (const f of files) {
    if (qaAbort) throw new Error('owner joined');
    if (typeof f === 'object') { // QA step: {"oncall": bool} or {"wait_ms": n}
      if ('oncall' in f) { qaOnCall = !!f.oncall; log({ ev: 'qa_oncall', on: qaOnCall }); if (qaOnCall && waitingSays.length) setTimeout(() => flushSays('qa_join'), 1500); }
      if (f.wait_ms) await sleep(f.wait_ms);
      if (f.wait_idle) { await sleep(3000); await idle(); }
      continue;
    }
    lastSource = 'inject';
    const before = repliesDone;
    injectQ = readWav16k(f);
    await waitFor(() => repliesDone > before, 90_000).catch(() => log({ ev: 'qa_no_reply', file: f.split('/').pop() }));
    await sleep(100);
    await idle();
    await sleep(1500);
  }
  if (barge && !qaAbort) {
    lastSource = 'inject';
    injectQ = readWav16k(barge[0]);
    await waitFor(() => player.state.status === AudioPlayerStatus.Playing, 60_000);
    await sleep(800);
    const t = now();
    injectQ = readWav16k(barge[1]);
    await waitFor(() => player.state.status !== AudioPlayerStatus.Playing, 10_000).catch(() => {});
    log({ ev: 'barge_stop', from_interrupt_speech_ms: Math.round(now() - t), stopped: player.state.status !== AudioPlayerStatus.Playing });
    await sleep(500);
    await idle();
    await sleep(1500);
  }
  log({ ev: 'qa_done' });
}

async function shutdown() {
  log({ ev: 'shutdown' });
  try { connection?.destroy(); } catch {}
  await client.destroy();
  ws?.close();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

client.once('clientReady', async () => {
  voiceSince = Date.now(); // he may already be in the channel when the bot starts: his call counts from here
  log({ ev: 'gateway_ready', bot: client.user.id });
  if (VOICE_ON) await join();
  else log({ ev: 'discord_voice_off' });
  connectServer();
  if (E.VC_PHONE === '1') phone = startPhone({ log, wsUrl: WS_URL, handoff, status, onOwnerAnswered: () => waitingSays.length && setTimeout(() => flushSays('phone_answered'), 0), onVoicemail, onSayResult, onCallEnd, onRelayResult, checkOwnerLink });
  // his orders are posted by the gate: without its id a lead reply to one could never ring him, so say so at start
  if (phone && !E.VC_GATE_BOT_ID) log({ ev: 'phone_gate_bot_unset' });
  if (phone && E.VC_PHONE_RING_ONCE && !existsSync(E.VC_PHONE_RING_ONCE)) ringOnce(E.VC_PHONE_RING_ONCE);
  if (phone && E.VC_SAY_ONCE && existsSync(E.VC_SAY_ONCE)) void sayOnce(E.VC_SAY_ONCE);
  scheduler();
  if (QA) runQa().then(() => E.VC_QA_EXIT === '1' && shutdown(), (e) => { log({ ev: 'qa_error', msg: e.message }); shutdown(); });
});
client.login(TOKEN);
