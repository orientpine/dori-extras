import { afterEach, expect, test } from "bun:test";
import { listRead, menuTreeRead, probeRead } from "../../setups/moodori-vpn-keep/mis-status.ts";
import { budget, cleanScratch, fakeEdge, listMenu, lockFile, now, q, SECRET, spaSite, url } from "./fixtures/mis-status-edge.ts";

afterEach(cleanScratch);

test.skipIf(process.platform === "win32")("a single-page app opens the list form through its own navigation, then reads it", async () => {
  const edge = fakeEdge(lockFile(), { spa: true });
  try {
    expect(await listRead(spaSite, q, edge.sock, now)).toEqual({ status: "completed", date: "2026-12-01" });
    expect(await listRead({ ...spaSite, menu: { call: ["mainframe", "gfn_openMenu"], arg: "M100", search: ["mainframe", "frame", "form", "fn_search"] } }, q, edge.sock, now))
      .toEqual({ status: "completed", date: "2026-12-01" });
    expect(edge.log.invoked).toEqual(["set_formurl work::ext_list.xfdl", "open M100", "fn_search"]);
    expect(edge.log.closed).toEqual(edge.log.created);
  } finally { await edge.stop(); }
});

test.skipIf(process.platform === "win32")("a write-named navigation or search function is refused before any tab opens", async () => {
  const edge = fakeEdge(lockFile(), { spa: true });
  try {
    for (const menu of [{ call: ["mainframe", "fn_menuDelete"], arg: "M100" },
      { ...listMenu, search: ["mainframe", "frame", "form", "fn_save"] }, { call: ["mainframe", "__proto__"], arg: "x" }]) {
      await expect(listRead({ ...spaSite, menu }, q, edge.sock, now)).rejects.toThrow("unavailable");
      await expect(probeRead(url, edge.sock, now, menu)).rejects.toThrow("unavailable");
    }
    expect(edge.log.created).toEqual([]);
    expect(edge.log.invoked).toEqual([]);
  } finally { await edge.stop(); }
});

test.skipIf(process.platform === "win32")("menu-tree probe prints menu rows and navigation paths only; the opened form's probe lists its search", async () => {
  const edge = fakeEdge(lockFile(), { spa: true });
  try {
    const t = await menuTreeRead(url, edge.sock, now);
    expect(t).toEqual({ menus: [{ path: ["mainframe", "ds_menu"], rows: [
      { id: "M100", label: "외부활동 신청 목록", form: "work::ext_list.xfdl" }, { id: "M200", label: "결재함", form: "work::appr.xfdl" },
      { id: "M300", label: "공지", form: "board::notice.xfdl" }] }],
      calls: [["mainframe", "frame", "set_formurl"], ["mainframe", "gfn_openMenu"]] });
    expect(JSON.stringify(t)).not.toContain(SECRET[0]);
    const p = await probeRead(url, edge.sock, now, listMenu);
    expect(p.datasets.map(d => d.path)).toContainEqual(["mainframe", "frame", "form", "ds_list"]);
    expect(JSON.stringify(p)).not.toContain(SECRET[0]);
    expect(p.calls).toEqual([["mainframe", "frame", "form", "fn_search"]]);
    expect(edge.log.invoked).toEqual(["set_formurl work::ext_list.xfdl"]);
    expect(edge.log.closed).toEqual(["own-1", "own-2"]);
  } finally { await edge.stop(); }
});

test.skipIf(process.platform === "win32")("an opened list that first shows 0 rows with total 0 is not read until its own load lands", async () => {
  const count = { ...q, kind: "count" as const, from: "2026-12-01", to: "2026-12-01" };
  const late = fakeEdge(lockFile(), { spa: true, late: "rows" });
  try { expect(await listRead(spaSite, count, late.sock, now)).toMatchObject({ count: 1 }); }
  finally { await late.stop(); }
  const empty = fakeEdge(lockFile(), { spa: true, late: "empty" });
  try { expect(await listRead(spaSite, count, empty.sock, now)).toMatchObject({ count: 0 }); }
  finally { await empty.stop(); }
});

test.skipIf(process.platform === "win32")("a menu argument the app's own menu does not offer is never called", async () => {
  const edge = fakeEdge(lockFile(), { spa: true });
  try {
    await expect(listRead({ ...spaSite, menu: { ...listMenu, arg: "work::payroll_edit.xfdl" } }, q, edge.sock, budget(2100)))
      .rejects.toThrow("unavailable");
    expect(edge.log.invoked).toEqual([]);
    expect(edge.log.closed).toEqual(edge.log.created);
  } finally { await edge.stop(); }
});

