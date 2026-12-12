import { afterEach, expect, test } from "bun:test";
import { cleanMenuTree, cleanProbe, guardedRead, listRead, menuTreeRead, probeRead, project } from "../../setups/moodori-vpn-keep/mis-status.ts";
import { tryEdgeLock } from "../../setups/moodori-vpn-keep/vault-edge.ts";
import { budget, cleanScratch, fakeEdge, lockFile, now, OWNER_TABS, q, SECRET, site, spaSite, type Scenario, url } from "./fixtures/mis-status-edge.ts";

afterEach(cleanScratch);

test.skipIf(process.platform !== "linux")("conflicting open description prevents even the VPN probe; DOWN and STOP prevent reads", async () => {
  const lock = lockFile();
  const release = tryEdgeLock(lock)!;
  let probes = 0, reads = 0;
  const probe = async () => { ++probes; return "DOWN"; };
  const read = async () => ++reads;
  try { await expect(guardedRead(lock, () => true, probe, read)).rejects.toThrow("keeper_busy"); }
  finally { release(); }
  expect(probes).toBe(0);
  await expect(guardedRead(lock, () => true, probe, read)).rejects.toThrow("vpn_unavailable");
  await expect(guardedRead(lock, () => false, probe, read)).rejects.toThrow("vpn_unavailable");
  expect([probes, reads]).toEqual([1, 0]);
  expect(await guardedRead(lock, () => true, async () => "UP", read)).toBe(1);
});

test("second projection discards upstream secrets and refuses unrecognized status/date", () => {
  expect(project({ status: "completed", date: "2026-12-01", body: "private", session: "private" }, "document"))
    .toEqual({ status: "completed", date: "2026-12-01" });
  expect(() => project({ status: "body text", date: "2026-12-01" }, "document")).toThrow();
  expect(() => project({ count: 3, date: "2026-02-30" }, "count")).toThrow();
});

test.skipIf(process.platform !== "linux")("each read opens, loads and closes its own tab under the edge lock; owner tabs untouched", async () => {
  const lock = lockFile();
  const edge = fakeEdge(lock, { loadingPolls: 2 });
  try {
    const read = (query: typeof q) => guardedRead(lock, () => true, async () => "UP", () => listRead(site, query, edge.sock, now));
    expect(await read(q)).toEqual({ status: "completed", date: "2026-12-01" });
    expect(await read({ ...q, kind: "count", from: "2026-12-01", to: "2026-12-01" })).toMatchObject({ count: 1 });
    expect(edge.log.created).toEqual(["own-1", "own-2"]);
    expect(edge.log.closed).toEqual(["own-1", "own-2"]);
    expect(edge.log.attached).toEqual(["own-1", "own-2"]);
    expect(edge.log.lockHeld).toEqual([true, true, true, true]);
    expect(edge.log.listed).toBe(0);
    expect(edge.log.cmds.filter(c => c === "Page.navigate")).toHaveLength(2);
    for (const id of OWNER_TABS) expect([...edge.log.attached, ...edge.log.closed]).not.toContain(id);
  } finally { await edge.stop(); }
});

test.skipIf(process.platform === "win32")("a sign-in page or auth prompt closes our tab and fails with the fixed code", async () => {
  for (const sc of [{ href: "https://sso.example.invalid/login" }, { password: true }, { dialog: true }, { status: 401 }]) {
    const edge = fakeEdge(lockFile(), sc);
    try {
      await expect(listRead(site, q, edge.sock, now)).rejects.toThrow("owner_auth_required");
      await expect(probeRead(url, edge.sock, now)).rejects.toThrow("owner_auth_required");
      expect(edge.log.closed).toEqual(edge.log.created);
      expect(edge.log.created).toHaveLength(2);
      expect(edge.log.cmds).not.toContain("Input.insertText");
      expect(edge.log.cmds).not.toContain("Input.dispatchKeyEvent");
    } finally { await edge.stop(); }
  }
});

test.skipIf(process.platform === "win32")("a transient sign-in hop that returns to the list is not a sign-in page", async () => {
  const edge = fakeEdge(lockFile(), { hop: 3 });
  try {
    expect(await listRead(site, q, edge.sock, now)).toEqual({ status: "completed", date: "2026-12-01" });
    expect(edge.log.closed).toEqual(["own-1"]);
  } finally { await edge.stop(); }
});

test.skipIf(process.platform === "win32")("an incomplete list never answers and the tab is still closed", async () => {
  const edge = fakeEdge(lockFile(), { total: 3 });
  try {
    await expect(listRead(site, q, edge.sock, budget(2100))).rejects.toThrow("unavailable");
    expect(edge.log.closed).toEqual(["own-1"]);
  } finally { await edge.stop(); }
});

test.skipIf(process.platform === "win32")("structure probe prints paths, column ids and types, never a value or data-derived key", async () => {
  const edge = fakeEdge(lockFile());
  try {
    const p = await probeRead(url, edge.sock, now);
    const text = JSON.stringify(p);
    for (const s of [...SECRET, "other", "unknown", "20260101"]) expect(text).not.toContain(s);
    expect(p.datasets).toEqual([{ path: ["mainframe", "form", "ds_list"], rows: 2, columns: ["owner", "id", "phase", "day"].map((id, i) => ({
      id, type: "STRING", size: 32, first: { t: "string", len: ["other", SECRET[1]!, "unknown", "20260101"][i]!.length } })) }]);
    expect(p.grids).toEqual([{ path: ["mainframe", "form", "grid"], binds: "ds_list" }]);
    expect(p.totals).toEqual([{ path: ["total"], rows_of: [0] }]);
    expect(p.calls).toEqual([]);
    expect(edge.log.closed).toEqual(["own-1"]);
  } finally { await edge.stop(); }
});

