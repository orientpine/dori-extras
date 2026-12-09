// Phone bridge for the voice-call bot (KAT Cloud media stream, lead OK hc:t5r).
// KAT rings the owner's phone (OWNER_PHONE in ~/.dori/secrets/kat.env is the only number this code dials)
// and, when he answers, connects as a WebSocket client to our one funnel path. Each call gets its own
// session on the GPU server, the same protocol the Discord side uses. No audio or text is written
// anywhere; the only file is the list of ring times for the hourly/daily cap. Secrets are never logged.
import './dvc-env.mjs';
import http from 'node:http';
import { EchoFit } from './aec.mjs';
import { confirmedOrder, pendingReadback } from './handoff.mjs';
import { streamGuard } from './stream-guard.mjs';
import { readLeadFile, writeLeadFile } from './lead-file.mjs';
import { createHmac, createHash, timingSafeEqual, randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync, unlinkSync, appendFileSync, mkdirSync } from 'node:fs';
import WebSocket, { WebSocketServer } from 'ws';

const E = process.env;
// 형 <owner message>: on the phone the dori should know what it knows on Discord. Its lead keeps a short pack (VC_KNOW_FILE,
// <= 3000 chars, first line 'updated: <ISO>'; 0640 in the in folder, whose ACL is how this bridge reads it); it goes to the
// answer model at each owner call's start. Log: numbers only.
const KNOW_FILE = E.VC_KNOW_FILE;
function knowPack() {
  if (!KNOW_FILE) return null;
  let raw;
  try { raw = readLeadFile(KNOW_FILE, 65_536); } catch { return null; } // none, a link, or not a small regular file
  const head = raw.match(/^updated:\s*(\S+)\s*\n/);
  const at = head ? Date.parse(head[1]) : NaN;
  const text = (head ? raw.slice(head[0].length) : raw).trim().slice(0, 3000);
  return text ? { text, ageMin: Number.isFinite(at) ? Math.round((Date.now() - at) / 60000) : null } : null;
}
// 형 06:15:57Z call: '아까 전화 왜 했어?' got a made-up reason. Our own calls of the last 24 h go into the call pack.
const OUT_CALLS = E.VC_PHONE_OUT_CALLS ?? `${E.HOME}/.cache/dori-scratch/discord-voice-call/run/out-calls.json`;
const OUT_WHY = { lead_reply: '형이 맡긴 일의 답을 읽어 드리려고', owner_asked: '형이 걸어 달라고 해서', owner_asked_story: '형이 이야기 들려 달라고 해서', oneshot: '형이 시킨 말을 전하려고', manual: '시험으로' };
function outCalls() {
  try { return JSON.parse(readFileSync(OUT_CALLS, 'utf8')).filter((c) => Date.now() - c.at < 86_400_000); } catch { return []; }
}
function saveOutCalls(list) { writeFileSync(OUT_CALLS, JSON.stringify(list), { mode: 0o600 }); }
function outCallLines() {
  return outCalls().map((c) => {
    const k = new Date(c.at + 9 * 3_600_000);
    const hm = `${k.getUTCMonth() + 1}/${k.getUTCDate()} ${String(k.getUTCHours()).padStart(2, '0')}:${String(k.getUTCMinutes()).padStart(2, '0')}`;
    return `[옥돌이 건 전화] ${hm} ${c.to4 ? '끝번호 ' + c.to4 + '에' : '형에게'}: ${OUT_WHY[c.why] ?? c.why}${c.about ? ' (' + c.about + ')' : ''} - ${c.answered ? '받음' : '안 받음'}`;
  }).join('\n');
}
// lead hc:t66 2026-12-06 (형 08:14Z): a call for him to someone else asks, books or passes on and brings the answer back. It is placed
// only with his say-so (his message link, or his '응' on a call), at most twice a day to one number, never recorded.
const PROXY_MODES = new Set(['ask', 'schedule', 'convey', 'general']);
// a business call's plan (형 12:11Z): what to get, what of him may be said, what the call may decide; kept only in memory for the call
function cleanPlan(p) {
  if (!p || typeof p !== 'object' || !String(p.goal ?? '').trim()) return null;
  const str = (v, n) => String(v ?? '').trim().slice(0, n);
  const share = {}; for (const k of ['name', 'phone', 'email', 'org', 'title']) if (p.share?.[k]) share[k] = str(p.share[k], 60);
  const d = p.decide ?? {};
  const decide = { book: !!d.book, change: !!d.change, cancel: !!d.cancel, ...(Array.isArray(d.times) ? { times: d.times.map((t) => str(t, 20)).slice(0, 6) } : {}),
    ...(Number(d.max_price) > 0 ? { max_price: Math.floor(Number(d.max_price)) } : {}), ...(d.note ? { note: str(d.note, 200) } : {}) };
  return { who: str(p.who, 40), goal: str(p.goal, 300), share, decide, ...(p.owner_org ? { owner_org: str(p.owner_org, 40) } : {}),
    ...(p.ars ? { ars: str(p.ars, 120) } : {}), ...(p.ars_path ? { ars_path: str(p.ars_path, 16) } : {}) };
}
const OWNER_OK = /^(?:https:\/\/discord\.com\/channels\/\d+\/\d+\/\d+|owner_yes:[\w-]{8,})$/;
const numHash = (n) => createHash('sha256').update('dvc:' + n).digest('hex').slice(0, 16);
const KO_DAY = '일월화수목금토';
function freeSlots(pack, from, days = 5, want = 3) {
  const busy = {};
  for (const ln of (pack ?? '').split('\n')) {
    const m = ln.match(/^\[일정\]\s*(\d{1,2})\/(\d{1,2})(?:\([^)]*\))?\s*(?:(\d{1,2}):(\d{2})(?:\s*~\s*(\d{1,2}):(\d{2}))?)?/);
    if (!m || m[3] === undefined) continue;
    const key = `${+m[1]}/${+m[2]}`, a = +m[3] * 60 + +m[4], b = m[5] !== undefined ? +m[5] * 60 + +m[6] : a + 60;
    (busy[key] ??= []).push([a, b]);
  }
  const out = [];
  const d0 = from ? new Date(from + 'T00:00:00+09:00') : new Date(Date.now() + 9 * 3_600_000 + 86_400_000);
  for (let i = 0; out.length < want && i < days + 4; i++) {
    const d = new Date(d0.getTime() + i * 86_400_000), k = new Date(d.getTime() + 9 * 3_600_000);
    const wd = k.getUTCDay();
    if (wd === 0 || wd === 6) continue;
    const key = `${k.getUTCMonth() + 1}/${k.getUTCDate()}`;
    const h = [10, 14, 15, 16, 11].find((x) => !(busy[key] ?? []).some(([a, b]) => x * 60 < b && x * 60 + 60 > a));
    if (h !== undefined) out.push(`${k.getUTCMonth() + 1}월 ${k.getUTCDate()}일 ${KO_DAY[wd]}요일 ${h < 12 ? '오전 ' + h : '오후 ' + (h - 12)}시`);
  }
  return out;
}
const API = 'https://api.katcloud.kr';
const PORT = Number(E.VC_PHONE_PORT ?? 8793); // funnel target, 127.0.0.1 only
const INBOUND = E.VC_PHONE_INBOUND === '1'; // answer his calls to our KAT number (lead OK hc:t5r, after (B))
const CTL_PORT = Number(E.VC_PHONE_CTL_PORT ?? 8794); // local control (ring, fake call), never funneled
const PUBLIC = E.VC_PHONE_PUBLIC; // wss://<host> the funnel serves
const TOKEN = E.VC_PHONE_TOKEN ?? ''; // secret path segment, >= 32 random bytes
const RINGS = E.VC_PHONE_RINGS; // ring timestamps (ms), for the caps
const FAKE_SECRET = E.VC_PHONE_FAKE_SECRET ?? ''; // local bridge test without KAT
const PER_HOUR = 3;
const PER_DAY = 10;
const BARGE_RMS = Number(E.VC_PHONE_BARGE_RMS ?? 1000); // owner voice level that stops our answer (a silent line is near 0)
const BARGE_FRAMES = 12; // 240 ms of it within the last BARGE_WINDOW frames: a soft syllable no longer restarts the count (2.06 s stops)
const BARGE_WINDOW = 16;
// 형 <owner message> "다른 노이즈도 내 목소리로 인식해가지고 말을 끊는": loudness alone no longer stops us; the server confirms
// speech with words (VAD + a quick transcript) and we stop when both agree. '0' = loudness alone, as before.
const BARGE_CHECK = E.VC_PHONE_BARGE_CHECK === '1';
// One call to a number the owner named (owner_call 733fe56b, lead hc:t5r): the lead writes {to, message} to this 0600 file,
// POST /ring-once reads and deletes it (one call, then the exception is gone). The callee's words are notes, never orders.
const ONESHOT = E.VC_PHONE_ONESHOT ?? `${E.HOME}/.cache/dori-scratch/discord-voice-call/run/oneshot.json`;
// Another number calling our 070 (lead hc:t5r, ledger call-owner-authority): answered only to take a message, passed on as
// one row to the lead (owner false, last 4 digits). Nothing they say is an order or gets an answer about him.
const MESSAGE = E.VC_PHONE_MESSAGE === '1';
const MESSAGE_ASK = E.VC_MESSAGE_ASK;
const MESSAGE_MAX_HOUR = 6;
const messageAt = [];
const RELAY_NOTES = E.VC_PHONE_RELAY_NOTES ?? `${E.HOME}/.cache/dori-scratch/discord-voice-call/run/relay-notes.jsonl`; // 0640 like the route inbox
const ECHO_RES_RATIO = Number(E.VC_PHONE_ECHO_RES_RATIO ?? 0.1); // what is left once our echo is taken out (live: 5-7 left of a 0.2 echo)
// fixed hellos voiced once ahead of time (48 kHz s16 mono from the live TTS voice, pinned in app/); a missing file means no hello
const GREET_TURN = -2;
// texts from dvc.env (VC_GREET_*); a pinned clip is played only while its greet-*.txt says the same, so a new name never plays an old voice
const GREETS = Object.fromEntries([['in', E.VC_GREET_IN], ['out', E.VC_GREET_OUT], ['ask', E.VC_GREET_ASK]].map(([k, text]) => {
  const f = new URL(`./greet-${k}.pcm`, import.meta.url);
  const said = new URL(`./greet-${k}.txt`, import.meta.url);
  return [k, text && existsSync(f) && existsSync(said) && readFileSync(said, 'utf8').trim() === text ? { text, pcm: readFileSync(f) } : null];
}));
// 2026-12-04 00:13Z: 형 called while the 644d server restarted; the bridge hung up 0.45 s in, mid-hello. Now the line holds:
// '잠깐만.' once, a new try every 2 s for up to 20 s, else 'can't connect, call again' and only then the hang-up.
const LINE_CLIP = Object.fromEntries(['wait', 'noconn'].map((k) => {
  const f = new URL(`./${k}.pcm`, import.meta.url);
  return [k, existsSync(f) ? readFileSync(f) : null];
}));
const RECONNECT_MS = Number(E.VC_PHONE_RECONNECT_MS ?? 10000); // lead hc:t66 2026-12-07: '잠깐만요, 금방 연결할게요.' once, past 10 s '잠시 뒤 다시 걸게요' and a callback
const CALLBACK_WAIT_MS = Number(E.VC_PHONE_CALLBACK_WAIT_MS ?? 300000);
const ECHO_RATIO = Number(E.VC_PHONE_ECHO_RATIO ?? 0.2); // 0.35 missed 3/4 cut-ins; 0.2 holds -20 dB echo (phones with echo cancel leak far less) // and louder than this share of what we are playing then: leaked echo of our answer stays below it

