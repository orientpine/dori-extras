import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { guardedRead, type Load, probeRead } from "../../setups/moodori-vpn-keep/mis-status.ts";
import { portalProbe, type Query, type Source, sourceRead } from "../../setups/moodori-vpn-keep/portal-read.ts";
import { tryEdgeLock } from "../../setups/moodori-vpn-keep/vault-edge.ts";
import { ask, board, edu, eduQ, iris, irisQ, SECRET, sources } from "./portal-fixtures.ts";

const dirs: string[] = [];
const makeDir = () => { const d = mkdtempSync(join(tmpdir(), "portal-")); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const lockFile = () => { const l = join(makeDir(), "lock"); writeFileSync(l, "", { mode: 0o600 }); return l; };

const OWNER_TABS = ["owner-mail", "owner-mis"];

type Cell = string;
type Page = { nexacro?: Record<string, Cell>[]; table?: Cell[][]; head?: Cell[] };
const pages: Record<string, Page> = {
  [iris]: { nexacro: [
    { PJT: SECRET.project, NM: "Fictional robot arm", PRD: "2024.04.01 ~ 2026.12.31", EVL: SECRET.label, BDG: "approved-label", RPT: "not-yet", OWN: SECRET.person, MEMO: SECRET.body },
    { PJT: SECRET.project, NM: "Someone else's", PRD: "2023.01.01 ~ 2023.12.31", EVL: "x", BDG: "x", RPT: "x", OWN: SECRET.other, MEMO: SECRET.body },
  ] },
  [board]: { head: ["No", "Title", "Writer", "Date"], table: [
    ["3", "Winter safety notice", SECRET.person, "2026.12.08"],
    ["2", "Fictional regulation update", SECRET.other, "2026-12-01"],
    ["1", "Old notice", SECRET.person, "20261101"],
  ] },
  [`${board}?q=empty`]: { head: ["No", "Title", "Writer", "Date"], table: [["no results"]] },
  [edu]: { head: ["Course", "Required", "Done", "State", "Due", "Owner"], table: [
    ["Mandatory safety 2026", "12시간", "7.5", "label-ongoing", "2026.12.31", SECRET.person],
  ] },
};

type Scenario = { href?: string; password?: boolean; dialog?: boolean; status?: number; hop?: number; placeholder?: number };
function fakeEdge(lock: string, sc: Scenario = {}) {
  const sock = join(makeDir(), "edge.sock");
  const log = { created: [] as string[], closed: [] as string[], attached: [] as string[], listed: 0, lockHeld: [] as boolean[], cmds: [] as string[] };
  const held = () => { const r = tryEdgeLock(lock); r?.(); log.lockHeld.push(!r); };
  const tabs = new Map<string, { href: string }>();
  const context = (href: string, loading: boolean) => {
    const page = pages[href];
    const rows = page?.nexacro ?? [];
    const cols = Object.keys(rows[0] ?? {});
    const ds = { getRowCount: () => rows.length, getColCount: () => cols.length, getColID: (i: number) => cols[i],
      getColumnInfo: () => ({ type: "STRING", size: 64 }), getColumn: (i: number, c: string) => rows[i]?.[c] };
    const cell = (tagName: string) => (textContent: string) => ({ tagName, textContent });
    const body = loading ? [["loading…"]] : page?.table ?? [];
    const tables = page?.table ? [{ rows: [{ cells: page.head!.map(cell("TH")) }, ...body.map(r => ({ cells: r.map(cell("TD")) }))] }] : [];
    const win = {}; Object.assign(win, { top: win });
    return { window: win, location: { href },
      document: { readyState: "complete", querySelector: (q: string) => sc.password && q === "input[type=password]" ? {} : null,
        querySelectorAll: (q: string) => q === "table" ? tables : [] },
      ...(page?.nexacro ? { nexacro: { getApplication: () => ({ mainframe: { form: { ds_pjt: ds, cnt: rows.length } } }) } } : {}) };
  };
  const server = Bun.serve({
    unix: sock,
    fetch(req, srv) {
      const u = new URL(req.url);
      if (u.pathname === "/json/list") { log.listed++; return Response.json([]); }
      if (u.pathname === "/json/new" && req.method === "PUT" && u.search === "?about:blank") {
        held();
        const id = `own-${log.created.length + 1}`;
        log.created.push(id);
        tabs.set(id, { href: "about:blank" });
        return Response.json({ id, type: "page", url: "about:blank", webSocketDebuggerUrl: `ws://localhost/devtools/page/${id}` });
      }
      const close = u.pathname.match(/^\/json\/close\/(.+)$/);
      if (close && tabs.delete(close[1]!)) { held(); log.closed.push(close[1]!); return new Response("Target is closing"); }
      const page = u.pathname.match(/^\/devtools\/page\/(.+)$/);
      if (page?.[1] && tabs.has(page[1]) && srv.upgrade(req, { data: page[1] })) { log.attached.push(page[1]); return; }
      return new Response(null, { status: 404 });
    },
    websocket: { data: "" as string, message(ws, msg) {
      const p = JSON.parse(String(msg));
      const tab = tabs.get(ws.data)!;
      log.cmds.push(p.method);
      const reply = (result: object) => ws.send(JSON.stringify({ id: p.id, result }));
      if (p.method === "Page.navigate") {
        tab.href = sc.href ?? p.params.url;
        if (sc.status) ws.send(JSON.stringify({ method: "Network.responseReceived", params: { type: "Document", response: { status: sc.status } } }));
        if (sc.dialog) ws.send(JSON.stringify({ method: "Page.javascriptDialogOpening", params: { type: "alert" } }));
        else reply({ frameId: "f" });
        return;
      }
      if (p.method !== "Runtime.evaluate") { reply({}); return; }
      // An SSO hop: the first `hop` polls see a loaded sign-on page, then the target.
      const hopping = sc.hop !== undefined && sc.hop-- > 0;
      // An AJAX list: the first `placeholder` polls see a one-cell "loading" row.
      const loading = sc.placeholder !== undefined && sc.placeholder-- > 0;
      reply({ result: { value: runInNewContext(p.params.expression, context(hopping ? "https://sso.example.invalid/hop" : tab.href, loading)) } });
    } },
  });
  return { sock, log, stop: () => server.stop(true) };
}

const fast = (): Load => ({ sleep: async () => {}, end: Date.now() + 60_000 });
// Just over the 2 s start floor: a page that never becomes ready runs out of budget.
const short = (): Load => ({ sleep: () => Bun.sleep(5), end: Date.now() + 2_100 });

test.skipIf(process.platform !== "linux")("IRIS record and company lists each open, read and close their own tab under the edge lock", async () => {
  const lock = lockFile();
  const edge = fakeEdge(lock);
  try {
    const read = (name: string, q: Query) => guardedRead(lock, () => true, async () => "UP", () => sourceRead(name, sources[name]!, q, edge.sock, fast()));
    const a = await read("iris", irisQ);
    expect(a).toMatchObject({ fields: { title: "Fictional robot arm", start: "2024-04-01", end: "2026-12-31", evaluation: "in_progress", budget: "accepted", report: "not_started" } });
    const b = await read("board", ask({ limit: 2 }));
    expect(b).toMatchObject({ rows: [{ title: "Winter safety notice", date: "2026-12-08" }, { title: "Fictional regulation update", date: "2026-12-01" }], count: 3, complete: false });
    expect(await read("board", ask({ match: "regulation" }))).toMatchObject({ rows: [{ title: "Fictional regulation update", date: "2026-12-01" }], count: 1 });
    expect(await read("board", ask({ from: "2026-11-01", to: "2026-11-30" }))).toMatchObject({ rows: [{ title: "Old notice", date: "2026-11-01" }], count: 1 });
    expect(await read("board", ask({ url: `${board}?q=empty` }))).toMatchObject({ rows: [], count: 0 });
    const e = await read("education", eduQ);
    expect(e).toMatchObject({ fields: { required_hours: 12, done_hours: 7.5, state: "in_progress", due: "2026-12-31" } });
    const text = JSON.stringify([a, b, e]);
    for (const s of [SECRET.person, SECRET.other, SECRET.body, SECRET.project, SECRET.label]) expect(text).not.toContain(s);
    expect(edge.log.created).toEqual(["own-1", "own-2", "own-3", "own-4", "own-5", "own-6"]);
    expect(edge.log.closed).toEqual(edge.log.created);
    expect(edge.log.attached).toEqual(edge.log.created);
    expect(edge.log.lockHeld.every(Boolean)).toBe(true);
    expect(edge.log.listed).toBe(0);
    for (const id of OWNER_TABS) expect([...edge.log.attached, ...edge.log.closed]).not.toContain(id);
  } finally { await edge.stop(); }
});

test.skipIf(process.platform === "win32")("sign-in redirect, password field, dialog or 401/407 closes our tab and fails owner_auth_required", async () => {
  for (const sc of [{ href: "https://sso.example.invalid/login" }, { password: true }, { dialog: true }, { status: 401 }, { status: 407 }]) {
    const edge = fakeEdge(lockFile(), sc);
    try {
      await expect(sourceRead("board", sources["board"]!, ask({}), edge.sock, fast())).rejects.toThrow("owner_auth_required");
      await expect(sourceRead("iris", sources["iris"]!, irisQ, edge.sock, fast())).rejects.toThrow("owner_auth_required");
      await expect(portalProbe(board, edge.sock, fast())).rejects.toThrow("owner_auth_required");
      expect(edge.log.created).toHaveLength(3);
      expect(edge.log.closed).toEqual(edge.log.created);
      for (const c of ["Input.insertText", "Input.dispatchKeyEvent", "Input.dispatchMouseEvent"]) expect(edge.log.cmds).not.toContain(c);
    } finally { await edge.stop(); }
  }
});

test.skipIf(process.platform === "win32")("a short SSO hop on a table page is tolerated; a persisting one is a sign-in", async () => {
  let edge = fakeEdge(lockFile(), { hop: 3 });
  try {
    expect(await sourceRead("board", sources["board"]!, ask({ limit: 1 }), edge.sock, fast())).toMatchObject({ rows: [{ title: "Winter safety notice" }], count: 3 });
  } finally { await edge.stop(); }
  edge = fakeEdge(lockFile(), { hop: 4 });
  try {
    await expect(sourceRead("board", sources["board"]!, ask({}), edge.sock, fast())).rejects.toThrow("owner_auth_required");
    expect(edge.log.closed).toEqual(edge.log.created);
  } finally { await edge.stop(); }
});

test.skipIf(process.platform === "win32")("a one-cell loading placeholder is waited out until the data arrives", async () => {
  const edge = fakeEdge(lockFile(), { placeholder: 3 });
  try {
    expect(await sourceRead("board", sources["board"]!, ask({ limit: 1 }), edge.sock, fast())).toMatchObject({ rows: [{ title: "Winter safety notice" }], count: 3 });
    expect(await sourceRead("education", sources["education"]!, eduQ, edge.sock, fast())).toMatchObject({ fields: { done_hours: 7.5 } });
  } finally { await edge.stop(); }
});

// One read per test: each runs out its short budget (just over the 2 s start floor).
const { empty: _, ...noMarker } = sources["board"]!;
const neverReady: [string, string, Source, Query, Scenario][] = [
  ["a list placeholder that never resolves", "board", sources["board"]!, ask({}), { placeholder: Number.POSITIVE_INFINITY }],
  ["a record placeholder that never resolves", "education", sources["education"]!, eduQ, { placeholder: Number.POSITIVE_INFINITY }],
  ["an empty table without a no-results line", "board", noMarker, ask({ url: `${board}?q=empty` }), {}],
  ["a one-cell line that is not the policy's no-results line", "board", { ...sources["board"]!, empty: "nothing here" }, ask({ url: `${board}?q=empty` }), {}],
  ["a table row with the wrong cell count", "board", { ...sources["board"]!, cols: 5, columns: { title: 1, date: 3 } }, ask({}), {}],
];
for (const [what, name, src, q, sc] of neverReady)
  test.skipIf(process.platform === "win32")(`${what} is unavailable, never an empty answer, and the tab is closed`, async () => {
    const edge = fakeEdge(lockFile(), sc);
    try {
      await expect(sourceRead(name, src, q, edge.sock, short())).rejects.toThrow("unavailable");
      expect(edge.log.closed).toEqual(edge.log.created);
    } finally { await edge.stop(); }
  });

test.skipIf(process.platform === "win32")("missing record, unmapped state and a short table row all fail closed with the tab closed", async () => {
  const edge = fakeEdge(lockFile());
  try {
    await expect(sourceRead("iris", sources["iris"]!, { ...irisQ, key: "PRJ-none" }, edge.sock, fast())).rejects.toThrow("not_found");
    // A table shows one page only: a missing row there is not proof of absence.
    await expect(sourceRead("education", sources["education"]!, { ...eduQ, key: "Course on page 2" }, edge.sock, fast())).rejects.toThrow("unavailable");
    await expect(sourceRead("iris", { ...sources["iris"]!, mapping: { "not-yet": "not_started" } }, irisQ, edge.sock, fast())).rejects.toThrow("unavailable");
    expect(edge.log.closed).toEqual(edge.log.created);
  } finally { await edge.stop(); }
});

test.skipIf(process.platform === "win32")("MIS probe given the staged owner value names only the columns holding it, never the value", async () => {
  const edge = fakeEdge(lockFile());
  try {
    const owners = async (owner?: string) => (await probeRead(iris, edge.sock, fast(), undefined, owner)).datasets.map(d => d.owner);
    expect(await owners(SECRET.person)).toEqual([["OWN"]]);
    expect(await owners("Nobody Here")).toEqual([[]]);
    expect(await owners()).toEqual([undefined]);
    const text = JSON.stringify(await probeRead(iris, edge.sock, fast(), undefined, SECRET.person));
    for (const s of Object.values(SECRET)) expect(text).not.toContain(s);
    expect(edge.log.closed).toEqual(edge.log.created);
  } finally { await edge.stop(); }
});

test.skipIf(process.platform === "win32")("probe is masked: table shapes and label matches for HTML pages, #609's dataset probe for Nexacro", async () => {
  const edge = fakeEdge(lockFile());
  try {
    const t = await portalProbe(edu, edge.sock, fast());
    const shapes = [{ t: "text", len: 21, head: 6 }, { t: "text", len: 4, head: 8 }, { t: "number", len: 3, head: 4 },
      { t: "text", len: 13, head: 5 }, { t: "date", len: 10, head: 3 }, { t: "text", len: 14, head: 5 }];
    expect(t).toEqual({ mode: "table", tables: [{ rows: 2, head: 1, cols: 6, columns: shapes.map(s => ({ ...s, match: null })) }] });
    const labelled = await portalProbe(edu, edge.sock, fast(), { title: ["Course"], required_hours: ["Needed", "Required"], done_hours: ["Done"], owner: ["Owner"] });
    expect(labelled.mode === "table" && labelled.tables[0]!.columns.map(c => c.match)).toEqual(["title", "required_hours", "done_hours", null, null, "owner"]);
    // the staged owner value: only the index of the column holding it comes back
    const held = async (owner: string) => { const p = await portalProbe(edu, edge.sock, fast(), {}, owner); return p.mode === "table" ? p.tables[0]!.owner : null; };
    expect(await held(SECRET.person)).toEqual([5]);
    expect(await held("Nobody Here")).toEqual([]);
    expect("owner" in (t.mode === "table" ? t.tables[0]! : {})).toBe(false);
    const n = await portalProbe(iris, edge.sock, fast());
    expect(n.mode).toBe("nexacro");
    const text = JSON.stringify([t, labelled, n]);
    for (const s of [...Object.values(SECRET), "Mandatory", "12시간", "2026.12.31", "Fictional robot arm", "Course", "Required", "Done", "Owner"]) expect(text).not.toContain(s);
    expect(edge.log.closed).toEqual(edge.log.created);
  } finally { await edge.stop(); }
});
