import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createContext, runInContext } from "node:vm";

import { tryEdgeLock } from "../../../setups/moodori-vpn-keep/vault-edge.ts";

const dirs: string[] = [];
function makeDir() {
  const d = mkdtempSync(join(tmpdir(), "mis-"));
  dirs.push(d);
  return d;
}

export const url = "https://example.invalid/list";
export const OWNER_TABS = ["owner-mail", "owner-mis"];
export const SECRET = ["Fiction Person", "DOC2026120700002", "20261201", "done-label"] as const;
export type Scenario = { href?: string; password?: boolean; dialog?: boolean; status?: number; total?: number; loadingPolls?: number; hop?: number; spa?: boolean;
  late?: "rows" | "empty" | "never"; slow?: number; emptyList?: boolean; mute?: boolean; refill?: boolean; searchFill?: boolean };

// Fake Edge DevTools on a Unix socket: owner tabs exist, our tab starts blank,
// navigation and page evaluation run against a fictional Nexacro list.
export function fakeEdge(lock: string, sc: Scenario = {}) {
  const sock = join(makeDir(), "edge.sock");
  const rows = sc.emptyList ? [] : [
    { owner: "other", id: SECRET[1], phase: "unknown", day: "20260101" },
    { owner: SECRET[0], id: SECRET[1], phase: SECRET[3], day: SECRET[2] },
  ];
  const log = { created: [] as string[], closed: [] as string[], attached: [] as string[], listed: 0, lockHeld: [] as boolean[], cmds: [] as string[], invoked: [] as string[] };
  const held = () => { const r = tryEdgeLock(lock); r?.(); log.lockHeld.push(!r); };
  // One persistent JS context per tab, like a real page: page-side globals survive between evaluations.
  const tabs = new Map<string, { href: string; ctx: Record<string, unknown> }>();
  let evals = 0, hops = 0;
  const data = { getRowCount: () => rows.length, getColCount: () => 4,
    getColID: (i: number) => ["owner", "id", "phase", "day"][i],
    getColumnInfo: () => ({ type: "STRING", size: 32 }),
    getColumn: (i: number, c: keyof typeof rows[number]) => rows[i]?.[c] };
  const app = {
    mainframe: { form: { ds_list: data, grid: { binddataset: "ds_list" },
      cache: { [SECRET[1]]: { n: rows.length } }, [SECRET[0]]: 7 } },
    get total() { return evals <= (sc.loadingPolls ?? 0) ? undefined : sc.total ?? rows.length; },
  };
  // Single-page app: the list form only exists after the app's own navigation opens it.
  const table = (rs: Record<string, string>[]) => ({ getRowCount: () => rs.length, getColCount: () => Object.keys(rs[0]!).length,
    getColID: (i: number) => Object.keys(rs[0]!)[i], getColumn: (r: number, c: string) => rs[r]?.[c] });
  // Nexacro-style load events: the fake's search can refill the same object and fire them.
  const onloads: (() => void)[] = [];
  Object.assign(data, { addEventHandler: (e: string, f: () => void) => { if (e === "onload") onloads.push(f); } });
  const empty = { ...data, getRowCount: () => 0 };
  // late: the opened form first shows an empty list with total 0 (rows) or no total
  // yet (empty); its own server load lands three evaluations later.
  const listForm = () => {
    const opened = evals;
    const landed = () => sc.late !== "never" && evals - opened > 3;
    // searchFill: the list is empty with total 0 until the form's own search runs.
    let current: typeof data = sc.searchFill ? empty : data, searched = false;
    return {
      get ds_list() { return !sc.late || (landed() && sc.late === "rows") ? current : empty; },
      get cnt() {
        if (sc.searchFill) return searched ? rows.length : 0;
        return !sc.late ? rows.length : landed() ? (sc.late === "rows" ? rows.length : 0) : sc.late === "rows" ? 0 : undefined;
      },
      fn_search() {
        log.invoked.push("fn_search");
        searched = true;
        if (sc.refill) for (const f of onloads) f(); else current = { ...data };
      },
      fn_save() { log.invoked.push("fn_save"); },
    };
  };
  const frame: Record<string, unknown> = { form: {}, set_formurl(u: string) { log.invoked.push(`set_formurl ${u}`); frame["form"] = listForm(); } };
  const spa = { mainframe: {
    frame,
    gfn_openMenu(id: string) { log.invoked.push(`open ${id}`); frame["form"] = listForm(); },
    fn_menuDelete() { log.invoked.push("delete"); },
    fn_menuDel() { log.invoked.push("del"); },
    fn_openAprv() { log.invoked.push("aprv"); },
    ds_menu: table([{ MENU_ID: "M100", MENU_NM: "외부활동 신청 목록", MENU_URL: "work::ext_list.xfdl" },
      { MENU_ID: "M200", MENU_NM: "결재함", MENU_URL: "work::appr.xfdl" }, { MENU_ID: "M900", MENU_NM: "폴더", MENU_URL: "" },
      { MENU_ID: "M300", MENU_NM: "공지", MENU_URL: "board::notice.xfdl" }]),
    ds_user: table([{ USER_NM: SECRET[0], USER_URL: "work::x.xfdl", MENU_ID: SECRET[1] }]),
  } };
  const server = Bun.serve({
    unix: sock,
    fetch(req, srv) {
      const u = new URL(req.url);
      if (u.pathname === "/json/list") { log.listed++; return Response.json(OWNER_TABS.map(id => ({ id, type: "page", url, webSocketDebuggerUrl: `ws://localhost/devtools/page/${id}` }))); }
      if (u.pathname === "/json/new" && req.method === "PUT" && u.search === "?about:blank") {
        held();
        const id = `own-${log.created.length + 1}`;
        log.created.push(id);
        tabs.set(id, { href: "about:blank", ctx: createContext({}) });
        return Response.json({ id, type: "page", url: "about:blank", webSocketDebuggerUrl: `ws://localhost/devtools/page/${id}` });
      }
      const close = u.pathname.match(/^\/json\/close\/(.+)$/);
      if (close && tabs.delete(close[1]!)) { held(); log.closed.push(close[1]!); return new Response("Target is closing"); }
      const page = u.pathname.match(/^\/devtools\/page\/(.+)$/);
      if (page?.[1] && srv.upgrade(req, { data: page[1] })) { log.attached.push(page[1]); return; }
      return new Response(null, { status: 404 });
    },
    websocket: { data: "" as string, async message(ws, msg) {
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
      if (sc.slow) await Bun.sleep(sc.slow);
      if (sc.mute) return;
      evals++;
      const win = {}; Object.assign(win, { top: win });
      const href = sc.hop && hops < sc.hop ? (hops++, "https://sso.example.invalid/ticket") : tab.href;
      const value = runInContext(p.params.expression, Object.assign(tab.ctx, { window: win, location: { href },
        document: { readyState: "complete", querySelector: (q: string) => sc.password && q === "input[type=password]" ? {} : null },
        nexacro: { getApplication: () => sc.spa ? spa : app } }));
      reply({ result: { value } });
    } },
  });
  return { sock, log, stop: () => server.stop(true) };
}

export const site = { url, dataset: ["mainframe", "form", "ds_list"], total: ["total"], ownerColumn: "owner", ownerValue: SECRET[0]!,
  idColumn: "id", stateColumn: "phase", dateColumn: "day", mapping: { [SECRET[3]!]: "completed" as const }, queries: {} };
export const q = { kind: "document" as "document" | "count", key: SECRET[1]!, status: "completed" as const, from: "2026-01-01", to: "2026-12-31", owner_text: "private owner request" };
export const now = { sleep: async () => {}, end: Date.now() + 600_000 };
// Time is the behaviour under test here: a short absolute end, polled every 5 ms.
export const budget = (ms: number) => ({ sleep: () => Bun.sleep(5), end: Date.now() + ms });

export function lockFile() {
  const lock = join(makeDir(), "lock");
  writeFileSync(lock, "", { mode: 0o600 });
  return lock;
}

export const listMenu = { call: ["mainframe", "frame", "set_formurl"], arg: "work::ext_list.xfdl" };
export const spaSite = { ...site, dataset: ["mainframe", "frame", "form", "ds_list"], total: ["mainframe", "frame", "form", "cnt"], menu: listMenu };

export function cleanScratch() {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
}
