import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { menuTreeRead } from "../../setups/moodori-vpn-keep/mis-status.ts";

// MIS's indexQ.jsp app as seen live on 2026-12-10 (columns and row counts only, no site value): an empty menu table
// and an empty my-menu table, and a program table of 3250 rows whose LINK_PATH names each program's xfdl form.
const INDEXQ = "https://mis.example.invalid/nxui/kimmis/indexQ.jsp";
const ds = (cols: string[], rows: Record<string, string>[]) => ({
  getRowCount: () => rows.length, getColCount: () => cols.length, getColID: (i: number) => cols[i], getColumn: (r: number, c: string) => rows[r]?.[c],
});
const program = (i: number) => i === 3200
  ? { HELP_YN: "N", PKI_YN: "N", LINK_PATH: "mis.act::act_2011M.xfdl", PGM_ID: "act_2011M", FILE_CNT: "0", PGM_NM: "대외활동" }
  : { HELP_YN: "N", PKI_YN: "N", LINK_PATH: `mis.x${i}::x${i}_1010M.xfdl`, PGM_ID: `x${i}_1010M`, FILE_CNT: "0", PGM_NM: `program ${i}` };
const app = { _p_all: {
  gds_menu: ds(["START_MENU_ID", "MENU_NM", "PGM_ID"], []),
  gds_myMenu: ds(["UPP_MENU_ID", "MENU_NM", "PGM_PATH"], []),
  gds_pgm: ds(["HELP_YN", "PKI_YN", "LINK_PATH", "PGM_ID", "FILE_CNT", "PGM_NM"], Array.from({ length: 3250 }, (_, i) => program(i))),
} };

function fakeEdge() {
  const dir = mkdtempSync(join(tmpdir(), "mis-indexq-"));
  const sock = join(dir, "edge.sock");
  const tabs = new Map<string, string>(), closed: string[] = [];
  const server = Bun.serve<{ id: string }>({
    unix: sock,
    fetch(req, srv) {
      const u = new URL(req.url);
      if (u.pathname === "/json/new") { const id = `own${tabs.size + 1}`; tabs.set(id, "about:blank"); return Response.json({ id, type: "page", webSocketDebuggerUrl: `ws://localhost/devtools/page/${id}` }); }
      if (u.pathname.startsWith("/json/close/")) { closed.push(u.pathname.slice(12)); return new Response("ok"); }
      const id = /^\/devtools\/page\/(\w+)$/.exec(u.pathname)?.[1];
      return id && srv.upgrade(req, { data: { id } }) ? undefined : new Response("no", { status: 404 });
    },
    websocket: { message(ws, data) {
      const m = JSON.parse(String(data)) as { id: number; method: string; params?: { url?: string; expression?: string } };
      if (m.method === "Page.navigate") tabs.set(ws.data.id, m.params!.url!);
      const ctx = { location: { href: tabs.get(ws.data.id) }, document: { readyState: "complete", querySelector: () => null }, nexacro: { getApplication: () => app } };
      const value = m.method === "Runtime.evaluate" ? runInNewContext(m.params!.expression!, ctx) : undefined;
      ws.send(JSON.stringify({ id: m.id, result: m.method === "Runtime.evaluate" ? { result: { value } } : {} }));
    } },
  });
  return { sock, closed, stop: () => { server.stop(true); rmSync(dir, { recursive: true, force: true }); } };
}

test("the indexQ.jsp app's program table is its menu: every program with an xfdl form, the last ones too", async () => {
  const e = fakeEdge();
  try {
    const t = await menuTreeRead(INDEXQ, e.sock, { sleep: async () => {}, end: Date.now() + 4000 });
    expect(t.menus.map(m => [m.path, m.rows.length])).toEqual([[["_p_all", "gds_pgm"], 3250]]);
    expect(t.menus[0]!.rows[3200]).toEqual({ id: "act_2011M", label: "대외활동", form: "mis.act::act_2011M.xfdl" });
    expect(e.closed).toEqual(["own1"]);
  } finally { e.stop(); }
});
