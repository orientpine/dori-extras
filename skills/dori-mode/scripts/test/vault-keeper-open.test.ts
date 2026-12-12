import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keepConfig, keepTick, type KeepDeps } from "../../setups/moodori-vpn-keep/keep.ts";
import { keeperOpen } from "../../setups/moodori-vpn-keep/keeper-open.ts";
import { granted } from "../../setups/moodori-vpn-keep/vault-edge.ts";

const THU_0040_KST = new Date("2026-12-09T15:40:00Z"), NOW = THU_0040_KST.getTime(); // outside the weekday 08-20 KST window
const LINK = "https://discord.com/channels/111111111111111111/222222222222222222/1580551105988005970";
const TWO = `${LINK} https://discord.com/channels/111111111111111111/222222222222222222/1580552140890312867`;
const me = { uid: process.getuid?.() ?? -1, gid: process.getgid?.() ?? -1 };
const options = () => {
  const c = keepConfig({ enabled: true, pcSsh: "user@pc.example", vpnUrl: "https://vpn.example.com/", credsCommand: ["x"], motpFile: "/x/motp.json", maxFails: 1 });
  if (!c.on) throw new Error("expected on");
  return c.options;
};
// The vault's state folder of a test: its grant and ledger, and root's grant path, which stays absent.
const vault = () => {
  const dir = mkdtempSync(join(tmpdir(), "keeper-open-"));
  const paths = { grant: join(dir, "vault-grant"), ledger: join(dir, "vault-grant.jsonl") };
  const live = (ms: number, owner = me.uid) => granted(ms, join(dir, "no-root-grant"), me, { path: paths.grant, uid: owner });
  return { dir, paths, live, done: () => rmSync(dir, { recursive: true, force: true }) };
};
// a keeper round outside its hours: it runs (state, then a login) only while the window is open
const round = async (grant: (ms: number) => boolean, paused = false) => {
  const calls: string[] = [];
  const d = { paused: async () => paused, state: async () => { calls.push("state"); return "DOWN"; }, link: async () => ({ up: false, why: "x" }),
    wait: async () => {}, ensureAgents: async () => {}, login: async () => { calls.push("login"); return "FAIL"; }, restartAgent: async () => {},
    restartEdge: async () => {}, sent: () => false, stop: async () => {}, log: () => {}, granted: grant } as KeepDeps;
  await keepTick(options(), { fails: 0 }, d, THU_0040_KST);
  return calls.slice(0, 2);
};

test("keeper.open within the caps lets the keeper work outside its hours; keeper.close ends that at once", async () => {
  const v = vault();
  try {
    expect(await round(v.live)).toEqual([]);
    expect(keeperOpen(["open", "30", LINK], NOW, v.paths)).toBe("ok");
    expect([v.live(NOW), v.live(NOW + 29 * 60_000), v.live(NOW + 30 * 60_000)]).toEqual([true, true, false]);
    expect(await round(v.live)).toEqual(["state", "login"]);
    // an extension sets the later expiry; the day counts only the minutes it adds
    expect(keeperOpen(["open", "60", TWO], NOW, v.paths)).toBe("ok");
    const rows = readFileSync(v.paths.ledger, "utf8").trim().split("\n").map(l => JSON.parse(l));
    expect(rows.map(r => [r.op, r.minutes, r.reason])).toEqual([["open", 30, LINK], ["open", 30, TWO]]);
    expect(v.live(NOW + 59 * 60_000)).toBe(true);
    expect(keeperOpen(["close"], NOW, v.paths)).toBe("ok");
    expect([v.live(NOW), existsSync(v.paths.grant), await round(v.live)]).toEqual([false, false, []]);
  } finally { v.done(); }
});

test("over 60 minutes or a missing or malformed reason is refused with nothing written", () => {
  const v = vault();
  try {
    for (const argv of [["open", "61", LINK], ["open", "0", LINK], ["open", "030", LINK], ["open", "30"], ["open", "30", `${LINK}?x=1`],
      ["open", "30", "https://discord.com/channels/1/2/3"], ["open", "30", LINK.replace("https", "http")], ["open", "30", LINK, "x"], ["close", "x"], ["grant"],
      ["open", "30", `${TWO} ${LINK} ${LINK}`], ["open", "30", `${LINK}  ${LINK}`], ["open", "30", `${LINK} `], ["open", "30", `${LINK} x`]])
      expect(keeperOpen(argv, NOW, v.paths)).toBe("refused");
    expect([existsSync(v.paths.grant), existsSync(v.paths.ledger)]).toEqual([false, false]);
  } finally { v.done(); }
});

test("no daily cap: hour after hour past 600 minutes in one KST day still opens, and each open is logged with its minutes", () => {
  const v = vault();
  try {
    const answers = Array.from({ length: 11 }, (_, i) => keeperOpen(["open", "60", LINK], NOW + i * 3_600_000, v.paths));
    expect(answers).toEqual(Array(11).fill("ok"));
    expect(v.live(NOW + 10 * 3_600_000 + 59 * 60_000)).toBe(true);
    const rows = readFileSync(v.paths.ledger, "utf8").trim().split("\n").map(l => JSON.parse(l));
    expect(rows.map(r => [r.op, r.minutes])).toEqual(Array(11).fill(["open", 60]));
  } finally { v.done(); }
});

test("an expired, too long, wrongly owned or moded vault grant is ignored, and a pause still wins over an open one", async () => {
  const v = vault();
  try {
    const at = (body: string, mode = 0o600) => { writeFileSync(v.paths.grant, body); chmodSync(v.paths.grant, mode); };
    at(`${NOW - 1}\n`);
    expect(v.live(NOW)).toBe(false);
    at(`${NOW + 61 * 60_000}\n`);
    expect(v.live(NOW)).toBe(false);
    at(`${NOW + 30 * 60_000}\n`, 0o644);
    expect(v.live(NOW)).toBe(false);
    at(`${NOW + 30 * 60_000}\n`);
    expect([v.live(NOW), v.live(NOW, me.uid + 1)]).toEqual([true, false]);
    expect(await round(v.live, true)).toEqual([]);
  } finally { v.done(); }
});

test("root's grant behaves as before beside the vault's", () => {
  const v = vault();
  try {
    const root = join(v.dir, "root-grant");
    writeFileSync(root, `${NOW + 30 * 60_000}\n`);
    chmodSync(root, 0o640);
    expect(granted(NOW, root, me, { path: v.paths.grant, uid: me.uid })).toBe(true);
    chmodSync(root, 0o600);
    expect(granted(NOW, root, me, { path: v.paths.grant, uid: me.uid })).toBe(false);
  } finally { v.done(); }
});
