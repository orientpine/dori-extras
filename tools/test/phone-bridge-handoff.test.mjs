import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "bun:test";
import { gateText, isLeadReplyPost, pendingReadback, phoneAskedOrder, PHONE_MARK, postGateHandoff, routeHandoff } from "../phone-bridge/handoff.mjs";
import { streamGuard } from "../phone-bridge/stream-guard.mjs";
import { INFO_PREFIX } from "../src/phone-poster/spool.mjs";

// The gate's own check (gate.py phone_handoff), ported: whatever gateText returns must pass it.
const GATE_URL = /https?:\/\/([^/\s<>"'`\\)\]|?#]+)/i;
const gateAccepts = (t) => typeof t === "string" && [...t].length >= 1 && [...t].length <= 1500 && t === t.trim()
  && !/[\p{C}\p{Z}]/u.test(t.replaceAll(" ", "")) && !/[<>@`\\]/.test(t) && !GATE_URL.test(t);

const channel = "123456789012345670";
const gateBot = "123456789012345671";
const oldBot = "123456789012345672";
const posted = "123456789012345673";
const callId = "6f1c2a3b-0000-4000-8000-000000000001";

test("gateText turns any transcript into one line the gate accepts", () => {
  const inputs = [
    "내일 오전에\n회의\t잡아 줘", "<@123456789012345678> 이거 해 줘", "@everyone 공지", "`코드` 넣고 \\ 빼",
    "https://example.com/x?y=1 이 링크 봐", "HTTP://X 대문자", "띄어\u00a0쓰기\u3000여러 가지", "보이지\u200b않는 글자",
    "가".repeat(2000), "이모지 😀 섞인 말",
  ];
  for (const input of inputs) assert.ok(gateAccepts(gateText(input)), JSON.stringify(input).slice(0, 40));
  assert.equal(gateText("a\nb"), "a b");
  assert.equal([...gateText("가".repeat(2000))].length, 1500);
  assert.equal(gateText(" \n\t "), null);
  assert.equal(gateText("<@>"), null);
  for (const hidden of ["h\u200bttp://example.com 회의", "http\u200b://example.com 회의", "ht\u2060tps://x.y 봐"]) {
    assert.ok(gateAccepts(gateText(hidden)) && !/https?:/i.test(gateText(hidden)), JSON.stringify(hidden));
  }
});

test("postGateHandoff sends exactly the gate's three fields and reads its answers", async () => {
  const bodies = [];
  const answers = [
    Response.json({ message_id: posted }),
    Response.json({ error: "handoff-call-unverified" }, { status: 403 }),
    new Response("not json", { status: 503 }),
  ];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) { bodies.push(await req.json()); return answers.shift(); } });
  const url = `http://127.0.0.1:${server.port}/_gate/handoff`;
  try {
    const req = { callId, text: "회의 잡아 줘", phoneMark: true };
    assert.deepEqual(await postGateHandoff(url, req), { ok: true, id: posted });
    assert.deepEqual(await postGateHandoff(url, req), { ok: false, status: 403, code: "handoff-call-unverified" });
    assert.deepEqual(await postGateHandoff(url, req), { ok: false, status: 503, code: null });
    assert.deepEqual(bodies[0], { call_id: callId, text: "회의 잡아 줘", phone_mark: true });
    assert.deepEqual(Object.keys(bodies[1]).sort(), ["call_id", "phone_mark", "text"]);
  } finally { server.stop(true); }
  assert.deepEqual(await postGateHandoff(url, { callId, text: "x", phoneMark: false }), { ok: false, status: 0, code: "unreachable" });
});

test("postGateHandoff takes no redirect, no order without a message id, and reports a cut-off answer as a timeout", async () => {
  const answers = [
    () => Response.redirect("http://127.0.0.1:9/elsewhere", 302),
    () => Response.json({ message_id: "not-a-snowflake" }),
    () => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{"message_id":')); } }), { headers: { "content-type": "application/json" } }),
  ];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => answers.shift()() });
  const url = `http://127.0.0.1:${server.port}/_gate/handoff`;
  const req = { callId, text: "회의 잡아 줘", phoneMark: false };
  try {
    assert.deepEqual(await postGateHandoff(url, req), { ok: false, status: 0, code: "unreachable" });
    assert.deepEqual(await postGateHandoff(url, req), { ok: false, status: 200, code: null });
    assert.deepEqual(await postGateHandoff(url, req, { timeoutMs: 200 }), { ok: false, status: 0, code: "timeout" }); // the timeout is what is tested
  } finally { server.stop(true); }
});