// G.711 mu-law
const ULAW_DEC = new Int16Array(256);
for (let i = 0; i < 256; i++) {
  const u = ~i & 0xff;
  const s = (((u & 0x0f) << 3) + 0x84) << ((u >> 4) & 7);
  ULAW_DEC[i] = u & 0x80 ? 0x84 - s : s - 0x84;
}
// 형 05:03Z 2026-12-05 "목소리가 처지는 건 전화로 하면 어쩔 수 없는 현상인가": 48 kHz -> 8 kHz was a 6-sample average
// (dull top of the phone band, 4-8 kHz folded back as hiss). A 191-tap low-pass (3.4 kHz) with +5 dB at 2-3.4 kHz
// instead: 20 sentences through 8 kHz u-law, centroid 1168 -> 1273 Hz, whisper CER 0.185 -> 0.115, pitch same; ~2 ms delay.
const PHONE_FIR = Float64Array.from([0,4.2e-7,-4e-8,-0.00000399,-0.00001257,-0.00002394,-0.0000331,-0.00003308,-0.0000176,0.00001567,0.00006246,0.00011107,0.00014411,0.00014302,0.00009424,-0.00000433,-0.00013915,-0.00028065,-0.00038808,-0.00041901,-0.0003418,-0.00014786,0.00014015,0.00046726,0.00075433,0.00091477,0.00087684,0.00060651,0.00012445,-0.00048844,-0.00110067,-0.00155503,-0.00170471,-0.00145316,-0.0007878,0.0002022,0.00133102,0.0023466,0.00298241,0.0030207,0.00235308,0.00102301,-0.00076284,-0.00266132,-0.00425605,-0.0051464,-0.00504392,-0.00385356,-0.00171852,0.00098653,0.00371801,0.00587296,0.00692457,0.00655393,0.00474599,0.00182299,-0.00159948,-0.00473144,-0.00678192,-0.00715136,-0.0055986,-0.00234005,0.00195041,0.00625178,0.00940301,0.01036868,0.00850788,0.00378333,-0.00314452,-0.01097408,-0.01797449,-0.02232321,-0.02250798,-0.01771115,-0.00808933,0.00512456,0.01973919,0.03294192,0.0418076,0.04389131,0.03779139,0.02356519,0.00289985,-0.02101834,-0.04393663,-0.0612118,-0.06861878,-0.06314876,-0.04364668,-0.01116056,0.03107728,0.07805146,0.12369162,0.16180947,0.18708535,0.19593238,0.18708535,0.16180947,0.12369162,0.07805146,0.03107728,-0.01116056,-0.04364668,-0.06314876,-0.06861878,-0.0612118,-0.04393663,-0.02101834,0.00289985,0.02356519,0.03779139,0.04389131,0.0418076,0.03294192,0.01973919,0.00512456,-0.00808933,-0.01771115,-0.02250798,-0.02232321,-0.01797449,-0.01097408,-0.00314452,0.00378333,0.00850788,0.01036868,0.00940301,0.00625178,0.00195041,-0.00234005,-0.0055986,-0.00715136,-0.00678192,-0.00473144,-0.00159948,0.00182299,0.00474599,0.00655393,0.00692457,0.00587296,0.00371801,0.00098653,-0.00171852,-0.00385356,-0.00504392,-0.0051464,-0.00425605,-0.00266132,-0.00076284,0.00102301,0.00235308,0.0030207,0.00298241,0.0023466,0.00133102,0.0002022,-0.0007878,-0.00145316,-0.00170471,-0.00155503,-0.00110067,-0.00048844,0.00012445,0.00060651,0.00087684,0.00091477,0.00075433,0.00046726,0.00014015,-0.00014786,-0.0003418,-0.00041901,-0.00038808,-0.00028065,-0.00013915,-0.00000433,0.00009424,0.00014302,0.00014411,0.00011107,0.00006246,0.00001567,-0.0000176,-0.00003308,-0.0000331,-0.00002394,-0.00001257,-0.00000399,-4e-8,4.2e-7,0]);

// 형 06:46Z 2026-12-05 '대화 한거 몇개 다 녹음해서 디버깅하는데 써' (lead hc:t66): his own-number calls only, while VC_REC_LEFT counts
// calls left: both sides (u-law 8 kHz, wall-clock aligned) and each turn's words, in a 0700 folder; other numbers never recorded.
const REC_DIR = E.VC_REC_DIR ?? '', REC_LEFT = E.VC_REC_LEFT ?? '';
function recLeft() { try { return Number(readLeadFile(REC_LEFT, 64).trim()) || 0; } catch { return 0; } }
function recWav(chunks) {
  const len = chunks.reduce((m, [o, b]) => Math.max(m, o + b.length), 0);
  const data = Buffer.alloc(len, 0xff);
  for (const [o, b] of chunks) if (o >= 0) b.copy(data, o);
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + len, 4); h.write('WAVE', 8); h.write('fmt ', 12); h.writeUInt32LE(16, 16);
  h.writeUInt16LE(7, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(8000, 24); h.writeUInt32LE(8000, 28); h.writeUInt16LE(1, 32); h.writeUInt16LE(8, 34);
  h.write('data', 36); h.writeUInt32LE(len, 40);
  return Buffer.concat([h, data]);
}

