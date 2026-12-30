import { afterEach, expect, test } from "bun:test";
import { existsSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RefreshBack } from "../../setups/discord-aoe/kakao-core.ts";
import { nextLogin } from "../../setups/discord-aoe/kakao-watch.ts";
import { cleanScratch, fakeKakao, inbox, json, MIN, msg, offline, refused, setup, START, watch } from "./fixtures/kakao-watch.ts";

afterEach(cleanScratch);
const rooms = Object.fromEntries(Array.from({ length: 43 }, (_, i) => [`r${i}`, { id: String(100 + i) }]));
const DAY = 24 * 60 * MIN;
const minutes = (at: readonly number[]) => at.map((t) => Math.round((t - START) / MIN));

test("a day with messages in 43 rooms is one login: nothing polls, and commands use the same connection", async () => {
  const o = setup({ rooms });
  const k = fakeKakao({});
  const w = watch(o, k);
  await w.pass(MIN);
  const asked = k.calls.length;
  await w.pass(DAY / 2);
  expect(k.calls.length).toBe(asked);
  for (let i = 0; i < 43; i++) k.arrive(String(100 + i), msg("7", 2, "hi", w.time.now() / 1000));
  await w.pass(DAY / 2);
  for (const words of [["chat", "list"], ["message", "list", "100"], ["message", "send", "100", "x"], ["member", "list", "100"], ["whoami"]]) expect((await w.ask(words)).code).toBe(0);
  expect([k.at.length, inbox(o).length, json(o.logins).length]).toEqual([1, 43, 1]);
  await w.quit();
});

test("a dropped connection is not used again: one new login after a minute, longer each time it does not last, and what was missed is fetched once", async () => {
  const o = setup({ rooms: { R: { id: "100" } }, cursors: { "100": "5" }, marked: { "100": "5" } });
  const k = fakeKakao({});
  const w = watch(o, k);
  await w.pass(60 * MIN);
  k.event("disconnected");
  k.arrive("100", msg("6", 2, "missed"), false);
  await w.pass(30_000);
  expect([k.at.length, (await w.ask(["message", "list", "100"])).code]).toEqual([1, 3]);
  await w.pass(MIN);
  expect([minutes(k.at), inbox(o).map((r) => r.id)]).toEqual([[0, 61], ["6"]]);
  for (let i = 0; i < 8; i++) {
    k.event("disconnected");
    await w.pass(60 * MIN + 1000);
  }
  const waits = minutes(k.at).slice(2).map((m, i) => m - (minutes(k.at)[i + 1] ?? 0));
  // a connection that ended at once: 2 min, then doubled; one that lasted past 30 min starts over at 1 min
  expect(waits.every((m) => m <= 61)).toBe(true);
  expect(nextLogin([1, 2, 3, 4, 5, 6, 7].map((i) => ({ at: i * 1000, why: "x", end: i * 1000 + 1 }))) - 7001).toBe(60 * MIN);
  expect(nextLogin([1, 2, 3].map((i) => ({ at: i * 1000, why: "x", end: i * 1000 + 1 }))) - 3001).toBe(8 * MIN);
  await w.quit();
});

test("a server that moves the client gets one login after the wait, not the library's own at once", async () => {
  const k = fakeKakao({});
  const w = watch(setup({ rooms }), k);
  await w.pass(60 * MIN);
  k.move();
  await w.pass(30_000);
  expect(k.at.length).toBe(1);
  await w.pass(MIN);
  expect([k.at.length, w.kinds().filter((l) => l === "KAKAO_SESSION_DOWN").length, w.lines.some((l) => l.includes("moved: the server moved"))]).toEqual([2, 1, true]);
  await w.quit();
});