function bridge(gate) {
  const out = { gate: [], info: [], notice: [], remember: [] };
  const d = {
    postGate: async (req) => { out.gate.push(req); return gate; },
    postInfo: async (kind, text) => { out.info.push({ kind, text }); return posted; },
    notice: (n) => out.notice.push(n),
    remember: (id) => out.remember.push(id),
    log: () => {},
  };
  return { out, d };
}
const ownerCall = { source: "phone", test: false, callId };
const order = (m, extra = {}) => ({ m: { turn: 3, ...m }, phoneFrom: ownerCall, owner: true, test: false, message: false, ...extra });
const orderShaped = (text) => /^(\[시험\] )?형 통화 지시/.test(text);

test("a confirmed order from his number goes only to the gate", async () => {
  const { out, d } = bridge({ ok: true, id: posted });
  const r = await routeHandoff(order({ text: "내일 회의 잡아 줘", confirmed: true }), d);
  assert.deepEqual(r, { ok: true, id: posted, phone: false });
  assert.deepEqual(out.gate, [{ callId, text: "내일 회의 잡아 줘", phoneMark: false }]);
  assert.deepEqual(out.info, []);
  assert.deepEqual(out.notice, [{ id: posted, kind: "phone_owner_confirmed", owner_call: true, call_id: callId }]);
  assert.deepEqual(out.remember, [posted]);

  const asked = bridge({ ok: true, id: posted });
  const r2 = await routeHandoff(order({ text: "끝나면 전화로 알려 줘", confirmed: true, callback: true }), asked.d);
  assert.equal(r2.phone, true);
  assert.equal(asked.out.gate[0].phoneMark, true);
  assert.equal(asked.out.notice[0].kind, "phone_callback");
});

test("a refused order never leaves as an order post: one refused note, and the call is told it failed", async () => {
  const { out, d } = bridge({ ok: false, status: 403, code: "handoff-call-unverified" });
  const r = await routeHandoff(order({ text: "내일 회의 잡아 줘", confirmed: true }), d);
  assert.deepEqual(r, { ok: false, why: "gate_refused", code: "handoff-call-unverified" });
  assert.equal(out.gate.length, 1);
  assert.deepEqual(out.info.map((p) => p.kind), ["phone_handoff_refused"]);
  assert.equal(out.info.some((p) => orderShaped(p.text)), false);
  assert.deepEqual(out.remember, []);

  const empty = bridge({ ok: true, id: posted });
  const r2 = await routeHandoff(order({ text: "<@>", confirmed: true }), empty.d);
  assert.equal(r2.why, "gate_refused");
  assert.deepEqual(empty.out.gate, []);
});

