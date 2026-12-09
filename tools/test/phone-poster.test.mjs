import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, test } from "bun:test";
import { createPoster } from "../src/phone-poster/main.mjs";
import { atomicJson, INFO_PREFIX, isPhoneAskedHandoff, jobPath, postOrFallback } from "../src/phone-poster/spool.mjs";

const channel = "123456789012345670";
const owner = "123456789012345671";
const zzang = "1555209184281100320";
const posted = "123456789012345672";
const okdori = "123456789012345673";

const roots = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "phone-poster-test-"));
  roots.push(root);
  await Promise.all(["requests", "replies"].map((d) => mkdir(join(root, d))));
  const requests = [];
  const poster = createPoster({ root, channel, owner, token: "fake" }, async (url, init) => {
    if (url.endsWith("/users/@me")) return Response.json({ id: zzang, bot: true });
    assert.ok(url.endsWith(`/channels/${channel}/messages`));
    requests.push(JSON.parse(init.body));
    return Response.json({ channel_id: channel, author: { id: zzang }, id: posted });
  });
  return { root, poster, requests };
}

test("real spool round trip returns ZzangDori ID and contains the authority boundary", async () => {
  const { root, poster, requests } = await fixture();
  const giveUp = AbortSignal.timeout(1500);
  const sending = postOrFallback(root, {
    kind: "relay_result", channel, text: "형 통화 지시: synthetic\n(형 번호 통화 demo)",
    callId: "demo", replyId: "123456789012345674",
  }, () => assert.fail("unexpected fallback"));
  for (; !requests.length && !giveUp.aborted; await delay(10)) await poster.scan();
  assert.deepEqual(await sending, { id: posted });
  assert.equal(requests.length, 1);
  assert.ok(requests[0].content.startsWith(INFO_PREFIX));
  assert.doesNotMatch(requests[0].content, /^형 통화 지시/);
  assert.deepEqual(requests[0].allowed_mentions, { parse: [], replied_user: false, users: [] });
  assert.equal("message_reference" in requests[0], false);
  assert.equal("callId" in requests[0], false);
  assert.equal(requests[0].enforce_nonce, true);
});

test("missing poster invokes one fallback and a later scan does not send the timed-out request", async () => {
  const { root, poster, requests } = await fixture();
  let calls = 0;
  const result = await postOrFallback(root, { kind: "relay_result", channel, text: "synthetic" },
    () => { calls++; return { id: okdori }; }, { waitMs: 110 });
  assert.deepEqual(result, { id: okdori });
  await poster.scan();
  assert.equal(calls, 1);
  assert.equal(requests.length, 0);
});

test("worker rejects handoff kinds, other channels, expired requests, and symlinks", async () => {
  const { root, poster, requests } = await fixture();
  const common = { kind: "relay_result", channel, text: "synthetic", expires: Date.now() + 2000 };
  const rejected = [
    { ...common, kind: "phone_owner_confirmed" },
    { ...common, channel: owner },
    { ...common, expires: Date.now() - 1 },
  ];
  await Promise.all(rejected.map((job, i) => atomicJson(jobPath(root, "requests", String(i).repeat(24)), job)));
  const target = join(root, "not-a-request");
  await atomicJson(target, common);
  await symlink(target, jobPath(root, "requests", "x".repeat(24)));
  await poster.scan();
  assert.equal(requests.length, 0);
});

test("a phone-bridge note kind posts as a note; an unknown kind is dropped with one log line", async () => {
  const root = await mkdtemp(join(tmpdir(), "phone-poster-test-"));
  roots.push(root);
  await Promise.all(["requests", "replies"].map((d) => mkdir(join(root, d))));
  const requests = [];
  const lines = [];
  const poster = createPoster({ root, channel, owner, token: "fake", log: (line) => lines.push(line) }, async (url, init) => {
    if (url.endsWith("/users/@me")) return Response.json({ id: zzang, bot: true });
    requests.push(JSON.parse(init.body));
    return Response.json({ channel_id: channel, author: { id: zzang }, id: posted });
  });
  const job = (kind) => ({ kind, channel, text: "형 통화 지시: synthetic", expires: Date.now() + 2000 });
  await atomicJson(jobPath(root, "requests", "a".repeat(24)), job("phone_handoff_refused"));
  await atomicJson(jobPath(root, "requests", "b".repeat(24)), job("phone_owner_confirmed"));
  await atomicJson(jobPath(root, "requests", "c".repeat(24)), job("<@1>"));
  await poster.scan();
  assert.equal(requests.length, 1);
  assert.ok(requests[0].content.startsWith(INFO_PREFIX));
  assert.deepEqual(requests[0].allowed_mentions.users, []);
  assert.deepEqual(lines.sort(), [`phone_poster_unknown_kind ? ${"c".repeat(24)}`,
    `phone_poster_unknown_kind phone_owner_confirmed ${"b".repeat(24)}`]);
});

test("wrong bot identity refuses the worker before any send", async () => {
  const { root } = await fixture();
  const poster = createPoster({ root, channel, owner, token: "fake" }, async (url) => {
    assert.ok(url.endsWith("/users/@me"));
    return Response.json({ id: okdori, bot: true });
  });
  await assert.rejects(poster.scan(), /phone_poster_identity_refused/);
});

test("only the OkDori order heading in the owner thread authorizes a callback", () => {
  const mark = " (전화로 알림)";
  const post = { channelId: channel, author: { id: okdori }, content: `형 통화 지시${mark}: synthetic` };
  const gate = { channel, author: okdori, mark };
  assert.ok(isPhoneAskedHandoff(post, gate));
  for (const candidate of [
    { ...post, content: `형 통화 질문(통화 중 답 필요)${mark}: synthetic` },
    { ...post, content: `형 통화 지시: body quotes${mark}` },
    { ...post, author: { id: zzang } },
    { ...post, channelId: owner },
  ]) assert.equal(isPhoneAskedHandoff(candidate, gate), false);
});