test.each([
  ["a refused login", [refused(-329)], undefined, "status -329"],
  ["a takeover by another device", [], "kicked", "KICKOUT"],
] as const)("%s stops the watcher at once with one alert and no refresh, over a restart too, until the login file changes", async (_label, answers, event, said) => {
  const o = setup({ rooms });
  const k = fakeKakao({}, [...answers]);
  let refreshes = 0;
  const refresh = async (): Promise<RefreshBack> => (refreshes++, { ok: true });
  const w = watch(o, k, refresh);
  await w.pass(MIN);
  if (event) k.event(event);
  await w.pass(DAY);
  expect([k.at.length, refreshes, w.kinds().filter((l) => l === "KAKAO_AUTH_EXPIRED").length, inbox(o).map((r) => r.kind), w.locks.held]).toEqual([1, 0, 1, ["kakao-auth-expired"], 0]);
  expect(w.lines.find((l) => l.startsWith("KAKAO_AUTH_EXPIRED"))).toContain(said);
  for (const words of [["message", "send", "100", "x"], ["message", "upload", "100", o.rooms], ["message", "upload", "--as", "multi", "100", o.rooms, o.expired], ["message", "list", "100"], ["whoami"]]) {
    const off = await w.ask(words);
    expect([off.code, off.err]).toEqual([3, expect.stringContaining(said)]);
  }
  expect(k.calls.filter((c) => /^(send|file|album)/.test(c))).toEqual([]);
  await w.quit();
  const again = watch(o, k, refresh);
  await again.pass(DAY);
  expect([k.at.length, again.kinds(), inbox(o).length]).toEqual([1, ["KAKAO_AUTH_WAIT"], 1]);
  const cred = join(o.syncDir, "kakaotalk-credentials.json");
  writeFileSync(cred, '{"new":1}');
  utimesSync(cred, new Date(), new Date(Date.now() + 5000));
  await again.pass(MIN);
  expect([k.at.length, existsSync(o.expired)]).toEqual([2, false]);
  await again.quit();
});

test("an expired token (-950) is refreshed once; the refreshed login refused again, or a refresh that fails, stops the watcher", async () => {
  const good = fakeKakao({}, [refused(-950)]);
  const o = setup({ rooms });
  const w = watch(o, good, async () => ({ ok: true }));
  await w.pass(10 * MIN);
  expect([minutes(good.at), w.kinds().includes("KAKAO_SESSION_UP"), inbox(o).length]).toEqual([[0, 2], true, 0]);
  await w.quit();
  let refreshes = 0;
  const twice = fakeKakao({}, [refused(-950), refused(-950)]);
  const w2 = watch(setup({ rooms }), twice, async (): Promise<RefreshBack> => (refreshes++, { ok: true }));
  await w2.pass(DAY);
  expect([twice.at.length, refreshes, w2.lines.at(-1)]).toEqual([2, 1, expect.stringContaining("the refreshed login got -950 again")]);
  await w2.quit();
  const bad = fakeKakao({}, [refused(-950)]);
  const w3 = watch(setup({ rooms }), bad);
  await w3.pass(DAY);
  expect([bad.at.length, w3.lines.at(-1)]).toEqual([1, expect.stringContaining("no_refresh_token")]);
  await w3.quit();
});

test("the daily limit stops the watcher with one alert, a restart does not lift it, and someone who removes the stop file does", async () => {
  const o = setup({ rooms }, { DORI_KAKAO_LOGINS_A_DAY: "3" });
  const k = fakeKakao({});
  const w = watch(o, k);
  for (let i = 0; i < 6; i++) {
    await w.pass(40 * MIN);
    k.event("disconnected");
  }
  await w.pass(10 * MIN);
  expect([k.at.length, w.lines.at(-1), inbox(o).length]).toEqual([3, expect.stringContaining("after 3 logins in 24 h"), 1]);
  expect(w.lines.filter((l) => l.startsWith("KAKAO_LOGIN ")).map((l) => l.split(":")[0])).toEqual([1, 2, 3].map((i) => `KAKAO_LOGIN ${i} of at most 3 in 24 h`));
  await w.quit();
  const again = watch(o, k, undefined, w.time);
  await again.pass(60 * MIN);
  expect(k.at.length).toBe(3);
  rmSync(o.expired);
  await again.pass(MIN);
  expect(k.at.length).toBe(4);
  await again.quit();
});

test("an unreachable network is no login: it is tried again 1 min to 1 h apart, never counted, and a restart right after a login waits", async () => {
  const o = setup({ rooms }, { DORI_KAKAO_LOGINS_A_DAY: "3" });
  const k = fakeKakao({}, Array(9).fill(offline));
  const w = watch(o, k);
  await w.pass(5 * 60 * MIN);
  expect([minutes(k.at), json(o.logins).length, w.kinds().includes("KAKAO_AUTH_EXPIRED")]).toEqual([[0, 1, 3, 7, 15, 31, 63, 123, 183, 243], 1, false]);
  // an outage is said once, after 20 min, in words an alert filter knows (README: [A-Z_]*FAIL)
  const said = () => [w.lines.filter((l) => /^KAKAO_[A-Z_]*FAIL /.test(l)).length, inbox(o).map((r) => r.kind)];
  expect(said()).toEqual([1, ["kakao-no-session"]]);
  k.event("disconnected");
  await w.quit();
  const before = k.at.length;
  const again = watch(o, k, undefined, w.time);
  await again.pass(30_000);
  expect(k.at.length).toBe(before);
  await again.pass(MIN);
  expect(k.at.length).toBe(before + 1);
  await again.quit();
});