test("every other kind is a display-only note and never asks the gate", async () => {
  const cases = [
    [order({ text: "그대로 적어 줘", dictation: true, confirmed: true }), "phone_dictation", "phone_dictation"],
    [order({ text: "내일 날씨 어때", ask: true }), "phone_question", "phone_question"],
    [order({ text: "회의 잡아 줘", unconfirmed: true }), "phone_unconfirmed", "phone_unconfirmed"],
    [order({ text: "회의 잡아 줘" }), "phone_review", "phone_review"],
    [{ m: { turn: 1, text: "전화 부탁드려요" }, phoneFrom: { source: "phone", test: false, callId, message: true, from4: "0123" }, owner: false, test: false, message: true }, "phone_message", "message"],
    [{ m: { turn: 1, text: "회의 잡아 줘", confirmed: true }, phoneFrom: undefined, owner: true, test: false, message: false }, "phone_review", "phone_review"],
  ];
  for (const [input, kind, noticeKind] of cases) {
    const { out, d } = bridge({ ok: true, id: posted });
    const r = await routeHandoff(input, d);
    assert.equal(r.ok, true, kind);
    assert.deepEqual(out.gate, [], kind);
    assert.deepEqual(out.info.map((p) => p.kind), [kind]);
    assert.equal(orderShaped(out.info[0].text), false, kind);
    assert.equal(out.notice[0].kind, noticeKind);
  }
});

test("a confirmed order the gate refused leaves its one note: hanging up does not add an 'unconfirmed' one", async () => {
  const { out, d } = bridge({ ok: false, status: 403, code: "handoff-call-unverified" });
  const pending = pendingReadback();
  pending.set({ turn: 3, text: "내일 회의 잡아 줘" });
  const m = { turn: 3, text: "내일 회의 잡아 줘", confirmed: true };
  pending.sent(m); // phone.mjs, as the handoff message arrives
  pending.settle(m, await routeHandoff(order(m), d));
  const pj = pending.take(); // he hangs up: phone.mjs posts what is still pending as 'unconfirmed'
  if (pj) await routeHandoff(order({ turn: pj.turn, text: pj.text, unconfirmed: true }), d);
  assert.deepEqual(out.info.map((p) => p.kind), ["phone_handoff_refused"]);
});

test("he says '응' and hangs up while the gate is still being asked: still one note", async () => {
  let answer, asked;
  const gateAnswer = new Promise((res) => { answer = res; });
  const reached = new Promise((res) => { asked = res; });
  const { out, d } = bridge(null);
  d.postGate = (req) => { out.gate.push(req); asked(); return gateAnswer; };
  const pending = pendingReadback();
  pending.set({ turn: 3, text: "내일 회의 잡아 줘" });
  const m = { turn: 3, text: "내일 회의 잡아 줘", confirmed: true };
  pending.sent(m);
  const routed = routeHandoff(order(m), d).then((r) => pending.settle(m, r));
  await reached; // the gate is being asked when he hangs up
  const pj = pending.take();
  if (pj) await routeHandoff(order({ turn: pj.turn, text: pj.text, unconfirmed: true }), d);
  answer({ ok: false, status: 403, code: "handoff-call-unverified" });
  await routed;
  assert.equal(pj, null);
  assert.deepEqual(out.info.map((p) => p.kind), ["phone_handoff_refused"]);
});

test("a read-back he hung up on is posted once, his no drops it, and a failed note is kept for the hang-up", () => {
  const pending = pendingReadback();
  pending.set({ turn: 1, text: "회의" });
  assert.deepEqual(pending.take(), { turn: 1, text: "회의" });
  assert.equal(pending.take(), null);
  pending.set({ turn: 2, text: "회의" });
  pending.clear();
  assert.equal(pending.take(), null);
  pending.set({ turn: 3, text: "회의" });
  pending.settle({ turn: 3, text: "회의" }, { ok: false, why: "post_failed" });
  assert.deepEqual(pending.take(), { turn: 3, text: "회의" });
});

test("one stream per call id, and the id is free again once that socket closes", () => {
  const guard = streamGuard();
  const first = new EventEmitter();
  assert.equal(guard.admit("call-1", first), true);
  assert.equal(guard.admit("call-1", new EventEmitter()), false);
  assert.equal(guard.admit("call-2", new EventEmitter()), true);
  first.emit("close"); // the handshake failed or the call ended
  assert.equal(guard.admit("call-1", new EventEmitter()), true);
});

