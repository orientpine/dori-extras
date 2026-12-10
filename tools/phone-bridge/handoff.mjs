import { INFO_PREFIX, isPhoneAskedHandoff } from '../src/phone-poster/spool.mjs';

// Who posts what for a phone call (design OKDORI-HANDOFF-AUTHORITY, option A). An order 형 confirmed on a call from his own
// number is posted only by the egress gate's bot (POST /_gate/handoff), which asks KAT about the call itself. The bridge never
// writes to Discord: every other handoff is a display-only note through the phone-poster spool, and a refused order never
// falls back to a post that reads like one.

export const PHONE_ASK = /전화로\s*(알려|말해|얘기|연락)|(나한테|내게|나에게)\s*전화/; // not '박사님한테 전화 줘' (calling someone else)
export const PHONE_MARK = ' (전화로 알림)';
export const GATE_TEXT_MAX = 1500;

// The gate's rule (gate.py phone_handoff): one line of 1-1500 characters that Python's str.isprintable accepts, with no
// < > @ ` \ and no link. Spaces of any kind become one ASCII space; other non-printables go.
export function gateText(text) {
  const line = String(text ?? '')
    .replace(/[\s\p{Z}]/gu, ' ')
    .replace(/\p{C}/gu, '') // before the links: a format character inside 'http' would hide one from the next line
    .replace(/https?:\/\/\S*/giu, ' ')
    .replace(/[<>@`\\]/gu, ' ')
    .replace(/ {2,}/g, ' ')
    .trim();
  return Array.from(line).slice(0, GATE_TEXT_MAX).join('').trim() || null;
}

export async function postGateHandoff(url, { callId, text, phoneMark }, { fetchImpl = fetch, timeoutMs = 10_000 } = {}) {
  try {
    const res = await fetchImpl(url, {
      method: 'POST', headers: { 'content-type': 'application/json' }, redirect: 'error',
      body: JSON.stringify({ call_id: callId, text, phone_mark: phoneMark }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body = await res.json().catch((e) => { if (e?.name === 'TimeoutError') throw e; return {}; }); // a body the timeout cut is a timeout
    if (res.ok && /^\d{17,20}$/.test(String(body?.message_id ?? ''))) return { ok: true, id: String(body.message_id) };
    return { ok: false, status: res.status, code: typeof body?.error === 'string' ? body.error.slice(0, 60) : null };
  } catch (e) {
    return { ok: false, status: 0, code: e?.name === 'TimeoutError' ? 'timeout' : 'unreachable' };
  }
}

// One handoff from the voice server. `d` holds the only ways out: postGate (the gate), postInfo (the spool, resolves to a
// message id or null), notice (the lead's route feed), remember (the handoff ids whose replies we listen for) and log.
// Returns what the voice server needs next: {ok, id, phone} or {ok: false, why}.
// what goes to the gate rather than into a note (routeHandoff adds: not another number's message)
export const confirmedOrder = (m) => m.confirmed === true && m.dictation !== true && m.ask !== true && m.unconfirmed !== true && m.message !== true;

// The poster takes a note of at most 2000 UTF-16 units and posts it behind INFO_PREFIX: what was heard is cut by code point so
// the whole note fits, never dropped for its length
const NOTE_MAX = 2000 - INFO_PREFIX.length;
function note(head, heard, tail = '') {
  const room = NOTE_MAX - head.length - tail.length;
  let body = '';
  for (const ch of heard) { if (body.length + ch.length > room) break; body += ch; }
  return head + body + tail;
}

export async function routeHandoff({ m, phoneFrom, owner, test, message }, d) {
  if (!owner && !test && !message) return { ok: false, why: 'not_owner' };
  const text = Array.from(String(m.text ?? '').trim()).slice(0, GATE_TEXT_MAX).join(''); // by code point: no half emoji
  if (!text) return { ok: false, why: 'no_text' };
  if (test) { // a test call proves the path in the log and never reaches Discord
    d.log({ ev: 'handoff_test', turn: m.turn, chars: text.length });
    return { ok: true, id: null, test: true };
  }
  const dictation = m.dictation === true; // his words taken down verbatim for the lead to post as they are
  // lead hc:t66 2026-12-05: he hung up on the read-back without '응'. Never acted on, never a ring: the lead asks in text
  const unconfirmed = !dictation && !message && m.unconfirmed === true;
  const callback = !dictation && !message && !unconfirmed && m.callback === true; // another dori's work: he was told '다시 전화할게'
  const ask = !dictation && !message && m.ask === true; // a question the call could not answer; the lead's reply is read to him
  const confirmed = !message && confirmedOrder(m); // his '응' to the read-back
  const phoneAsk = !unconfirmed && !dictation && !message && PHONE_ASK.test(text); // 형 rule: ring him only for what he asked by phone
  const call = phoneFrom?.callId && owner ? { owner_call: true, call_id: phoneFrom.callId } : {};
  if (call.owner_call && confirmed) {
    const line = gateText(text);
    const r = line ? await d.postGate({ callId: phoneFrom.callId, text: line, phoneMark: phoneAsk })
      : { ok: false, status: 0, code: 'empty_text' };
    if (r.ok) {
      d.remember(r.id);
      d.notice({ id: r.id, kind: callback ? 'phone_callback' : 'phone_owner_confirmed', ...call });
      d.log({ ev: 'handoff', turn: m.turn, id: r.id, via: 'gate', chars: line.length, ...(phoneAsk ? { phone_notify: true } : {}), ...(callback ? { callback: true } : {}) });
      return { ok: true, id: r.id, phone: phoneAsk };
    }
    d.log({ ev: 'handoff_gate_refused', turn: m.turn, status: r.status, code: r.code });
    const id = await d.postInfo('phone_handoff_refused',
      note(`문지기 확인을 못 받아 지시로는 안 올렸어(${r.code ?? r.status}). 통화에서 형한테 글로 남겨 달라고 했어. 들은 말: `, text));
    if (id) d.notice({ id, kind: 'phone_handoff_refused', ...call });
    return { ok: false, why: 'gate_refused', code: r.code };
  }
  const kind = message ? 'phone_message' : ask ? 'phone_question' : unconfirmed ? 'phone_unconfirmed' : dictation ? 'phone_dictation' : 'phone_review';
  const head = message ? `다른 번호(끝 ${phoneFrom.from4}) 070 전화 메시지, 전달만` : dictation ? '형 통화 받아쓰기'
    : ask ? '형 통화 질문(통화 중 답 필요)' : '통화 메모(확인 안 됨)';
  const id = await d.postInfo(kind, note(`${head}: `, text,
    unconfirmed ? "\n(형이 되말하기에 답 없이 끊음: 처리하지 말고 '아까 통화에서 이렇게 들었는데 맞아요?' 확인 한 줄만, 전화는 하지 마)" : ''));
  if (!id) return { ok: false, why: 'post_failed' };
  d.remember(id);
  d.notice({ id, kind: message ? 'message' : kind, ...call, ...(message ? { owner: false } : {}) });
  d.log({ ev: 'handoff', turn: m.turn, id, via: 'spool', kind, chars: text.length });
  return { ok: true, id, phone: false }; // a note never rings him back: only the gate's order posts do (phoneAskedOrder)
}

// The read-back he has not answered yet (the voice server's pending_job). If he hangs up on it, it is posted 'unconfirmed'
// (lead hc:t66 2026-12-05: never dropped). An order he confirmed settles it the moment it arrives, before the gate answers:
// he often says '응' and hangs up at once, and whatever the gate then says (an order, or a refusal with its one note), a
// second 'unconfirmed' note about the same words would contradict it. Any other handoff settles it once it is posted.
export function pendingReadback() {
  let job = null;
  return {
    set(m) { job = m.text ? { turn: m.turn, text: String(m.text) } : null; },
    clear() { job = null; },
    sent(m) { if (confirmedOrder(m)) job = null; },
    settle(m, r) { if (r.ok && !confirmedOrder(m)) job = null; },
    take() { const j = job; job = null; return j; },
  };
}

// Whether a lead reply to this post may ring him: the gate's order post (VC_GATE_BOT_ID) that carries the mark, or that he
// marked afterwards by replying '전화로 알려 줘' (gate posts are never edited, so that mark is kept here). No other bot's post
// counts, the bridge's own login bot included: since 2026-12-10 that is the lead's bot, whose posts the lead writes.
export function phoneAskedOrder(post, { channel, gate, marked }) {
  return Boolean(gate) && (isPhoneAskedHandoff(post, { channel, author: gate, mark: PHONE_MARK })
    || (marked.has(post?.id) && isPhoneAskedHandoff(post, { channel, author: gate, mark: '' })));
}

// Whether a post holds the lead's own words, read to him on the call: a bot in VC_LEAD_REPLY_BOTS (root's dvc.env), never one
// of this bridge's handoff posts, never the phone-poster's own note (its poster starts each with INFO_PREFIX) and never an
// order post. The caller also requires a reply to one of this bridge's handoff posts. The login bot is not trusted by itself:
// the lead's bot posts both the lead's replies and the poster's notes.
export function isLeadReplyPost(x, { leadBots, handoffIds }) {
  const content = typeof x?.content === 'string' ? x.content : '';
  return x?.author?.bot === true && leadBots.has(x.author.id) && !handoffIds.has(x.id)
    && !content.startsWith(INFO_PREFIX) && !/^(\[시험\] )?형 통화 지시( \(전화로 알림\))?:/.test(content);
}