async function slowRead(sc: Scenario, s: typeof site) {
  const edge = fakeEdge(lockFile(), sc);
  try {
    const at = Date.now();
    await expect(listRead(s, q, edge.sock, budget(2100))).rejects.toThrow("unavailable");
    // The end time plus at most one evaluate (3 s) and the tab close (2 s) is the hard bound.
    expect(Date.now() - at).toBeLessThan(2100 + 3000 + 2000);
    expect(edge.log.created).toEqual(["own-1"]);
    expect(edge.log.closed).toEqual(["own-1"]);
  } finally { await edge.stop(); }
}
test.skipIf(process.platform === "win32")("a slow menu-opened list ends as the fixed unavailable within one end time, its tab closed",
  () => slowRead({ spa: true, late: "never", slow: 20 }, spaSite));
test.skipIf(process.platform === "win32")("a slow plain list ends as the fixed unavailable within one end time, its tab closed",
  () => slowRead({ loadingPolls: 1e9, slow: 20 }, site));

test.skipIf(process.platform === "win32")("a read with too little time left opens no tab", async () => {
  const edge = fakeEdge(lockFile(), { spa: true });
  try {
    await expect(listRead(spaSite, q, edge.sock, budget(1000))).rejects.toThrow("unavailable");
    await expect(menuTreeRead(url, edge.sock, budget(1000))).rejects.toThrow("unavailable");
    expect(edge.log.created).toEqual([]);
  } finally { await edge.stop(); }
});

test.skipIf(process.platform === "win32")("without a menu, an empty list counts only after its load was seen", async () => {
  const count = { ...q, kind: "count" as const };
  const instant = fakeEdge(lockFile(), { emptyList: true });
  try { await expect(listRead(site, count, instant.sock, budget(2100))).rejects.toThrow("unavailable"); }
  finally { await instant.stop(); }
  const seen = fakeEdge(lockFile(), { emptyList: true, loadingPolls: 2 });
  try { expect(await listRead(site, count, seen.sock, now)).toMatchObject({ count: 0 }); }
  finally { await seen.stop(); }
});

test.skipIf(process.platform !== "linux")("a page that never answers ends by the end time plus the tab close, tab closed and tunnel stopped", async () => {
  const lock = lockFile();
  const edge = fakeEdge(lock, { spa: true, mute: true });
  let stopped = false;
  try {
    const o = budget(2100), at = Date.now();
    await expect(guardedRead(lock, () => true, async () => "UP", async () => {
      try { return await listRead(spaSite, q, edge.sock, o); } finally { stopped = true; }
    })).rejects.toThrow("unavailable");
    expect(Date.now()).toBeLessThan(o.end + 5000);
    expect(Date.now() - at).toBeGreaterThanOrEqual(2000);
    expect([edge.log.created, edge.log.closed, stopped]).toEqual([["own-1"], ["own-1"], true]);
  } finally { await edge.stop(); }
});

test("menu-tree output is rebuilt outside the page: control characters, long or non-form values, bad paths and write calls dropped", () => {
  const ok = { id: "M1", label: "list", form: "work::a.xfdl" };
  expect(cleanMenuTree({
    menus: [
      { path: ["mainframe", "ds_menu"], rows: [ok, { ...ok, label: "a\u0007b" }, { ...ok, id: "x".repeat(101) }, { ...ok, form: "javascript:alert(1)" },
        { ...ok, form: "work::a.xfdl\n" }, { ...ok, label: "" }, { id: 7, label: "n", form: "work::b.xfdl" },
        { ...ok, label: "a\u009b2Jb" }, { ...ok, label: "list\u202egnp.exe" }, { ...ok, label: "x\u2066y" }], extra: SECRET[0] },
      { path: ["mainframe", SECRET[1]], rows: [ok] }, { path: ["__proto__"], rows: [ok] },
    ],
    calls: [["mainframe", "gfn_openMenu"], ["mainframe", "fn_menuSave"], ["mainframe", SECRET[1]], ["constructor"], "mainframe.x"],
  })).toEqual({ menus: [{ path: ["mainframe", "ds_menu"], rows: [ok] }], calls: [["mainframe", "gfn_openMenu"]] });
});

test("probe output is rebuilt outside the page: values, data-shaped names and extra fields are dropped", () => {
  const hostile = {
    datasets: [
      { path: ["form", "ds"], rows: 1, value: SECRET[0], columns: [
        { id: "NAME", type: "STRING", size: 10, first: { t: "string", len: 14, v: SECRET[0] } },
        { id: SECRET[0], type: SECRET[3], size: 1 }, { id: SECRET[1] }, { id: "STAT", type: "STRING", first: { t: SECRET[0], len: 3 } }] },
      { path: ["form", SECRET[1]], rows: 1, columns: [] },
    ],
    grids: [{ path: ["form", "grid"], binds: SECRET[0] }, { path: [SECRET[1]], binds: "ds" }],
    totals: [{ path: ["form", "cache", SECRET[1], "n"], rows_of: [0] }, { path: ["form", "cnt"], rows_of: [0], n: 1 }],
    calls: [["form", "fn_search"], ["form", "fn_save"], ["form", SECRET[1]]],
  };
  const p = cleanProbe(hostile);
  for (const s of SECRET) expect(JSON.stringify(p)).not.toContain(s);
  expect(p).toEqual({
    datasets: [{ path: ["form", "ds"], rows: 1, columns: [
      { id: "NAME", type: "STRING", size: 10, first: { t: "string", len: 14 } }, { id: null }, { id: null },
      { id: "STAT", type: "STRING", size: null, first: null }] }],
    grids: [],
    totals: [{ path: ["form", "cnt"], rows_of: [0] }],
    calls: [["form", "fn_search"]],
  });
});