test("a note that asks for a call never promises one: only the gate's order posts ring him", async () => {
  const { d } = bridge({ ok: true, id: posted });
  const ask = await routeHandoff(order({ text: "그거 확인하고 전화로 알려 줘", ask: true }), d);
  const review = await routeHandoff(order({ text: "전화로 알려 줘" }, { phoneFrom: undefined }), d);
  const gate = await routeHandoff(order({ text: "회의 잡고 전화로 알려 줘", confirmed: true }), d);
  assert.deepEqual([ask.ok, ask.phone, review.ok, review.phone, gate.ok, gate.phone], [true, false, true, false, true, true]);
});

test("a long note is cut by code point, never through an emoji", async () => {
  const { out, d } = bridge({ ok: true, id: posted });
  await routeHandoff(order({ text: "가".repeat(1499) + "😀끝" }, { phoneFrom: undefined }), d);
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(out.info[0].text));
  assert.ok(out.info[0].text.endsWith("😀"));
});

test("a confirmed dictation is a note, so the read-back stays for the hang-up", () => {
  const pending = pendingReadback();
  pending.set({ turn: 3, text: "회의" });
  pending.sent({ turn: 4, text: "회의", confirmed: true, dictation: true });
  assert.deepEqual(pending.take(), { turn: 3, text: "회의" });
});

test("a confirmed dictation settles the read-back once it is posted, like any note", () => {
  const pending = pendingReadback();
  const dictation = { turn: 4, text: "회의", confirmed: true, dictation: true };
  pending.set({ turn: 3, text: "회의" });
  pending.sent(dictation);
  pending.settle(dictation, { ok: false, why: "post_failed" });
  assert.deepEqual(pending.take(), { turn: 3, text: "회의" });
  pending.set({ turn: 3, text: "회의" });
  pending.sent(dictation);
  pending.settle(dictation, { ok: true, id: posted });
  assert.equal(pending.take(), null);
});

test("a call id that had a session is refused after it ends, for longer than a signature stays valid", () => {
  let t = 1_000_000;
  const guard = streamGuard({ now: () => t });
  const first = new EventEmitter();
  assert.equal(guard.admit("call-1", first), true);
  guard.started("call-1");
  first.emit("close");
  assert.equal(guard.admit("call-1", new EventEmitter()), false); // a replayed header set
  t += 301_000; // the signature's 300 s are over
  assert.equal(guard.admit("call-1", new EventEmitter()), false);
  t += 300_000;
  assert.equal(guard.admit("call-1", new EventEmitter()), true);
});

test("a call longer than the refusal window is still refused right after it ends, and a closed socket is not admitted", () => {
  let t = 1_000_000;
  const guard = streamGuard({ now: () => t });
  const call = new EventEmitter();
  assert.equal(guard.admit("call-2", call), true);
  guard.started("call-2");
  t += 700_000; // an 11-minute call
  call.emit("close");
  assert.equal(guard.admit("call-2", new EventEmitter()), false);
  t += 599_000;
  assert.equal(guard.admit("call-2", new EventEmitter()), false);
  t += 2_000;
  assert.equal(guard.admit("call-2", new EventEmitter()), true);
  assert.equal(guard.admit("", new EventEmitter()), false); // no call id, no stream
  assert.equal(guard.admit(undefined, new EventEmitter()), false);
  const dead = Object.assign(new EventEmitter(), { destroyed: true });
  assert.equal(guard.admit("call-3", dead), false);
  assert.equal(guard.admit("call-3", new EventEmitter()), true);
});

test("a test call and a stranger post nothing", async () => {
  for (const input of [order({ text: "회의 잡아 줘", confirmed: true }, { test: true, phoneFrom: { ...ownerCall, test: true }, owner: false }),
    order({ text: "회의 잡아 줘", confirmed: true }, { owner: false })]) {
    const { out, d } = bridge({ ok: true, id: posted });
    await routeHandoff(input, d);
    assert.deepEqual([out.gate, out.info, out.notice], [[], [], []]);
  }
});