function ulawEnc(x) {
  let s = x;
  const sign = s < 0 ? 0x80 : 0;
  if (sign) s = -s;
  if (s > 32635) s = 32635;
  s += 0x84;
  let exp = 7;
  for (let m = 0x4000; (s & m) === 0 && exp > 0; m >>= 1) exp--;
  return ~(sign | (exp << 4) | ((s >> (exp + 3)) & 0x0f)) & 0xff;
}

function readEnv(path) {
  const out = {};
  if (!existsSync(path)) return out;
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const m = line.match(/^\s*(?:export\s+)?([A-Z_\\]+)\s*=\s*"?([^"\n]*?)"?\s*$/); // names pasted from chat may read KAT\_API\_KEY
    if (m) out[m[1].replace(/\\/g, '')] = m[2].trim();
  }
  return out;
}

export function startPhone({ log, wsUrl, handoff, status, onOwnerAnswered, onVoicemail, onSayResult, onCallEnd, onRelayResult, checkOwnerLink }) {
  // a handoff that throws (a file the bridge could not write, say) is a failed handoff: the call hears the failure line and
  // the bridge keeps running, where an unhandled rejection would end the process mid-call
  const failed = (e) => { log({ ev: 'phone_handoff_error', code: e?.code ?? 'error' }); return { ok: false, why: 'error' }; };
  // lead hc:t66: 'owner_yes:<call id>' counts only for a call on his number (answered) where he said yes to a job in that call
  const ownerYes = new Map();
  async function confirmOk(c) {
    const v = String(c ?? '');
    if (!OWNER_OK.test(v)) return false;
    if (v.startsWith('owner_yes:')) { const t = ownerYes.get(v.slice(10)); return !!t && Date.now() - t < 86_400_000; }
    try { return !!(await checkOwnerLink?.(v)); } catch { return false; } // the bot reads the message: his, within 24 h
  }
  const kat = readEnv(E.VC_KAT_ENV);
  const owner = (kat.OWNER_PHONE ?? '').replace(/[^0-9]/g, '');
  let group = null; // { id, phone }
  let secret = FAKE_SECRET;
  let ready = false; // KAT checks passed: recording off, outbound notice off, secret known
  const calls = new Map(); // callId -> { until, fake }
  const sessions = new Set();
  const busy = (fake) => [...sessions].some((x) => x.fake === fake); // a fake test call only blocks fake calls
  const deferred = []; // calls asked for while on a call: { at, why, opts }
  const kfetch = async (path, init = {}) => {
    const r = await fetch(API + path, { ...init, headers: { 'x-api-key': kat.KAT_API_KEY, 'content-type': 'application/json', ...(init.headers ?? {}) } });
    const j = await r.json().catch(() => ({}));
    return { status: r.status, body: j?.result ?? j };
  };

  async function katInit() {
    if (!kat.KAT_API_KEY || !owner) { log({ ev: 'phone_kat', ok: false, why: 'no_key_or_phone' }); return; }
    try {
      const g = await kfetch('/group');
      const first = Array.isArray(g.body) ? g.body[0] : null;
      if (!first) { log({ ev: 'phone_kat', ok: false, why: 'group', status: g.status }); return; }
      group = { id: first.id, phone: first.phoneNumber };
      const ann = await kfetch(`/group/${group.id}/call-announcement`);
      const sec = await kfetch(`/group/${group.id}/webhook/secret`);
      const acct = await kfetch('/webhook/secret');
      const pick = (b) => (JSON.stringify(b ?? null).match(/whsec_[A-Za-z0-9_\-]+/) ?? [])[0];
      if (!FAKE_SECRET) secret = pick(sec.body) ?? pick(acct.body) ?? '';
      const recording = first.recordingEnabled === true;
      const notice = ann.body?.outbound?.enabled === true;
      const inNotice = INBOUND && ann.body?.inbound?.enabled === true; // he calls in: no recording notice either
      ready = !recording && !notice && !inNotice && !!secret;
      log({ ev: 'phone_kat', ok: ready, recording, outbound_notice: notice, inbound: INBOUND, inbound_notice: inNotice, secret: !!secret, secret_scope: pick(sec.body) ? 'project' : 'account' });
    } catch (e) {
      log({ ev: 'phone_kat', ok: false, why: String(e.message).slice(0, 120) });
    }
  }

  function ringTimes() {
    try { return JSON.parse(readFileSync(RINGS, 'utf8')); } catch { return []; }
  }

  // 형's own call that could not reach the 644d server: once it answers 'ready' again he is called back (ring keeps its caps)
  function callBackWhenUp(fake) {
    const t0 = Date.now();
    const tryOnce = () => {
      if (Date.now() - t0 > CALLBACK_WAIT_MS) { log({ ev: 'phone_callback_gaveup', fake }); return; }
      const ws = new WebSocket(wsUrl, { perMessageDeflate: false });
      let up = false;
      ws.on('message', (raw) => { try { if (JSON.parse(raw.toString()).type === 'ready') { up = true; ws.close(); } } catch { /* not the ready line */ } });
      ws.on('error', () => {});
      ws.on('close', () => {
        if (!up) { setTimeout(tryOnce, 3000); return; }
        log({ ev: 'phone_callback_due', after_ms: Date.now() - t0, fake });
        if (!fake) ring('server_back');
      });
    };
    setTimeout(tryOnce, 3000);
  }

  // dial the owner's phone; callers fall back to a text post when this returns ok:false
  async function ring(why, opts = {}) {
    const t = Date.now();
    const past = ringTimes().filter((x) => t - x < 86_400_000);
    if (!ready || !group || !PUBLIC || !TOKEN) return { ok: false, why: 'not_ready' };
    // only a Korean mobile that is not our own KAT line (2026-12-03: OWNER_PHONE held the group's 070, KAT dialled itself)
    const to = opts.to ?? owner;
    const ours = String(group.phone ?? '').replace(/[^0-9]/g, '');
    if (opts.to ? !/^0\d{8,10}$/.test(to) || to === ours : !/^01\d{8,9}$/.test(owner) || owner === ours) {
      log({ ev: 'phone_ring', ok: false, why: opts.to ? 'oneshot_number_bad' : 'owner_phone_not_mobile' });
      return { ok: false, why: opts.to ? 'oneshot_number_bad' : 'owner_phone_not_mobile' };
    }
    if (busy(false)) { // 형 <owner message> "전화는 한번에 한 통화만": placed once this call ends
      while (deferred.length && t - deferred[0].at > 900_000) deferred.shift();
      if (deferred.length >= 3) return { ok: false, why: 'on_call' };
      deferred.push({ at: t, why, opts });
      log({ ev: 'phone_busy', dir: 'out', deferred: deferred.length });
      return { ok: true, deferred: true };
    }
    if (past.filter((x) => t - x < 3_600_000).length >= PER_HOUR || past.length >= PER_DAY) {
      log({ ev: 'phone_ring', ok: false, why: 'cap', hour: past.filter((x) => t - x < 3_600_000).length, day: past.length });
      return { ok: false, why: 'cap' };
    }
    writeFileSync(RINGS, JSON.stringify([...past, t]), { mode: 0o600 });
    const r = await kfetch(`/group/${group.id}/media-stream/calls`, {
      method: 'POST',
      headers: { 'Idempotency-Key': randomUUID() },
      body: JSON.stringify({ from: group.phone, to, streamUrl: `${PUBLIC}/kat/${TOKEN}`, codec: 'PCMU', timeLimit: 900 }),
    }).catch((e) => ({ status: 0, body: { message: e.message } }));
    const ok = r.status === 202 && !!r.body?.callId;
    if (ok) calls.set(r.body.callId, { until: t + 180_000, fake: false, story: opts.story, relay: opts.relay, proxy: opts.proxy });
    if (ok && opts.proxy) setTimeout(async () => { // a proxy call nobody picked up never reaches the bridge: ask KAT how it ended
      if (!calls.has(r.body.callId)) return;
      const st = await kfetch(`/group/${group.id}/media-stream/calls/${r.body.callId}`).catch(() => null);
      const outcome = st?.body?.status === 'busy' ? 'busy' : 'no_answer';
      log({ ev: 'phone_relay_result', outcome, kat: st?.body?.status ?? null, fake: false });
      onRelayResult?.({ outcome, mode: opts.proxy.mode, who: opts.proxy.who, callback: !!opts.proxy.callback, fake: false });
    }, 120_000);
    if (ok && !opts.proxy && opts.onFail) {
      const check = async (left) => {
        if (!calls.has(r.body.callId)) return; // the stream reached us
        const st = await kfetch(`/group/${group.id}/media-stream/calls/${r.body.callId}`).catch(() => null);
        const status = st?.body?.status ?? null;
        if (['queued', 'ringing', 'in-progress'].includes(status) && left > 0) return setTimeout(() => check(left - 1), 30_000);
        log({ ev: 'phone_ring_unconnected', status, reason: st?.body?.reason ?? null, fake: false });
        opts.onFail({ status, reason: st?.body?.reason ?? null });
      };
      setTimeout(() => check(3), 45_000);
    }
    if (ok) saveOutCalls([...outCalls(), { at: t, why, id: r.body.callId, answered: false, ...(opts.to ? { to4: to.slice(-4), toh: numHash(to) } : {}), ...(opts.about ? { about: String(opts.about).replace(/\s+/g, ' ').slice(0, 60) } : {}) }]);
    log({ ev: 'phone_ring', ok, why, ...(opts.to ? { to_last4: to.slice(-4) } : {}), status: r.status, code: ok ? undefined : r.body?.code, call_id: r.body?.callId }); // the id lets GET /group/{id}/media-stream/calls/{callId} tell ringing from a failed connect
    return ok ? { ok: true } : { ok: false, why: 'api' };
  }

  const streams = streamGuard();
  function verify(req) {
    const h = req.headers;
    const callId = String(h['x-kat-call-id'] ?? '');
    const streamId = String(h['x-kat-stream-id'] ?? '');
    const ts = Number(h['x-webhook-timestamp'] ?? 0);
    const sig = String(h['x-webhook-signature'] ?? '');
    const c = calls.get(callId);
    // a call we placed, or (VC_PHONE_INBOUND=1) one he places to our number: the caller is checked at 'start'
    if ((!c && !INBOUND) || (c && c.until < Date.now()) || !secret || !callId) return null;
    if (Math.abs(Date.now() / 1000 - ts) > 300) return null;
    const want = Buffer.from('v1=' + createHmac('sha256', secret).update(`${ts}.${callId}.${streamId}`).digest('hex'));
    const got = Buffer.from(sig);
    if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
    calls.delete(callId); // one connection per call
    if (c && !c.fake) { const l = outCalls(); const e = l.find((x) => x.id === callId); if (e) { e.answered = true; saveOutCalls(l); } }
    return { callId, fake: c?.fake ?? false, inbound: !c || !!c.inbound, story: c?.story, relay: c?.relay, proxy: c?.proxy };
  }

  // 형 2026-12-04 "내가 전화 할때랑 …": a call to our number reaches the voice server only when it comes from OWNER_PHONE.
  // Anyone else: the socket closes and KAT ends the call; nothing heard is kept, and no number is logged.
  // POST /arm-story: his next call to our number opens with "형 맞아?" and the story (lead hc:t5r 22:3xZ); a file, so a restart keeps it
  const STORY_ARM = E.VC_PHONE_STORY_ARM ?? `${E.HOME}/.cache/dori-scratch/discord-voice-call/run/story-armed`;
  const takeStory = () => {
    if (!existsSync(STORY_ARM)) return null;
    unlinkSync(STORY_ARM); // one call only
    return readFileSync(new URL('./story.txt', import.meta.url), 'utf8').trim();
  };
  // lead hc:t66 2026-12-05 07:32Z: our callback rang, he called in meanwhile, and both lines opened at once. His own call wins:
  // a callback we placed that has not connected yet is ended at KAT, and one that connects while he is on a call is refused.
  const dropOutbound = (fake) => {
    for (const [id, c] of calls) {
      if (c.inbound || c.fake !== fake || c.until < Date.now()) continue;
      calls.delete(id);
      if (!fake && group) kfetch('/group/' + group.id + '/media-stream/calls/' + id + '/termination', { method: 'POST', body: '{}' }).catch(() => null);
      log({ ev: 'phone_out_dropped', why: 'owner_called_in', fake });
    }
  };
  function gateInbound(kws, meta) {
    let done = false;
    const refuse = (why) => {
      if (done) return;
      done = true;
      log({ ev: 'phone_inbound_refused', why, fake: meta.fake });
      kws.close(1000);
      if (!meta.fake && group) kfetch(`/group/${group.id}/media-stream/calls/${meta.callId}/termination`, { method: 'POST', body: '{}' }).catch(() => null);
    };
    const timer = setTimeout(() => refuse('no_start'), 5000);
    const first = (raw) => {
      let m;
      try { m = JSON.parse(raw.toString()); } catch { return; }
      if (m.event !== 'start' || done) return;
      clearTimeout(timer);
      kws.off('message', first);
      const from = String(m.start?.from ?? '').replace(/[^0-9]/g, '').replace(/^82/, '0');
      if (m.start?.direction !== 'inbound') return refuse('not_inbound');
      if (busy(meta.fake)) { log({ ev: 'phone_busy', dir: 'in', fake: meta.fake }); return refuse('on_call'); } // one call at a time; KAT ends this one
      if (!/^01\d{8,9}$/.test(owner) || from !== owner) {
        if (!MESSAGE || !/^0\d{8,10}$/.test(from)) return refuse('not_owner');
        const now = Date.now();
        while (messageAt.length && now - messageAt[0] > 3_600_000) messageAt.shift();
        if (messageAt.length >= MESSAGE_MAX_HOUR) return refuse('message_cap');
        messageAt.push(now);
        done = true;
        Object.assign(meta, { relay: MESSAGE_ASK, take: true, from4: from.slice(-4) });
        log({ ev: 'phone_inbound', ok: true, message: true, from4: meta.from4, fake: meta.fake });
        return session(kws, meta);
      }
      done = true;
      dropOutbound(meta.fake);
      if (!meta.fake) meta.story = takeStory() ?? undefined; // a fake test call never uses up his armed story
      log({ ev: 'phone_inbound', ok: true, fake: meta.fake, ...(meta.story ? { story: true } : {}) });
      session(kws, meta);
    };
    kws.on('message', first);
    kws.on('close', () => { clearTimeout(timer); if (!done) { done = true; log({ ev: 'phone_inbound_refused', why: 'closed', fake: meta.fake }); } });
  }

  function session(kws, meta) {
    const t0 = Date.now();
    const s = { fake: meta.fake, srv: null, relay: !!meta.relay, t0 };
    const rec = REC_DIR && REC_LEFT && (!meta.fake || E.VC_REC_FAKE === '1') && (!meta.relay || (meta.fake && meta.proxy && E.VC_REC_FAKE === '1')) && !meta.take && recLeft() > 0 ? { inB: [], outB: [], turns: [] } : null;
    const notes = []; // a message call's words, this call only, passed on once at hang-up
    sessions.add(s);
    let srv = null;
    let srvReady = false;
    let lineOpen = true; // false once he hung up or KAT stopped: a closed server link is then the end, not a fault
    let retryUntil = 0;
    let waited = false;
    const early = []; // 16 kHz chunks heard before the server session is ready
    let inSamples = 0;
    const times = new Map();
    let prev = 0; // last 8 kHz sample, for 8 -> 16 kHz interpolation
    const eot = new Map();
    let playTurn = -1;
    let bargedTurn = 0;
    let playing = false;
    let turns = 0;
    let rest = Buffer.alloc(0); // 48 kHz bytes not yet a whole 6-sample group
    let greetWait = null, playGreet = null; // a call we placed: the hello waits for KAT's start (06:31Z: sent 136 ms early, 0.4 of 1.4 s heard)
    const pending = pendingReadback(); // lead hc:t66 2026-12-05: a read-back he hung up on is posted 'unconfirmed', never dropped
    let firHist = new Float64Array(PHONE_FIR.length - 1); // last 48 kHz samples sent, for the low-pass across pieces
    let loudRun = 0; // of the last BARGE_WINDOW 20 ms frames, how many had the owner loud while we play
    const loudWin = [];
    let passStart = 0; // when the current run of his loud frames over our answer began
    let hintAt = 0; // barge_hint sent (server is checking for speech)
    let speechOk = false; // server: it is speech with words
    let levelAt = 0; // our loudness rule passed, waiting for speechOk
    let hintPass = 0; // his loud frames over our answer since the hint
    let hintRaw = 0;
    const BARGE_OK_FRAMES = 6;
    const bargeReset = () => { hintAt = 0; speechOk = false; levelAt = 0; hintPass = 0; hintRaw = 0; };
    const bargeStop = (t, via) => {
      log({ ev: 'phone_barge_level', turn: t, via, stop_ms: Date.now() - passStart, fake: s.fake }); // numbers only
      bargeReset();
      stopPlayback(t, 'bridge');
      if (srvReady) srv.send(JSON.stringify({ type: 'barge_req' }));
    };
    const echo = new EchoFit();
    let ef = { reanchors: 0, slips: [], leads: [], markLate: null, left: 0, n: 0, none: 0 }; // echo-fit diagnostics per turn, numbers only
    const echoLog = (turn, why) => {
      const st = echo.stats;
      if (st.fits || st.resets || ef.leads.length) log({ ev: 'phone_echo_fit', turn, why, fits: st.fits, resets: st.resets, rhos: st.rhos, lags_ms: st.lags, reanchors: ef.reanchors, slip_ms: ef.slips, piece_lead_ms: ef.leads, mark_vs_playclock_ms: ef.markLate, left_avg: ef.n ? Math.round(ef.left / ef.n) : null, none_frames: ef.none, fake: s.fake });
      echo.stats = { fits: 0, resets: 0, rhos: [], lags: [] };
      ef = { reanchors: 0, slips: [], leads: [], markLate: null, left: 0, n: 0, none: 0 };
    };
    let inT = null; // 8 kHz timeline of the next input sample, kept continuous; re-anchored to the clock after a 200 ms slip
    let playClock = 0; // when the phone will have played everything sent so far
    const outLevel = []; // [play time ms, rms] per 20 ms frame sent, to tell echo from the owner
    const playingLevel = (t) => {
      while (outLevel.length && outLevel[0][0] < t - 1000) outLevel.shift();
      let m = 0;
      for (const [pt, r] of outLevel) if (pt > t - 500 && pt < t + 300 && r > m) m = r; // phone echo returns 100-400 ms late
      return m;
    };
    let bs = { loud: 0, pass: 0, maxRun: 0, fitted: 0, inSum: 0, resSum: 0, outSum: 0, outMax: 0 };
    const bargeStats = (turn, why) => {
      if (bs.loud) log({ ev: 'phone_loud_stats', turn, why, loud: bs.loud, pass: bs.pass, max_run: bs.maxRun, in_avg: Math.round(bs.inSum / bs.loud), res_avg: Math.round(bs.resSum / bs.loud), fitted: bs.fitted, lag_ms: echo.lag === null ? null : echo.lag / 8, out_avg: Math.round(bs.outSum / bs.loud), out_max: Math.round(bs.outMax), fake: s.fake });
      bs = { loud: 0, pass: 0, maxRun: 0, fitted: 0, inSum: 0, resSum: 0, outSum: 0, outMax: 0 };
    };
    let us = { turn: -1, n: 0, max: 0 }; // per answer: times the phone had nothing left to play before the next piece came
    // lead hc:t5r after 형 '왜 말하다가 말아': every stop before the end says why, how much played and which sound (numbers only)
    const whatOf = new Map(); // turn -> fixed | answer | lead | line | script | status (from reply_start)
    let pt = { turn: -1, start: 0, sentMs: 0, what: '' };
    const playStop = (why) => {
      if (pt.turn === -1 || pt.turn !== playTurn) return;
      const played = Math.min(pt.sentMs, Date.now() - pt.start);
      log({ ev: 'play_stop', turn: pt.turn, why, what: pt.what, played_ms: Math.round(played), sent_ms: Math.round(pt.sentMs), pct: pt.sentMs ? Math.round(played / pt.sentMs * 100) : 0, fake: s.fake });
      pt.turn = -1;
    };
    const stopPlayback = (turn, via) => {
      playStop(via === 'bridge' ? 'barge' : via === 'server' ? 'barge_server' : via);
      if (us.turn === playTurn) log({ ev: 'phone_gaps', turn: playTurn, n: us.n, max_ms: us.max, fake: s.fake });
      bargeStats(turn, 'stop');
      echoLog(turn, 'stop');
      bargedTurn = Math.max(bargedTurn, playTurn);
      playTurn = -1;
      playing = false;
      rest = Buffer.alloc(0);
      firHist = new Float64Array(PHONE_FIR.length - 1);
      outLevel.length = 0;
      echo.reset();
      loudWin.length = 0;
      playClock = 0;
      bargeReset();
      kws.send(JSON.stringify({ event: 'clear' }));
      log({ ev: 'phone_barge', turn, via, fake: s.fake });
    };
    const sendUlaw = (pcm48) => {
      const b = Buffer.concat([rest, pcm48]);
      const n = Math.floor(b.length / 12);
      rest = b.subarray(n * 12);
      const s16 = new Int16Array(b.buffer.slice(b.byteOffset, b.byteOffset + n * 12));
      const u = Buffer.alloc(n);
      const x = new Float64Array(firHist.length + s16.length);
      x.set(firHist);
      x.set(s16, firHist.length);
      for (let i = 0; i < n; i++) {
        const j = firHist.length + i * 6 + 5;
        let acc = 0;
        for (let k = 0; k < PHONE_FIR.length; k++) acc += PHONE_FIR[k] * x[j - k];
        u[i] = ulawEnc(Math.round(Math.max(-32768, Math.min(32767, acc))));
      }
      firHist = x.slice(x.length - firHist.length);
      if (u.length && ef.leads.length < 30) ef.leads.push(Math.round(Math.max(playClock, Date.now()) - Date.now())); // how far ahead of now this piece is queued
      for (let i = 0; i < u.length; i += 160) {
        let e = 0;
        for (let k = i; k < Math.min(i + 160, u.length); k++) e += ULAW_DEC[u[k]] ** 2;
        playClock = Math.max(playClock, Date.now()) + 20;
        if (rec) rec.outB.push([Math.round((playClock - 20 - t0) * 8), Buffer.from(u.subarray(i, i + 160))]);
        outLevel.push([playClock - 20, Math.sqrt(e / Math.min(160, u.length - i))]);
        const fr = u.subarray(i, i + 160), pcm = new Float32Array(fr.length);
        for (let k = 0; k < fr.length; k++) pcm[k] = ULAW_DEC[fr[k]];
        echo.played(Math.round((playClock - 20) * 8), pcm);
        kws.send(JSON.stringify({ event: 'media', media: { payload: u.subarray(i, i + 160).toString('base64') } }));
      }
    };
    const onSrvMessage = (data, isBinary) => {
      if (isBinary) {
        const turn = data.readUInt32LE(0);
        if (turn === 0) { if (!playing) sendUlaw(data.subarray(4)); return; } // backchannel only into silence
        if (turn <= bargedTurn) return;
        if (turn !== playTurn || !playing) { // late audio of a turn that already finished playing counts as playing again
          const fresh = turn !== playTurn;
          if (fresh) { pt = { turn, start: Date.now(), sentMs: 0, what: whatOf.get(turn) ?? '?' }; whatOf.delete(turn); }
          playTurn = turn;
          playing = true;
          srv.send(JSON.stringify({ type: 'playing' }));
          log({ ev: 'phone_playing', turn, ...(fresh ? {} : { again: true }), fake: s.fake });
          const e = eot.get(turn);
          eot.delete(turn);
          const tEnd = e === undefined ? 0 : times.get(Math.floor((e - 1) / 320) * 320);
          if (tEnd) log({ ev: 'latency', turn, end_to_voice_ms: Math.round(performance.timeOrigin + performance.now() - tEnd), source: 'phone', fake: s.fake });
        }
        // the phone ran dry mid-answer: an audible gap (끊김), numbers only
        if (us.turn !== turn) us = { turn, n: 0, max: 0 };
        else if (playClock && Date.now() > playClock + 40) { us.n++; us.max = Math.max(us.max, Date.now() - playClock); }
        if (pt.turn === turn) pt.sentMs += (data.length - 4) / 96; // 48 kHz s16 mono: 96 bytes a millisecond
        sendUlaw(data.subarray(4));
        return;
      }
      const m = JSON.parse(data.toString());
      if (m.type === 'ready') { srvReady = true; if (retryUntil) log({ ev: 'phone_server_back', after_ms: Date.now() - (retryUntil - RECONNECT_MS), fake: s.fake }); retryUntil = 0; waited = false; srv.send(JSON.stringify({ type: 'source', source: 'phone', name: E.VC_NAME, callback: E.VC_CALLBACK === '1', rec: !!rec })); if (greet) srv.send(JSON.stringify({ type: 'greeted', text: greet.text, outbound: !meta.inbound, ask: !meta.inbound && !meta.story })); if (!meta.relay && E.VC_LOOKUP !== '0') { const k = knowPack(); const oc = outCallLines(); srv.send(JSON.stringify({ type: 'context', text: [k?.text ?? '', oc].filter(Boolean).join('\n') })); log({ ev: 'phone_know', chars: k?.text.length ?? 0, out_calls: oc ? oc.split('\n').length : 0, age_min: k?.ageMin ?? null, fake: s.fake }); } if (meta.relay) srv.send(JSON.stringify({ type: 'relay', take: !!meta.take, text: meta.relay, ...(meta.proxy ? { proxy: meta.proxy } : {}) })); if (meta.story) srv.send(JSON.stringify({ type: 'script', text: meta.story })); for (const b of early.splice(0)) srv.send(b); log({ ev: 'phone_server_ready', fake: s.fake }); if (!s.fake) onOwnerAnswered?.(); }
      else if (m.type === 'eot') { eot.set(m.turn, m.end_sample); turns++; }
      else if (m.type === 'reply_start') whatOf.set(m.turn, m.what || 'answer');
      else if (m.type === 'reply_end') { if (m.turn === playTurn) kws.send(JSON.stringify({ event: 'mark', mark: { name: `end-${m.turn}` } })); if (m.empty) eot.delete(m.turn); }
      else if (m.type === 'barge') { if (playTurn !== -1 || playing) stopPlayback(m.turn, 'server'); }
      else if (m.type === 'dtmf' && meta.proxy) { // an ARS menu: KAT plays each key after the audio already sent
        const keys = String(m.digits ?? '').replace(/[^0-9*#]/g, '').slice(0, 8);
        for (const d of keys) kws.send(JSON.stringify({ event: 'dtmf', dtmf: { digit: d } }));
        log({ ev: 'phone_dtmf', n: keys.length, fake: s.fake });
      }
      else if (m.type === 'relay_partial' && meta.proxy) s.pxPartial = { answer: m.answer ?? null, picked: m.picked ?? null, day_ok: m.day_ok ?? null };
      else if (m.type === 'relay_result' && meta.proxy) { // kept only in memory and handed to the bot; nothing of it is logged but numbers
        s.pxDone = true;
        log({ ev: 'phone_relay_result', outcome: m.outcome, answer_chars: String(m.answer ?? '').length, picked: !!m.picked, confirmed: m.confirmed ?? null, fake: s.fake });
        onRelayResult?.({ outcome: m.outcome, mode: m.mode, answer: m.answer ?? null, picked: m.picked ?? null, confirmed: m.confirmed ?? null, day_ok: m.day_ok ?? null,
          ...(m.mode === 'general' ? { summary: m.summary ?? null, quotes: m.quotes ?? [], blocked: m.blocked ?? [], digits: m.digits ?? '', ars_s: m.ars_s ?? 0 } : {}), who: meta.proxy.who, callback: !!meta.proxy.callback, fake: s.fake });
      }
      else if (m.type === 'relay_note' && meta.take) notes.push(String(m.text ?? '').slice(0, 500));
      else if (m.type === 'relay_note') appendFileSync(RELAY_NOTES, JSON.stringify({ ts: new Date().toISOString(), call_id: meta.callId, text: String(m.text ?? '') }) + '\n', { mode: 0o640 });
      else if (m.type === 'relay_done') { endAfter = m.turn; setTimeout(endCall, playing ? 6000 : 300); } // the server may send it after the line's end mark (callback: line + 1.5 s quiet) // also when their words stopped our thanks (no end mark then)
      else if (m.type === 'barge_ok') { log({ ev: 'phone_barge_ok', hint_pass: hintPass, hint_raw: hintRaw, level_at: !!levelAt, playing, echo: echo.state, fake: s.fake }); speechOk = true; if ((levelAt || hintPass >= BARGE_OK_FRAMES || hintRaw >= BARGE_OK_FRAMES) && playing) bargeStop(playTurn, 'level+speech'); }
      else if (m.type === 'barge_deny') { if (playing) log({ ev: 'phone_barge_denied', turn: playTurn, level: !!levelAt, fake: s.fake }); bargeReset(); }
      else if (m.type === 'voicemail') { // lead hc:t66: our callback reached his voicemail: end it, keep nothing, let the bot retry
        s.voicemail = true;
        log({ ev: 'phone_voicemail', line_chars: String(m.line ?? '').length, fake: s.fake });
        endCall();
        onVoicemail?.({ line: String(m.line ?? ''), fake: s.fake });
      }
      else if (m.type === 'say_result') onSayResult?.({ ref: String(m.ref ?? ''), whole: m.whole === true, fake: s.fake });
      else if (m.type === 'rec_turn') { if (rec) rec.turns.push({ t_ms: Date.now() - t0, turn: m.turn, who: m.who, text: String(m.text ?? '') }); }
      else if (m.type === 'pending_job') pending.set(m); // read back, waiting for his '응'
      else if (m.type === 'route' && m.kind === '아니') pending.clear(); // he said no to the read-back
      else if (m.type === 'handoff') { pending.sent(m); handoff(m, { source: 'phone', test: s.fake, callId: meta.callId }).catch(failed).then((r) => { pending.settle(m, r); if (r.ok && confirmedOrder(m) && !s.fake && !meta.relay && !meta.take) ownerYes.set(String(meta.callId), Date.now()); if (srv.readyState === WebSocket.OPEN) srv.send(JSON.stringify({ type: 'handoff_result', ...r })); }); }
      else if (m.type === 'bye') { lineOpen = false; srv.close(); }
      else if (m.type === 'status_req') status().then((r) => srv.send(JSON.stringify({ type: 'status', ...r })));
    };
    const onSrvClose = () => {
      if (!lineOpen) return kws.close(1000);
      srvReady = false;
      if (!retryUntil) retryUntil = Date.now() + RECONNECT_MS;
      if (Date.now() < retryUntil) {
        if (!waited && LINE_CLIP.wait) { waited = true; sendUlaw(LINE_CLIP.wait); }
        log({ ev: 'phone_server_retry', left_ms: retryUntil - Date.now(), fake: s.fake });
        setTimeout(() => { if (lineOpen) connectSrv(); }, 2000);
        return;
      }
      log({ ev: 'phone_server_giveup', fake: s.fake });
      if (!meta.take && !meta.relay) callBackWhenUp(s.fake); // a call with 형 (his own, or ours to him); not message-taking or third parties
      if (LINE_CLIP.noconn) { sendUlaw(LINE_CLIP.noconn); setTimeout(() => kws.close(1000), Math.round(LINE_CLIP.noconn.length / 96) + 500); }
      else kws.close(1000);
    };
    const connectSrv = () => {
      srv = new WebSocket(wsUrl, { perMessageDeflate: false });
      s.srv = srv;
      srv.on('message', onSrvMessage);
      srv.on('close', onSrvClose);
      srv.on('error', (e) => log({ ev: 'phone_server_error', msg: String(e.message).slice(0, 120) }));
    };
    connectSrv();
    kws.on('message', (raw) => {
      let m;
      try { m = JSON.parse(raw.toString()); } catch { return; }
      if (m.event === 'media') {
        const u = Buffer.from(m.media?.payload ?? '', 'base64');
        if (rec) rec.inB.push([Math.round((Date.now() - t0) * 8), u]);
        const out = new Int16Array(u.length * 2);
        let energy = 0;
        const xin = new Float32Array(u.length);
        for (let i = 0; i < u.length; i++) {
          const x = ULAW_DEC[u[i]];
          xin[i] = x;
          energy += x * x;
          out[2 * i] = (prev + x) >> 1;
          out[2 * i + 1] = x;
          prev = x;
        }
        times.set(inSamples, performance.timeOrigin + performance.now());
        times.delete(inSamples - 320 * 3000);
        inSamples += out.length;
        // barge-in here, not only on the GPU server: while a long answer is being voiced the server can hear late
        const raw = u.length ? Math.sqrt(energy / u.length) : 0;
        const nowT = Math.round((Date.now() - 20) * 8);
        if (inT === null || Math.abs(nowT - inT) > 1600) { if (inT !== null) ef.reanchors++; inT = nowT; }
        if (playing && ef.slips.length < 60 && inSamples % 8000 < u.length * 2) ef.slips.push(Math.round((nowT - inT) / 8));
        const [, left] = playing && u.length ? echo.frame(xin, inT) : [raw, raw];
        inT += u.length;
        // our echo found: judge what is left of it; measured absent: the owner's level alone (a fixed 0.2 x our loud answer
        // dropped 16-21 of his frames on an echo-free line, 2.1 s stops, run 8); not known yet: the old ratio
        const st = playing ? echo.state : 'unknown';
        const fitted = st === 'echo';
        const rms = fitted ? left : raw;
        const ratio = st === 'echo' ? ECHO_RES_RATIO : st === 'none' ? 0 : ECHO_RATIO;
        const outNow = playing ? playingLevel(Date.now()) : 0;
        const pass = playing && rms > BARGE_RMS && rms > ratio * outNow;
        if (st === 'none') ef.none++;
        if (fitted) { ef.left += left; ef.n++; }
        if (pass && !loudRun) passStart = Date.now(); // his cut-in begins: the stop time counts from here
        if ((pass || (playing && raw > BARGE_RMS)) && BARGE_CHECK && srvReady && (!hintAt || Date.now() - hintAt > 2000)) { bargeReset(); hintAt = Date.now(); srv.send(JSON.stringify({ type: 'barge_hint' })); }
        if (pass && hintAt) hintPass++;
        if (hintAt && raw > BARGE_RMS) hintRaw++;
        if (BARGE_CHECK && srvReady && speechOk && playing && (hintPass >= BARGE_OK_FRAMES || hintRaw >= BARGE_OK_FRAMES)) bargeStop(playTurn, 'level+speech');
        loudWin.push(pass);
        if (loudWin.length > BARGE_WINDOW) loudWin.shift();
        loudRun = playing ? loudWin.reduce((n, p) => n + p, 0) : (loudWin.length = 0);
        if (playing && raw > BARGE_RMS) { // numbers only: why a cut-in did or did not stop us
          bs.loud++; if (pass) bs.pass++; bs.maxRun = Math.max(bs.maxRun, loudRun); if (fitted) bs.fitted++;
          bs.inSum += raw; bs.resSum += rms; bs.outSum += outNow; bs.outMax = Math.max(bs.outMax, outNow);
        }
        if (loudRun >= BARGE_FRAMES) {
          loudRun = 0;
          loudWin.length = 0;
          const t = playTurn;
          if (!BARGE_CHECK || !srvReady || speechOk) bargeStop(t, BARGE_CHECK && srvReady ? 'level+speech' : 'level');
          else levelAt = levelAt || Date.now();
        }
        if (srvReady) srv.send(Buffer.from(out.buffer));
        else if (early.push(Buffer.from(out.buffer)) > 500) early.shift(); // the first words before the server session is ready (up to 10 s)
      } else if (m.event === 'mark' && m.mark?.name === `end-${playTurn}`) {
        if (endAfter && playTurn === endAfter) setTimeout(endCall, 300); // the last line of a one-shot call has played
        ef.markLate = playClock ? Math.round(Date.now() - playClock) : null; // < 0: the phone said done before our clock says it played
        playing = false;
        if (us.turn === playTurn) log({ ev: 'phone_gaps', turn: playTurn, n: us.n, max_ms: us.max, fake: s.fake });
        bargeStats(playTurn, 'done');
        echoLog(playTurn, 'done');
        srv.send(JSON.stringify({ type: 'playback_done' }));
        log({ ev: 'phone_played', turn: playTurn, fake: s.fake });
      } else if (m.event === 'start') { log({ ev: 'phone_start', fake: s.fake }); if (greetWait) { clearTimeout(greetWait); greetWait = null; playGreet(); } }
      else if (m.event === 'stop') kws.close(1000);
    });
    // 형 22:05Z "처음에 한 4초간 가만히 있는 것 같다가": a fixed hello plays the moment the line opens, as its own turn
    // (GREET_TURN) so his cut-in, the echo fit and the end mark treat it like any answer
    let endAfter = 0;
    const endCall = () => {
      if (kws.readyState !== WebSocket.OPEN) return;
      log({ ev: 'phone_relay_end', fake: s.fake });
      if (!s.fake && group) kfetch(`/group/${group.id}/media-stream/calls/${meta.callId}/termination`, { method: 'POST', body: '{}' }).catch(() => null);
      kws.close(1000);
    };
    const greet = meta.relay ? null : GREETS[meta.inbound ? 'in' : 'ask'];
    playGreet = () => {
      playTurn = GREET_TURN;
      playing = true;
      sendUlaw(greet.pcm);
      kws.send(JSON.stringify({ event: 'mark', mark: { name: `end-${GREET_TURN}` } }));
      log({ ev: 'phone_greet', inbound: meta.inbound, connect_to_first_sound_ms: Date.now() - t0, waited_start: !meta.inbound, ms: Math.round(greet.pcm.length / 96), fake: s.fake });
    };
    if (greet && meta.inbound) playGreet();
    else if (greet) greetWait = setTimeout(() => { greetWait = null; playGreet(); }, 1500); // no start in 1.5 s: say it anyway
    else log({ ev: 'phone_greet', ...(meta.relay ? { relay: true } : { missing: true }), inbound: meta.inbound, fake: s.fake });
    kws.on('close', () => {
      if (playing && playClock > Date.now() + 100) playStop('hangup'); // the line closed with our sound still queued
      lineOpen = false;
      sessions.delete(s);
      if (!s.fake && deferred.length && !busy(false)) { const d = deferred.shift(); setTimeout(() => ring(d.why, d.opts), 3000); }
      log({ ev: 'phone_end', fake: s.fake, turns });
      const lateResult = () => { // hung up before our close: an answer already heard still goes to him, unconfirmed
        if (!meta.proxy || s.pxDone) return;
        const pa = s.pxPartial;
        const gen = meta.proxy.mode === 'general';
        const outcome = pa && !gen ? 'answered' : 'hung_up';
        log({ ev: 'phone_relay_result', outcome, answer_chars: String(pa?.answer ?? '').length, confirmed: false, fake: s.fake });
        onRelayResult?.({ outcome, mode: meta.proxy.mode, ...(pa ?? {}), ...(gen && pa ? { quotes: [pa.answer] } : {}), confirmed: pa ? false : null, who: meta.proxy.who, callback: !!meta.proxy.callback, fake: s.fake });
      };
      // a business call: the server writes its summary after the 'hangup' below (within the 5 s the socket stays open)
      if (meta.proxy?.mode === 'general' && srv.readyState === WebSocket.OPEN) setTimeout(lateResult, 11_500);
      else lateResult();
      onCallEnd?.({ fake: s.fake, voicemail: !!s.voicemail });
      if (rec && !s.voicemail) {
        try {
          const dir = REC_DIR + '/' + new Date(t0).toISOString().replace(/[:.]/g, '-') + '_' + String(meta.callId ?? 'fake').slice(0, 8);
          mkdirSync(dir, { recursive: true, mode: 0o750 }); // 0750/0640: the lead reads recordings through the out folder's ACL
          const a = recWav(rec.inB), b = recWav(rec.outB), c = rec.turns.map((x) => JSON.stringify(x)).join('\n') + '\n';
          writeFileSync(dir + '/in.wav', a, { mode: 0o640 }); writeFileSync(dir + '/out.wav', b, { mode: 0o640 }); writeFileSync(dir + '/turns.jsonl', c, { mode: 0o640 });
          const left = recLeft() - (s.fake ? 0 : 1);
          if (!s.fake) writeLeadFile(REC_LEFT, String(Math.max(0, left)) + '\n');
          log({ ev: 'phone_rec', files: 3, bytes: a.length + b.length + Buffer.byteLength(c), turns: rec.turns.length, left, fake: s.fake });
        } catch (e) { log({ ev: 'phone_rec_error', msg: String(e.message).slice(0, 160) }); }
      }
      const pj = pending.take(); if (pj) { handoff({ turn: pj.turn, text: pj.text, unconfirmed: true }, { source: 'phone', test: s.fake, callId: meta.callId }).catch(failed)
        .then((r) => log({ ev: 'phone_unconfirmed_row', ok: !!r.ok, id: r.id ?? null, chars: pj.text.length, fake: s.fake })); }
      if (meta.take) handoff({ text: notes.join(' / ') || '(남긴 말 없음)', message: true }, { source: 'phone', test: s.fake, callId: meta.callId, message: true, from4: meta.from4 }).catch(failed)
        .then((r) => log({ ev: 'phone_message_row', ok: !!r.ok, notes: notes.length, fake: s.fake }));
      if (srv.readyState !== WebSocket.OPEN) { srv.close(); return; }
      srv.send(JSON.stringify({ type: 'hangup' })); // a dictation in progress is handed off before the server session ends
      setTimeout(() => srv.close(), meta.proxy?.mode === 'general' ? 12_000 : 5000);
    });
    kws.on('error', () => {});
  }

  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false });
  const server = http.createServer((_, res) => { res.writeHead(404).end(); });
  server.on('upgrade', (req, sock, head) => {
    const ok = TOKEN.length >= 43 && req.url === `/kat/${TOKEN}`;
    const meta = ok ? verify(req) : null;
    if (!meta) { log({ ev: 'phone_refused', path_ok: ok }); sock.end('HTTP/1.1 401 Unauthorized\r\n\r\n'); sock.destroy(); return; }
    if (!streams.admit(meta.callId, sock)) { log({ ev: 'phone_refused', why: 'second_stream', fake: meta.fake }); sock.end('HTTP/1.1 409 Conflict\r\n\r\n'); sock.destroy(); return; }
    wss.handleUpgrade(req, sock, head, (kws) => {
      streams.started(meta.callId);
      if (meta.inbound) return gateInbound(kws, meta);
      if (busy(meta.fake)) { // he is already on a call with us (he called in while it rang): this second line is not opened
        log({ ev: 'phone_busy', dir: 'out_connect', fake: meta.fake });
        kws.close(1000);
        if (!meta.fake && group) kfetch('/group/' + group.id + '/media-stream/calls/' + meta.callId + '/termination', { method: 'POST', body: '{}' }).catch(() => null);
        return;
      }
      session(kws, meta);
    });
  });
  server.listen(PORT, '127.0.0.1');

  // local control: ring for a test, or register a fake call (only with VC_PHONE_FAKE_SECRET)
  http.createServer(async (req, res) => {
    const done = (code, o) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (req.method === 'POST' && req.url === '/ring') ring('manual').then((r) => done(200, r));
    else if (req.method === 'POST' && req.url === '/ring-once') {
      let o = null;
      try { o = JSON.parse(readLeadFile(ONESHOT, 65_536)); unlinkSync(ONESHOT); } catch { o = null; }
      const to = String(o?.to ?? '').replace(/[^0-9]/g, '').replace(/^82/, '0');
      const message = String(o?.message ?? '').trim().slice(0, 300);
      const mode = PROXY_MODES.has(o?.mode) ? o.mode : null;
      const question = String(o?.question ?? '').trim().slice(0, 200);
      const today = outCalls().filter((c) => c.toh === numHash(to) && Date.now() - c.at < 86_400_000).length;
      const plan = mode === 'general' ? cleanPlan(o.plan) : null;
      if (!to || !(message || (mode && (question || mode === 'schedule' || plan)))) done(400, { ok: false, why: mode === 'general' ? 'no_plan' : 'no_oneshot' });
      else if (!(await confirmOk(o?.confirm))) { log({ ev: 'phone_ring', ok: false, why: 'no_owner_confirm' }); done(400, { ok: false, why: 'no_owner_confirm' }); }
      else if (today >= 2) { log({ ev: 'phone_ring', ok: false, why: 'number_cap', today }); done(429, { ok: false, why: 'number_cap' }); }
      else if (!mode) ring('oneshot', { to, relay: message }).then((r) => done(200, r));
      else {
        const slots = mode === 'schedule' ? (Array.isArray(o.slots) && o.slots.length ? o.slots.map(String).slice(0, 3) : freeSlots(knowPack()?.text, o.from, Number(o.days) || 5)) : [];
        if (mode === 'schedule' && !slots.length) done(400, { ok: false, why: 'no_free_slot' });
        else ring('oneshot', { to, relay: 'proxy', proxy: { mode, question, message, slots, who: String(o.who ?? plan?.who ?? '').slice(0, 30), callback: !!o.callback, ...(plan ? { plan } : {}) } }).then((r) => done(200, { ...r, slots }));
      }
    }
    else if (req.method === 'POST' && req.url === '/arm-story') { writeFileSync(STORY_ARM, new Date().toISOString() + '\n', { mode: 0o600 }); log({ ev: 'phone_story_armed' }); done(200, { ok: true }); }
    // 형 <owner message>: "형 맞아?" then, after his yes, the pinned story.txt read to the end
    else if (req.method === 'POST' && req.url === '/ring?story=1') ring('owner_asked_story', { story: readFileSync(new URL('./story.txt', import.meta.url), 'utf8').trim() }).then((r) => done(200, r));
    else if (req.method === 'POST' && ['/fake-call', '/fake-call?inbound=1', '/fake-call?story=1', '/fake-call?relay=1', '/fake-call?proxy=1'].includes(req.url) && FAKE_SECRET) {
      const callId = randomUUID();
      if (req.url.endsWith('proxy=1')) { // test only: the request a ring-once would carry, from VC_PHONE_FAKE_PROXY
        const o = JSON.parse(readFileSync(E.VC_PHONE_FAKE_PROXY, 'utf8'));
        const slots = o.mode === 'schedule' ? (o.slots?.length ? o.slots : freeSlots(knowPack()?.text, o.from, Number(o.days) || 5)) : [];
        const plan = o.mode === 'general' ? cleanPlan(o.plan) : null;
        calls.set(callId, { until: Date.now() + 60_000, fake: true, relay: 'proxy', proxy: { mode: o.mode, question: o.question ?? '', message: o.message ?? '', slots, who: o.who ?? plan?.who ?? '', callback: !!o.callback, ...(plan ? { plan } : {}) } });
        return done(200, { callId, slots });
      }
      calls.set(callId, { until: Date.now() + 60_000, fake: true, inbound: req.url.endsWith('inbound=1'), ...(req.url.endsWith('relay=1') ? { relay: '안녕하세요, 시험 전화입니다. 전할 말씀이 있습니다.' } : {}), ...(req.url.includes('story=1') ? { story: readFileSync(new URL('./story.txt', import.meta.url), 'utf8').trim() } : {}) });
      done(200, { callId });
    } else done(404, {});
  }).listen(CTL_PORT, '127.0.0.1');

  if (!FAKE_SECRET) katInit();
  log({ ev: 'phone_up', port: PORT, fake: !!FAKE_SECRET, token: TOKEN.length >= 43 });
  return {
    ring,
    onCall: () => [...sessions].some((x) => !x.fake),
    callStart: () => [...sessions].find((x) => !x.fake && !x.relay)?.t0 ?? Date.now(),
    say: (text, ref) => { for (const x of sessions) if ((!x.fake || E.VC_QA_SAY === '1') && !x.relay && x.srv?.readyState === WebSocket.OPEN) { x.srv.send(JSON.stringify({ type: 'say', text, ref })); return true; } return false; },
  };
}