test("a login's lock that another process keeps holds the watcher back without a login, and is said once after 20 minutes", async () => {
  const o = setup({ rooms });
  const k = fakeKakao({});
  const w = watch(o, k, undefined, undefined, true);
  await w.pass(5 * 60 * MIN);
  expect([k.at.length, w.kinds().filter((l) => l?.startsWith("KAKAO_LOCK")), inbox(o).map((r) => r.kind)]).toEqual([0, ["KAKAO_LOCK_BUSY"], ["kakao-no-session"]]);
  expect(w.lines.filter((l) => l.startsWith("KAKAO_SESSION_FAIL"))).toEqual([expect.stringContaining("holds the login's lock")]);
  w.locks.busy = false;
  await w.pass(2 * MIN);
  expect(k.at.length).toBe(1);
  await w.quit();
});

test("a dead connection the library does not notice is found within two minutes, or at once by a failing command, and replaced; one that only leaves PING unanswered is kept", async () => {
  const o = setup({ rooms: { R: { id: "100" } }, cursors: { "100": "5" } });
  const k = fakeKakao({});
  const w = watch(o, k);
  await w.pass(40 * MIN);
  k.line.is = "no pings";
  await w.pass(60 * MIN);
  expect(k.at.length).toBe(1);
  k.line.is = "silent";
  k.arrive("100", msg("6", 2, "in the dark"), false);
  await w.pass(3 * MIN);
  expect([k.at.length, inbox(o).map((r) => r.id), w.lines.some((l) => l.startsWith("KAKAO_SESSION_DOWN dropped: the connection is dead"))]).toEqual([2, ["6"], true]);
  await w.pass(40 * MIN);
  k.line.is = "ended";
  expect((await w.ask(["message", "send", "100", "x"])).code).toBe(1);
  await w.pass(MIN + 1000);
  expect([k.at.length, (await w.ask(["message", "send", "100", "x"])).code]).toEqual([3, 0]);
  await w.quit();
});

test("a connection that ends in the moment its login is answered is not taken for a held one", async () => {
  const o = setup({ rooms });
  const k = fakeKakao({});
  k.next.endsAtOnce = true;
  const w = watch(o, k);
  await w.pass(1000);
  expect([(await w.ask(["whoami"])).code, w.kinds().includes("KAKAO_SESSION_UP")]).toEqual([3, false]);
  await w.pass(3 * MIN);
  expect([k.at.length, (await w.ask(["whoami"])).code]).toEqual([2, 0]);
  await w.quit();
});

test("a new sign-in after a stop starts afresh: its token is refreshed once too, and the lifted stop outlives a restart", async () => {
  const o = setup({ rooms });
  let refreshes = 0;
  const refresh = async (): Promise<RefreshBack> => (refreshes++, { ok: true });
  const k = fakeKakao({}, [refused(-950), refused(-950), refused(-950)]);
  const w = watch(o, k, refresh);
  await w.pass(10 * MIN);
  expect([refreshes, existsSync(o.expired)]).toEqual([1, true]);
  rmSync(o.expired);
  await w.pass(2 * MIN);
  expect([refreshes, json(o.logins).slice(0, 2).every((l: { lifted?: boolean }) => l.lifted)]).toEqual([2, true]);
  await w.pass(70 * MIN);
  expect([k.at.length, (await w.ask(["whoami"])).code]).toEqual([4, 0]);
  await w.quit();
});

test("a daily-limit stop lifted while no watcher runs is lifted for the next one too", async () => {
  const o = setup({ rooms }, { DORI_KAKAO_LOGINS_A_DAY: "1" });
  const k = fakeKakao({});
  const w = watch(o, k);
  await w.pass(MIN);
  k.event("disconnected");
  await w.pass(5 * MIN);
  expect([k.at.length, existsSync(o.expired)]).toEqual([1, true]);
  await w.quit();
  rmSync(o.expired);
  const again = watch(o, k, undefined, w.time);
  await again.pass(5 * MIN);
  expect([k.at.length, existsSync(o.expired), (await again.ask(["whoami"])).code]).toEqual([2, false, 0]);
  await again.quit();
});