test("a lead reply rings him only for the gate's order he marked, in the post or by his reply", () => {
  const post = (author, content, id = posted) => ({ id, channelId: channel, author: { id: author }, content });
  const opts = { channel, gate: gateBot, marked: new Set(["123456789012345679"]) };
  assert.ok(phoneAskedOrder(post(gateBot, `형 통화 지시${PHONE_MARK}: 회의`), opts));
  // any other bot's order post rings nobody, the bridge's own login bot (the lead's bot since 2026-12-10) included
  assert.equal(phoneAskedOrder(post(oldBot, `형 통화 지시${PHONE_MARK}: 회의`), opts), false);
  assert.equal(phoneAskedOrder(post(oldBot, "형 통화 지시: 회의", "123456789012345679"), opts), false);
  assert.equal(phoneAskedOrder(post(gateBot, `형 통화 지시${PHONE_MARK}: 회의`), { ...opts, gate: undefined }), false);
  assert.ok(phoneAskedOrder(post(gateBot, "형 통화 지시: 회의", "123456789012345679"), opts));
  assert.equal(phoneAskedOrder(post(gateBot, "형 통화 지시: 회의"), opts), false);
  assert.equal(phoneAskedOrder(post("123456789012345678", `형 통화 지시${PHONE_MARK}: 회의`), opts), false);
  assert.equal(phoneAskedOrder(post(gateBot, `형 통화 질문(통화 중 답 필요)${PHONE_MARK}: 회의`), opts), false);
  // a note marked by his reply is still no order: neither its words nor the poster's bot ring him
  assert.equal(phoneAskedOrder(post(gateBot, `${INFO_PREFIX}통화 메모(확인 안 됨): 회의`, "123456789012345679"), opts), false);
  assert.equal(phoneAskedOrder(post("123456789012345674", "형 통화 지시: 회의", "123456789012345679"), opts), false);
});

test("only a lead bot's own words are read to him, whichever bot the bridge logs in as", () => {
  const leadBot = "123456789012345675";
  const opts = { leadBots: new Set([leadBot]), handoffIds: new Set([posted]) };
  const msg = (author, content, { id = "123456789012345676", bot = true } = {}) => ({ id, author: { id: author, bot }, content });
  assert.ok(isLeadReplyPost(msg(leadBot, "3시로 잡았어"), opts));
  assert.equal(isLeadReplyPost(msg(oldBot, "3시로 잡았어"), opts), false); // the login bot is no lead bot by itself
  assert.equal(isLeadReplyPost(msg(leadBot, "3시로 잡았어", { bot: false }), opts), false);
  assert.equal(isLeadReplyPost(msg(leadBot, "통화 메모: 회의", { id: posted }), opts), false); // one of its handoff posts
  assert.equal(isLeadReplyPost(msg(leadBot, `${INFO_PREFIX}형, 통화가 끝났어. 답은 글로 봐 줘.`), opts), false); // the poster's note
  assert.equal(isLeadReplyPost(msg(leadBot, `형 통화 지시${PHONE_MARK}: 회의`), opts), false);
  assert.equal(isLeadReplyPost(msg(leadBot, "[시험] 형 통화 지시: 회의"), opts), false);
});

test("a refused or unconfirmed note always fits the poster's 2000 units, cut by code point", async () => {
  const heard = "😀".repeat(1500); // 3000 UTF-16 units
  const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
  const refused = bridge({ ok: false, status: 403, code: "handoff-call-unverified" });
  await routeHandoff(order({ text: heard, confirmed: true }), refused.d);
  const unconfirmed = bridge(null);
  await routeHandoff(order({ text: heard, unconfirmed: true }), unconfirmed.d);
  for (const { text } of [refused.out.info[0], unconfirmed.out.info[0]]) {
    assert.ok(text.length <= 2000 - INFO_PREFIX.length && !lone.test(text), String(text.length));
  }
  assert.ok(unconfirmed.out.info[0].text.endsWith("전화는 하지 마)"));
});