test.skipIf(process.platform === "win32")("policy calls are held to the probes' open and search name lists", async () => {
  const edge = fakeEdge(lockFile(), { spa: true });
  try {
    for (const menu of [{ call: ["mainframe", "fn_apply"], arg: "M100" },
      { ...listMenu, search: ["mainframe", "frame", "form", "transaction"] }]) {
      await expect(listRead({ ...spaSite, menu }, q, edge.sock, now)).rejects.toThrow("unavailable");
    }
    expect(edge.log.created).toEqual([]);
  } finally { await edge.stop(); }
});

test.skipIf(process.platform === "win32")("a search that refills the same list object with identical rows still counts as a load", async () => {
  const edge = fakeEdge(lockFile(), { spa: true, refill: true });
  try {
    const menu = { call: ["mainframe", "gfn_openMenu"], arg: "M100", search: ["mainframe", "frame", "form", "fn_search"] };
    expect(await listRead({ ...spaSite, menu }, q, edge.sock, budget(2100))).toEqual({ status: "completed", date: "2026-12-01" });
    expect(edge.log.invoked).toEqual(["open M100", "fn_search"]);
  } finally { await edge.stop(); }
});

async function mismatched(menu: { call: string[]; arg: string }) {
  const edge = fakeEdge(lockFile(), { spa: true });
  try {
    await expect(listRead({ ...spaSite, menu }, q, edge.sock, budget(2100))).rejects.toThrow("unavailable");
    expect(edge.log.invoked).toEqual([]);
    expect(edge.log.closed).toEqual(edge.log.created);
  } finally { await edge.stop(); }
}
test.skipIf(process.platform === "win32")("set_formurl takes only a listed form path, not a menu id",
  () => mismatched({ call: ["mainframe", "frame", "set_formurl"], arg: "M100" }));
test.skipIf(process.platform === "win32")("an app open function takes only a listed menu id, not a form path",
  () => mismatched({ call: ["mainframe", "gfn_openMenu"], arg: "work::ext_list.xfdl" }));

test.skipIf(process.platform === "win32")("abbreviated write names (del, aprv) are refused as calls and never offered", async () => {
  const edge = fakeEdge(lockFile(), { spa: true });
  try {
    for (const call of [["mainframe", "fn_menuDel"], ["mainframe", "fn_openAprv"]])
      await expect(listRead({ ...spaSite, menu: { call, arg: "M100" } }, q, edge.sock, now)).rejects.toThrow("unavailable");
    expect(edge.log.created).toEqual([]);
    expect((await menuTreeRead(url, edge.sock, now)).calls).toEqual([["mainframe", "frame", "set_formurl"], ["mainframe", "gfn_openMenu"]]);
    expect(edge.log.invoked).toEqual([]);
  } finally { await edge.stop(); }
});

test.skipIf(process.platform === "win32")("a page without a menu table gets an empty menu tree at the scan end, not a failure", async () => {
  const edge = fakeEdge(lockFile());
  try {
    expect(await menuTreeRead(url, edge.sock, budget(3300))).toEqual({ menus: [], calls: [] });
    expect(edge.log.closed).toEqual(["own-1"]);
  } finally { await edge.stop(); }
});

test.skipIf(process.platform === "win32")("a list that fills only after its search: the probe runs that search, without it the empty structure comes back", async () => {
  const edge = fakeEdge(lockFile(), { spa: true, searchFill: true });
  try {
    const list = ["mainframe", "frame", "form", "ds_list"];
    const before = await probeRead(url, edge.sock, budget(3300), listMenu);
    expect(before.datasets.find(d => d.path.join() === list.join())?.rows).toBe(0);
    expect(before.calls).toEqual([["mainframe", "frame", "form", "fn_search"]]);
    const after = await probeRead(url, edge.sock, now, { ...listMenu, search: ["mainframe", "frame", "form", "fn_search"] });
    const i = after.datasets.findIndex(d => d.path.join() === list.join());
    expect(after.datasets[i]?.rows).toBe(2);
    expect(after.totals).toContainEqual({ path: ["mainframe", "frame", "form", "cnt"], rows_of: [i] });
    expect(edge.log.invoked).toEqual(["set_formurl work::ext_list.xfdl", "set_formurl work::ext_list.xfdl", "fn_search"]);
    expect(edge.log.closed).toEqual(["own-1", "own-2"]);
  } finally { await edge.stop(); }
});

test.skipIf(process.platform === "win32")("a list that fills only after its search is read through that search", async () => {
  const edge = fakeEdge(lockFile(), { spa: true, searchFill: true });
  try {
    const menu = { ...listMenu, search: ["mainframe", "frame", "form", "fn_search"] };
    expect(await listRead({ ...spaSite, menu }, q, edge.sock, now)).toEqual({ status: "completed", date: "2026-12-01" });
    expect(edge.log.invoked).toEqual(["set_formurl work::ext_list.xfdl", "fn_search"]);
  } finally { await edge.stop(); }
});
