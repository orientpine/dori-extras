// No portal login of its own, typing, form fill, submission, detail view,
// arbitrary command or caller-provided URL/selector. A read that meets MIS's
// sign-in enters MIS the work portal's way (misLaunch: one click on the portal's
// own MIS link, as MooDori did); if the portal itself asks for a sign-in it asks
// the keeper once for its SSO login (vault-edge.ts) first. It never sees the
// account. Each read opens its own tab in the keeper's Edge, loads the fixed MIS
// list from the private site policy, reads it and closes that tab. Targets are
// listed only to find the MIS window its own click opened; the owner's other
// tabs are never attached to or closed.
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { run } from "../../scripts/src/run.ts";
import { keepConfig, PORTAL_MAIN, onDemandRead, realDeps, stopTunnel, type Tunnel, vaultReadAllowed } from "./keep.ts";
import { askKeeperSso, lockPath, pageSocket, socketPath, SSO_WAIT_MS, tryEdgeLock } from "./vault-edge.ts";

const states = ["draft", "pending", "in_progress", "completed", "returned", "withdrawn"] as const;
type State = typeof states[number];
type Answer = { status: State; date: string } | { count: number; date: string };
type Query = { kind: "document" | "count"; key: string; status: State; from: string; to: string; owner_text: string };
// In a single-page app the list is a form opened inside the app: `call` is the
// property path of the app's own navigation function (or a frame's set_formurl),
// called with `arg`; `search` is an optional no-argument search function of the
// opened form. Both are chosen privately by root from the menu-tree probe.
type Menu = { call: string[]; arg: string; search?: string[] };
type Site = {
  url: string; dataset: string[]; total: string[]; ownerColumn: string; ownerValue: string;
  idColumn: string; stateColumn: string; dateColumn: string; mapping: Record<string, State>;
  menu?: Menu; queries: Record<string, Query>;
};
// One absolute end time per read: every wait and every CDP call is clipped to it.
export type Load = { sleep: (ms: number) => Promise<void>; end: number };
// vault-request's capture() SIGKILLs a helper at its request's timeout. Each read (tab
// open, page, menu, list) must end by READ_MS after it started: every CDP call is
// clipped to that end and refused after it, so past it only the tab close (2 s)
// remains. A read that meets MIS's sign-in gets one READ_MS for the portal's MIS launch
// (and one more if it first asks the keeper's SSO login) and one for the second read;
// the request's timeout (2700 s) covers them, that wait (vault-edge.ts SSO_WAIT_MS) and, on demand, those for the VPN.
const READ_MS = 20_000;

const AUTH = "owner_auth_required";
const OFF_POLLS = 4; // consecutive loaded off-list polls (about 1 s) before it counts as a sign-in page
const fail = (): never => { throw new Error("unavailable"); };
const day = (value: unknown): value is string => typeof value === "string" && /^\d{4}-\d\d-\d\d$/.test(value)
  && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
const ident = /^[A-Za-z_]\w{0,63}$/;
const propPath = (path: unknown): path is string[] => Array.isArray(path) && path.length > 0 && path.length <= 24
  && path.every(k => typeof k === "string" && ident.test(k) && !["__proto__", "prototype", "constructor"].includes(k));
// Read-only: a function whose name suggests a write is never called.
const WRITES = /save|submit|insert|update|delete|remove|approv|confirm|send|exec|regist|cancel|upload|print|del|upd|ins|mod|aprv|appr|reqst|sign|apply/i;
const safeCall = (path: unknown): path is string[] => propPath(path) && !WRITES.test(path[path.length - 1]!);
// The probes offer only these names; the policy is held to the same lists (the
// serialized page functions repeat them because they cannot import).
const OPENS = /open|menu|move|goto|link/i, SEARCHES = /search|retriev|inquir|select|query/i;
const validMenu = (m: Menu) => safeCall(m.call) && (m.call.at(-1) === "set_formurl" || OPENS.test(m.call.at(-1)!))
  && typeof m.arg === "string" && m.arg.length > 0 && m.arg.length <= 400
  && (m.search === undefined || (safeCall(m.search) && SEARCHES.test(m.search.at(-1)!)));

export function project(raw: unknown, kind: Query["kind"]): Answer {
  if (!raw || typeof raw !== "object" || !("date" in raw) || !day(raw.date)) return fail();
  if (kind === "document" && "status" in raw && states.includes(raw.status as State))
    return { status: raw.status as State, date: raw.date };
  if (kind === "count" && "count" in raw && typeof raw.count === "number" && Number.isInteger(raw.count)
      && raw.count >= 0 && raw.count <= 9999) return { count: raw.count, date: raw.date };
  return fail();
}

// Serialized into our own tab: "wait" while loading, "auth" on a password field,
// "off" for a fully loaded page that is not the list (load() treats it as a
// sign-in only if it persists, so a transient SSO hop is tolerated), "ready"
// when the configured list reports its server total (or, for the probe, when
// the Nexacro application exists).
export function pageState(s: { url: string; dataset?: string[]; total?: string[] }) {
  const g = globalThis as unknown as {
    location: { href: string }; document: { readyState: string; querySelector(q: string): unknown };
    nexacro?: { getApplication?: () => Record<string, unknown> };
  };
  if (g.location.href === "about:blank") return "wait";
  if (g.document.querySelector("input[type=password]")) return "auth";
  if (g.document.readyState !== "complete") return "wait";
  if (g.location.href !== s.url) return "off";
  if (typeof g.nexacro?.getApplication !== "function") return "wait";
  if (!s.dataset) return "ready";
  try {
    const app = g.nexacro.getApplication();
    const at = (path: string[]) => path.reduce<unknown>((o, k) => o == null ? undefined : (o as Record<string, unknown>)[k], app);
    const d = at(s.dataset) as { getRowCount?: () => number } | undefined;
    if (!s.total) return typeof d?.getRowCount === "function" ? "ready" : "wait";
    const total = at(s.total);
    return typeof d?.getRowCount === "function" && Number.isSafeInteger(total) && d.getRowCount() === total ? "ready" : "wait";
  } catch { return "wait"; }
}

// Read specific columns, never serialize a row or page text. Fail closed if
// the complete list cannot be checked against its server-reported total.
function snapshot(s: Omit<Site, "queries">, q: Omit<Query, "owner_text">, now: number) {
  const { location, window } = globalThis as unknown as { location: { href: string }; window: { top: unknown } };
  if (location.href !== s.url || window.top !== window) return null;
  type Data = { getRowCount(): number; getColumn(i: number, c: string): unknown };
  const app = (globalThis as unknown as { nexacro: { getApplication(): Record<string, unknown> } }).nexacro.getApplication();
  const at = (path: string[]) => path.reduce<unknown>((o, k) => (o as Record<string, unknown>)[k], app);
  const d = at(s.dataset) as Data;
  const n = d.getRowCount(), total = at(s.total);
  if (!Number.isSafeInteger(n) || n < 0 || n > 9999 || total !== n) return null;
  let count = 0, found;
  for (let i = 0; i < n; ++i) {
    if (d.getColumn(i, s.ownerColumn) !== s.ownerValue) continue;
    if (q.kind === "document" && d.getColumn(i, s.idColumn) !== q.key) continue;
    const val = d.getColumn(i, s.stateColumn), date = d.getColumn(i, s.dateColumn);
    if (typeof val !== "string" || !Object.hasOwn(s.mapping, val) || typeof date !== "string") return null;
    const iso = date.replace(/^(\d{4})(\d\d)(\d\d)$/, "$1-$2-$3");
    if (!/^\d{4}-\d\d-\d\d$/.test(iso) || new Date(`${iso}T00:00:00Z`).toISOString().slice(0, 10) !== iso) return null;
    if (q.kind === "document") {
      if (found) return null;
      found = { status: s.mapping[val], date: iso };
    } else if (q.from <= iso && iso <= q.to && s.mapping[val] === q.status) count++;
  }
  // The list was loaded by this read, so the observation date is today (UTC).
  return q.kind === "document" ? found ?? null : { count, date: new Date(now).toISOString().slice(0, 10) };
}

// Serialized into our own tab for the one-time structure probe. Emits only
// property paths, dataset column ids/declared types and, per column, the type
// and length of the first row's value. Never a value, a data-derived key or a
// number other than row counts.
// `owner`, when given, is the installer's staged owner value: each dataset then also
// lists the ids of the columns in which some row equals it, never the value or a row.
function structure(owner: string | null) {
  const g = globalThis as unknown as { nexacro: { getApplication(): object } };
  const name = /^[A-Za-z_]\w{0,63}$/;
  const safe = (k: unknown): k is string => typeof k === "string" && name.test(k) && !/\d{5}/.test(k)
    && !["__proto__", "prototype", "constructor"].includes(k);
  type Ds = { getRowCount(): number; getColCount(): number; getColID(i: number): unknown;
    getColumnInfo?(i: number): { type?: unknown; size?: unknown } | undefined; getColumn(r: number, c: string): unknown };
  const isDs = (o: { getRowCount?: unknown; getColCount?: unknown; getColID?: unknown; getColumn?: unknown }) => typeof o.getRowCount === "function" && typeof o.getColCount === "function"
    && typeof o.getColID === "function" && typeof o.getColumn === "function";
  const datasets: { path: string[]; rows: number; columns: unknown[]; owner?: string[] }[] = [];
  const grids: { path: string[]; binds: string }[] = [];
  const numbers: { path: string[]; n: number }[] = [];
  const calls: string[][] = [];
  const seen = new Set<object>();
  let budget = 20000;
  const walk = (o: Record<string, unknown>, path: string[]) => {
    if (seen.has(o) || --budget < 0 || datasets.length >= 64) return;
    seen.add(o);
    if (isDs(o)) {
      const d = o as unknown as Ds;
      const rows = d.getRowCount(), cols = d.getColCount();
      if (!Number.isSafeInteger(rows) || !Number.isSafeInteger(cols)) return;
      const columns = [];
      for (let i = 0; i < Math.min(cols, 200); ++i) {
        const id = d.getColID(i);
        if (!safe(id)) { columns.push({ id: null }); continue; }
        const info = d.getColumnInfo?.(i);
        const v = rows > 0 ? d.getColumn(0, id) : undefined;
        columns.push({
          id,
          type: safe(info?.type) ? info.type : null,
          size: Number.isSafeInteger(info?.size) ? info!.size : null,
          first: rows > 0 ? { t: v === null ? "null" : typeof v, len: typeof v === "string" ? v.length : null } : null,
        });
      }
      const has = (id: string) => { for (let r = 0; r < Math.min(rows, 9999); ++r) if (d.getColumn(r, id) === owner) return true; return false; };
      datasets.push({ path, rows, columns,
        ...(owner ? { owner: columns.flatMap(c => (c as { id: unknown }).id && has((c as { id: string }).id) ? [(c as { id: string }).id] : []) } : {}) });
      return;
    }
    if (path.length >= 12 || "nodeType" in o) return;
    let keys: string[];
    try { keys = Object.keys(o); } catch { return; }
    for (const k of keys.slice(0, 500)) {
      if (!safe(k)) continue;
      let v: unknown;
      try { v = o[k]; } catch { continue; }
      if (k === "binddataset" && safe(v)) grids.push({ path, binds: v });
      else if (typeof v === "number" && Number.isSafeInteger(v)) numbers.push({ path: [...path, k], n: v });
      else if (typeof v === "function" && /search|retriev|inquir|select|query/i.test(k)) calls.push([...path, k]);
      else if (v && typeof v === "object") walk(v as Record<string, unknown>, [...path, k]);
    }
  };
  walk(g.nexacro.getApplication() as Record<string, unknown>, []);
  // A total candidate is any integer property equal to some dataset's row count;
  // its value is never emitted, only which datasets it matches.
  const totals = numbers.map(x => ({ path: x.path, rows_of: datasets.flatMap((d, i) => d.rows === x.n && d.rows > 0 ? [i] : []) }))
    .filter(x => x.rows_of.length).slice(0, 200);
  return { datasets, grids: grids.slice(0, 200), totals, calls: calls.slice(0, 100) };
}

// Serialized into our own tab for the one-time menu-tree probe. Emits the rows of
// tables that look like the app's menu (a menu or program id, label and form column,
// and only rows whose form value names a Nexacro form; indexQ.jsp's menu table is
// empty and its program table, 3250 rows on 2026-12-10, lists the forms), plus
// property paths of navigation functions and of frames that can load a form. Menu
// labels are UI names.
function menuTree() {
  const g = globalThis as unknown as { nexacro: { getApplication(): object } };
  const name = /^[A-Za-z_]\w{0,63}$/;
  const writes = /save|submit|insert|update|delete|remove|approv|confirm|send|exec|regist|cancel|upload|print|del|upd|ins|mod|aprv|appr|reqst|sign|apply/i;
  type Ds = { getRowCount(): number; getColCount(): number; getColID(i: number): unknown; getColumn(r: number, c: string): unknown };
  const menus: { path: string[]; rows: { id: string; label: string; form: string }[] }[] = [];
  const calls: string[][] = [];
  const seen = new Set<object>();
  let budget = 20000;
  const walk = (o: Record<string, unknown>, path: string[]) => {
    if (seen.has(o) || --budget < 0 || path.length > 12) return;
    seen.add(o);
    if (typeof o["getRowCount"] === "function" && typeof o["getColCount"] === "function" && typeof o["getColID"] === "function") {
      const d = o as unknown as Ds;
      const ids: string[] = [];
      for (let i = 0; i < Math.min(d.getColCount(), 200); ++i) {
        const c = d.getColID(i);
        if (typeof c === "string") ids.push(c);
      }
      const col = (re: RegExp) => ids.find(c => re.test(c));
      const id = col(/(MENU|MNU|PGM).*(ID|CD)/i), label = col(/(MENU|MNU|PGM).*(NM|NAME)/i);
      const form = ids.find(c => c !== id && c !== label && /URL|PATH|PGM|FORM|SCRN/i.test(c));
      if (!id || !label || !form) return;
      const rows = [];
      for (let r = 0; r < Math.min(d.getRowCount(), 5000); ++r) {
        const f = d.getColumn(r, form);
        if (typeof f === "string" && /::|\.xfdl\b/i.test(f)) rows.push({ id: String(d.getColumn(r, id)), label: String(d.getColumn(r, label)), form: f });
      }
      // A menu has one row per id; a document list with repeated ids is not a menu.
      if (rows.length >= 3 && new Set(rows.map(x => x.id)).size === rows.length) menus.push({ path, rows });
      return;
    }
    if ("nodeType" in o) return;
    if (typeof o["set_formurl"] === "function") calls.push([...path, "set_formurl"]);
    let keys: string[];
    try { keys = Object.keys(o); } catch { return; }
    for (const k of keys.slice(0, 500)) {
      if (!name.test(k) || /\d{5}/.test(k)) continue;
      let v: unknown;
      try { v = o[k]; } catch { continue; }
      if (typeof v === "function") { if (/open|menu|move|goto|link/i.test(k) && !writes.test(k)) calls.push([...path, k]); }
      else if (v && typeof v === "object") walk(v as Record<string, unknown>, [...path, k]);
    }
  };
  walk(g.nexacro.getApplication() as Record<string, unknown>, []);
  return { menus: menus.slice(0, 8), calls: calls.slice(0, 100) };
}

// Serialized: the list dataset's row count and total, and whether this dataset
// object is new since the last mark (page-side WeakSet; app objects untouched).
// The first time it sees a dataset it also adds one Nexacro "onload" handler that
// only counts loads (page-side WeakMap), so a load that refills the same object
// with identical rows is still observed.
function listSignal(s: { dataset: string[]; total: string[] }, mark: boolean) {
  const g = globalThis as unknown as Record<symbol, unknown> & { nexacro: { getApplication(): object } };
  const seen = (g[Symbol.for("dori.mis.seen")] ??= new WeakSet<object>()) as WeakSet<object>;
  const loads = (g[Symbol.for("dori.mis.loads")] ??= new WeakMap<object, number>()) as WeakMap<object, number>;
  try {
    const at = (path: string[]) => path.reduce<unknown>((o, k) => o == null ? undefined : (o as Record<string, unknown>)[k], g.nexacro.getApplication());
    const d = at(s.dataset) as { getRowCount?: () => number; addEventHandler?: (e: string, f: () => void) => unknown } | undefined;
    const total = at(s.total);
    if (!d || typeof d.getRowCount !== "function") return { has: false };
    if (!loads.has(d)) {
      loads.set(d, 0);
      try { d.addEventHandler?.("onload", () => { loads.set(d, (loads.get(d) ?? 0) + 1); }); } catch { /* no load events: other rules apply */ }
    }
    const fresh = !seen.has(d);
    if (mark) seen.add(d);
    return { has: true, fresh, n: d.getRowCount(), total: Number.isSafeInteger(total) ? total as number : null, loads: loads.get(d) };
  } catch { return { has: false }; }
}

// Serialized: calls the function at `path` (from the application object) on its
// owner, with `arg` or with no argument. False when it is not a function.
function invoke(path: string[], arg: string | null) {
  const app = (globalThis as unknown as { nexacro: { getApplication(): object } }).nexacro.getApplication();
  const owner = path.slice(0, -1).reduce<unknown>((o, k) => o == null ? undefined : (o as Record<string, unknown>)[k], app) as
    Record<string, unknown> | undefined;
  const fn = owner?.[path[path.length - 1]!];
  if (typeof fn !== "function") return false;
  if (arg === null) fn.call(owner); else fn.call(owner, arg);
  return true;
}

export type Probe = {
  datasets: { path: string[]; rows: number; columns: { id: string | null; type?: string | null; size?: number | null; first?: { t: string; len: number | null } | null }[];
    owner?: string[] }[];
  grids: { path: string[]; binds: string }[];
  totals: { path: string[]; rows_of: number[] }[];
  calls: string[][];
};
const cleanName = (v: unknown) => typeof v === "string" && ident.test(v) && !/\d{5}/.test(v) ? v : null;
const cleanPath = (p: unknown) => propPath(p) && p.every(k => cleanName(k)) ? [...p] : null;
const cleanCalls = (calls: unknown) => (Array.isArray(calls) ? calls : fail()).slice(0, 100)
  .flatMap(c => { const p = cleanPath(c); return p && safeCall(p) ? [p] : []; });
// Rebuilt from scratch outside the page: only identifier-shaped names, small
// integers and typeof names survive, whatever the page returned.
export function cleanProbe(raw: unknown): Probe {
  const r = raw as { datasets?: unknown; grids?: unknown; totals?: unknown; calls?: unknown } | null;
  if (!r || typeof r !== "object" || !Array.isArray(r.datasets) || !Array.isArray(r.grids) || !Array.isArray(r.totals)) return fail();
  const name = cleanName, path = cleanPath;
  const int = (v: unknown, max: number) => Number.isSafeInteger(v) && (v as number) >= 0 && (v as number) <= max ? v as number : null;
  const kinds = ["string", "number", "boolean", "undefined", "object", "null", "bigint"];
  return {
    datasets: r.datasets.slice(0, 64).flatMap((d: { path: unknown; rows: unknown; columns: unknown; owner?: unknown }) => !path(d.path) ? [] : [{
      path: path(d.path)!, rows: int(d.rows, 1e7) ?? fail(),
      ...(d.owner === undefined ? {} : { owner: (Array.isArray(d.owner) ? d.owner : fail()).slice(0, 200).flatMap(id => name(id) ? [name(id)!] : []) }),
      columns: (Array.isArray(d.columns) ? d.columns : fail()).slice(0, 200).map((c: { id?: unknown; type?: unknown; size?: unknown; first?: unknown } | null) => {
        const id = name(c?.id);
        if (!id) return { id: null };
        const f = c!.first as { t?: unknown; len?: unknown } | null;
        return { id, type: name(c!.type), size: int(c!.size, 1e6),
          first: f && kinds.includes(f.t as string) ? { t: f.t as string, len: int(f.len, 1e6) } : null };
      }),
    }]),
    grids: r.grids.slice(0, 200).flatMap((g: { path: unknown; binds: unknown }) => name(g.binds) && path(g.path) ? [{ path: path(g.path)!, binds: name(g.binds)! }] : []),
    totals: r.totals.slice(0, 200).flatMap((t: { path: unknown; rows_of: unknown }) => !path(t.path) ? [] : [{ path: path(t.path)!,
      rows_of: (Array.isArray(t.rows_of) ? t.rows_of : fail()).slice(0, 64).map(i => int(i, 63) ?? fail()) }]),
    calls: cleanCalls(r.calls),
  };
}

export type MenuTree = { menus: { path: string[]; rows: { id: string; label: string; form: string }[] }[]; calls: string[][] };
export function cleanMenuTree(raw: unknown): MenuTree {
  const r = raw as { menus?: unknown; calls?: unknown } | null;
  if (!r || typeof r !== "object" || !Array.isArray(r.menus)) return fail();
  // Labels reach root's terminal: no C0/C1 controls (an 8-bit CSI included), DEL or bidi overrides.
  const text = (v: unknown, max: number) => typeof v === "string" && v.length > 0 && v.length <= max
    && !/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/.test(v) ? v : null;
  return {
    menus: r.menus.slice(0, 8).flatMap((m: { path?: unknown; rows?: unknown }) => {
      const p = cleanPath(m?.path);
      if (!p || !Array.isArray(m.rows)) return [];
      const rows = m.rows.slice(0, 5000).flatMap((x: { id?: unknown; label?: unknown; form?: unknown } | null) => {
        const id = text(x?.id, 100), label = text(x?.label, 100), form = text(x?.form, 300);
        return id && label && form && /^[\w:/.\-?=&]+$/.test(form) ? [{ id, label, form }] : [];
      });
      return [{ path: p, rows }];
    }),
    calls: cleanCalls(r.calls),
  };
}

type CdpResult = { result?: { value?: unknown }; errorText?: string; exceptionDetails?: unknown };
type Tab = { call(method: string, params?: object, ms?: number): Promise<CdpResult>; auth(): boolean; close(): void };
// Every CDP call is clipped to the read's end time and refused once it has passed.
async function attach(wsUrl: string, maxFrame: number, end: number): Promise<Tab> {
  const ws = new WebSocket(wsUrl);
  let n = 0, auth = false, dead: Error | undefined;
  const waiting = new Map<number, { resolve: (v: CdpResult) => void; reject: (e: Error) => void }>();
  const die = (e: Error) => {
    dead ??= e;
    for (const w of waiting.values()) w.reject(dead);
    waiting.clear();
  };
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("unavailable")), Math.max(0, Math.min(3000, end - Date.now())));
    ws.onopen = () => { clearTimeout(timer); resolve(); };
    ws.onerror = () => { clearTimeout(timer); reject(new Error("unavailable")); };
  });
  ws.onclose = ws.onerror = () => die(new Error("unavailable"));
  ws.onmessage = e => {
    if (typeof e.data !== "string" || e.data.length > maxFrame) return die(new Error("unavailable"));
    let m: { id?: number; method?: string; params?: { type?: string; response?: { status?: number } }; error?: unknown; result?: CdpResult };
    try { m = JSON.parse(e.data); } catch { return die(new Error("unavailable")); }
    // A JS dialog blocks the page and is how portals ask to sign in again or
    // report an expired session; an HTTP 401/407 on the page itself is an
    // auth challenge. Never answer either: stop here.
    if (m.method === "Page.javascriptDialogOpening"
        || (m.method === "Network.responseReceived" && m.params?.type === "Document" && [401, 407].includes(m.params?.response?.status ?? 0))) {
      auth = true;
      return die(new Error(AUTH));
    }
    const w = m.id === undefined ? undefined : waiting.get(m.id);
    if (!w) return;
    waiting.delete(m.id!);
    if (m.error || m.result?.exceptionDetails) w.reject(new Error("unavailable")); else w.resolve(m.result ?? {});
  };
  return {
    call: (method, params = {}, ms = 3000) => dead ? Promise.reject(dead) : Date.now() >= end ? Promise.reject(new Error("unavailable")) : new Promise((resolve, reject) => {
      const id = ++n;
      const timer = setTimeout(() => { waiting.delete(id); reject(new Error("unavailable")); }, Math.min(ms, end - Date.now()));
      waiting.set(id, { resolve: v => { clearTimeout(timer); resolve(v); }, reject: e => { clearTimeout(timer); reject(e); } });
      ws.send(JSON.stringify({ id, method, params }));
    }),
    auth: () => auth,
    close: () => ws.close(),
  };
}

async function closeTab(sock: string, id: string) {
  const res = await fetch(`http://localhost/json/close/${id}`, { unix: sock, redirect: "error", signal: AbortSignal.timeout(2000) });
  if (!res.ok) throw new Error("unavailable");
}

// Opens a new tab of our own, uses only that target and always closes it. A
// read whose tab cannot be closed fails rather than leave a tab behind.
export async function ownTab<T>(sock: string, end: number, use: (tab: Tab, id: string) => Promise<T>, maxFrame = 1 << 20): Promise<T> {
  if (Date.now() >= end) fail();
  const res = await fetch("http://localhost/json/new?about:blank", { method: "PUT", unix: sock, redirect: "error",
    signal: AbortSignal.timeout(Math.max(1, Math.min(2000, end - Date.now()))) });
  if (!res.ok) return fail();
  const t = await res.json() as { id?: unknown; type?: unknown; webSocketDebuggerUrl?: unknown };
  // Known limitation: a target id we cannot validate cannot be closed safely by
  // id, so that tab is left open (real Edge always returns a valid id).
  if (typeof t.id !== "string" || !/^[A-Za-z0-9-]{1,80}$/.test(t.id)) return fail();
  const id = t.id;
  let result: T;
  try {
    if (t.type !== "page" || typeof t.webSocketDebuggerUrl !== "string"
        || new URL(t.webSocketDebuggerUrl).pathname !== `/devtools/page/${id}`) fail();
    const tab = await attach(pageSocket(t.webSocketDebuggerUrl as string, sock), maxFrame, end);
    try { result = await use(tab, id); } finally { tab.close(); }
  } catch (e) {
    await closeTab(sock, id).catch(() => undefined); // the original failure is the answer
    throw e;
  }
  await closeTab(sock, id);
  return result;
}

export async function evaluate(tab: Tab, expression: string): Promise<unknown> {
  const r = await tab.call("Runtime.evaluate", { expression, returnByValue: true, silent: true, timeout: 1500 });
  return r.result?.value;
}

// Navigates our tab to the list and waits until it is loaded. Never types,
// clicks or submits anything: a sign-in screen is a fixed failure.
export async function load(tab: Tab, url: string, check: string, o: Load, loaded?: () => Promise<boolean>) {
  await tab.call("Page.enable");
  await tab.call("Network.enable");
  const nav = await tab.call("Page.navigate", { url }, 8000);
  if (nav.errorText) fail();
  await until(tab, check, o, loaded);
}

// `loaded`, when given, is consulted on every poll (so it can observe a load in
// progress) and must also agree before a "ready" page counts.
const due = (o: Load) => { if (Date.now() > o.end) fail(); };

async function until(tab: Tab, check: string, o: Load, loaded?: () => Promise<boolean>) {
  const end = o.end;
  for (let off = 0; ;) {
    const st = await evaluate(tab, check);
    off = st === "off" ? off + 1 : 0;
    if (tab.auth() || st === "auth" || off >= OFF_POLLS) throw new Error(AUTH);
    const ok = !loaded || await loaded();
    if (st === "ready" && ok) return;
    if (Date.now() > end) fail();
    await o.sleep(250);
  }
}

async function call(tab: Tab, path: string[], arg: string | null) {
  if (await evaluate(tab, `(${invoke.toString()})(${JSON.stringify(path)},${JSON.stringify(arg)})`) !== true) fail();
}

type Signal = { has: boolean; fresh?: boolean; n?: number; total?: number | null; loads?: number };
const signal = async (tab: Tab, list: { dataset: string[]; total: string[] }, mark: boolean) =>
  await evaluate(tab, `(${listSignal.toString()})(${JSON.stringify(list)},${mark})`) as Signal;

// After a navigation or search the list may still show its pre-load state. A
// "ready" list counts only once a load was observed (rows not matching the
// total, or no total yet) or the list visibly changed (a new dataset object or a
// different row count/total) since `before`; an empty list (0 rows, total 0)
// only after an observed load.
function afterLoad(tab: Tab, list: { dataset: string[]; total: string[] }, before: Signal) {
  let sawLoad = false;
  return async () => {
    const s = await signal(tab, list, false);
    if (!s.has) return false;
    if (s.total === null || s.n !== s.total) { sawLoad = true; return false; }
    const loaded = sawLoad || (s.loads ?? 0) > (before.loads ?? 0);
    if (s.n === 0) return loaded;
    return loaded || !!s.fresh || !before.has || s.n !== before.n || s.total !== before.total;
  };
}

// Opens only what the app's own menu offers: a frame's set_formurl only a form path,
// an app open function only a menu id, from the app's current menu table.
async function menuOffers(tab: Tab, menu: Menu, o: Load) {
  const byForm = menu.call.at(-1) === "set_formurl";
  for (const end = o.end; ;) {
    const t = cleanMenuTree(await evaluate(tab, `(${menuTree.toString()})()`));
    if (t.menus.some(m => m.rows.some(r => (byForm ? r.form : r.id) === menu.arg))) return;
    if (Date.now() > end) fail();
    await o.sleep(250);
  }
}

const stateCheck = (s: { url: string; dataset?: string[]; total?: string[] }) => `(${pageState.toString()})(${JSON.stringify(s)})`;

// Loads the page; in a single-page app opens the list form through the app's own
// navigation and, when configured, its own search, then waits for the list.
async function openList(tab: Tab, url: string, list: { dataset: string[]; total: string[] } | undefined, menu: Menu | undefined, o: Load) {
  if (!menu) return list ? load(tab, url, stateCheck({ url, ...list }), o, afterLoad(tab, list, { has: false }))
    : load(tab, url, stateCheck({ url }), o);
  await load(tab, url, stateCheck({ url }), o);
  await menuOffers(tab, menu, o);
  due(o);
  let before: Signal = list ? await signal(tab, list, true) : { has: false };
  due(o);
  await call(tab, menu.call, menu.arg);
  if (!list) return;
  if (menu.search) {
    await until(tab, stateCheck({ url, dataset: list.dataset }), o);
    before = await signal(tab, list, true);
    due(o);
    await call(tab, menu.search, null);
  }
  await until(tab, stateCheck({ url, ...list }), o, afterLoad(tab, list, before));
}

const httpsUrl = (url: string) => {
  const u = new URL(url);
  return u.protocol === "https:" && !u.username && !u.password && url.length <= 2048;
};

function validSite(site: Site) {
  return httpsUrl(site.url) && (site.menu === undefined || validMenu(site.menu))
    && propPath(site.dataset) && propPath(site.total) && !!site.ownerValue
    && [site.ownerColumn, site.idColumn, site.stateColumn, site.dateColumn].every(c => typeof c === "string" && ident.test(c))
    && Object.values(site.mapping ?? {}).every(v => states.includes(v));
}

// A read that cannot finish before its end time does not open a tab at all.
const begin = (o: Load) => { if (o.end - Date.now() < 2000) fail(); };
// The probes stop scanning this long before the end and return what they found,
// so an app without a recognisable menu table or an empty list still gets an answer.
const SCAN_RESERVE_MS = 3000;

// Probe only: calls the opened form's search once it exists (the form loads after
// the navigation call), clipped to the scan end.
async function searchWhenReady(tab: Tab, path: string[], o: Load) {
  for (const end = o.end - SCAN_RESERVE_MS; ;) {
    if (await evaluate(tab, `(${invoke.toString()})(${JSON.stringify(path)},null)`) === true) return;
    if (Date.now() > end) fail();
    await o.sleep(250);
  }
}

export async function listRead(site: Site, q: Query, sock: string, o: Load): Promise<Answer> {
  if (!validSite(site) || !["document", "count"].includes(q.kind) || !q.owner_text
      || (q.kind === "document" ? !q.key : !day(q.from) || !day(q.to) || q.from > q.to || !states.includes(q.status))) return fail();
  const { url, dataset, ownerColumn, ownerValue, idColumn, stateColumn, dateColumn, mapping, total } = site;
  const s = { url, dataset, ownerColumn, ownerValue, idColumn, stateColumn, dateColumn, mapping, total };
  const { kind, key, status, from, to } = q;
  begin(o);
  return ownTab(sock, o.end, async tab => {
    await openList(tab, url, { dataset, total }, site.menu, o);
    due(o);
    const value = await evaluate(tab, `(${snapshot.toString()})(${JSON.stringify(s)},${JSON.stringify({ kind, key, status, from, to })},${Date.now()})`);
    return project(value, q.kind);
  });
}

export async function menuTreeRead(url: string, sock: string, o: Load): Promise<MenuTree> {
  if (!httpsUrl(url)) return fail();
  begin(o);
  return ownTab(sock, o.end, async tab => {
    await load(tab, url, stateCheck({ url }), o);
    // The menu table is filled by the app after start-up: keep looking until it is.
    for (const end = o.end - SCAN_RESERVE_MS; ;) {
      const t = cleanMenuTree(await evaluate(tab, `(${menuTree.toString()})()`));
      if (t.menus.length || Date.now() > end) return t;
      await o.sleep(250);
    }
  });
}

export async function probeRead(url: string, sock: string, o: Load, menu?: Menu, owner?: string): Promise<Probe> {
  if (!httpsUrl(url) || (menu && !validMenu(menu))) return fail();
  begin(o);
  return ownTab(sock, o.end, async tab => {
    await openList(tab, url, undefined, menu, o);
    if (menu?.search) await searchWhenReady(tab, menu.search, o);
    // Forms load after the application: keep looking until a list has rows.
    for (const end = o.end - SCAN_RESERVE_MS; ;) {
      const p = cleanProbe(await evaluate(tab, `(${structure.toString()})(${JSON.stringify(owner || null)})`));
      if (p.datasets.some(d => d.rows > 0) || Date.now() > end) return p;
      await o.sleep(250);
    }
  });
}

// The work portal's own way into MIS (MooDori, card-1124, 2026-11-27): MIS opened
// directly by URL has no session of its own; the portal main page's 통합지급신청서
// link opens a new window through MIS's SSO hand-off (passni5/sso/ssoLogin.jsp ->
// nxui/kimmis/...), which sets it. In a tab of our own: the portal main page (the
// keeper's SSO session), one click on that link, then that window must reach
// /nxui/kimmis/ with the MIS app loaded. Windows are ours only by their opener (our
// tab), never by host or timing: an owner's MIS tab is never counted or closed, and
// every window our tab opened is closed, whatever its URL. Answers a category only:
// "ok", "auth" (the portal itself asks for a sign-in; nothing was clicked) or
// "none".
const MIS_HOST = "mis.kimm.re.kr";
const PORTAL_STATE = `(()=>document.readyState!=='complete'?'wait':document.querySelector('input[type=password]')?'auth':/님 환영합니다/.test(document.body?document.body.innerText:'')?'ready':'wait')()`;
// the link scrolled into view; its centre only when it has a size and lies inside the viewport
const MIS_LINK = `(()=>{const e=[...document.querySelectorAll('a,span,li,div')].filter(e=>e.offsetParent&&(e.innerText||'').trim()==='통합지급신청서');const x=e[e.length-1];if(!x)return null;x.scrollIntoView({block:'center',inline:'center',behavior:'instant'});const b=x.getBoundingClientRect(),cx=b.x+b.width/2,cy=b.y+b.height/2;return b.width>0&&b.height>0&&cx>=0&&cy>=0&&cx<=innerWidth&&cy<=innerHeight?{x:cx,y:cy}:null})()`;
const MIS_READY = `document.readyState==='complete'&&!!(window.nexacro&&nexacro.getApplication&&nexacro.getApplication())`;
// closing our tab and each window it opened (2 s each) and one look at the app fit in it
const LAUNCH_RESERVE_MS = 6000;
const TARGET_ID = /^[A-Za-z0-9-]{1,80}$/;

// The page targets our tab opened, from our tab's own session.
async function openedBy(tab: Tab, own: string): Promise<{ id: string; url: string }[]> {
  const infos = (await tab.call("Target.getTargets") as { targetInfos?: unknown }).targetInfos;
  if (!Array.isArray(infos)) return [];
  return infos.flatMap((t: { type?: unknown; targetId?: unknown; openerId?: unknown; url?: unknown }) =>
    t.type === "page" && t.openerId === own && typeof t.targetId === "string" && TARGET_ID.test(t.targetId) && typeof t.url === "string"
      ? [{ id: t.targetId, url: t.url }] : []);
}
// The same from a fresh session on our tab (its own one may have died on a dialog): no Page.enable, so a pending
// dialog cannot end it.
async function openedVia(sock: string, own: string): Promise<{ id: string; url: string }[]> {
  const res = await fetch("http://localhost/json/list", { unix: sock, redirect: "error", signal: AbortSignal.timeout(2000) });
  const t = (await res.json() as { id?: unknown; webSocketDebuggerUrl?: unknown }[]).find(x => x.id === own);
  if (typeof t?.webSocketDebuggerUrl !== "string") return [];
  const w = await attach(pageSocket(t.webSocketDebuggerUrl, sock), 1 << 20, Date.now() + 3000);
  try { return await openedBy(w, own); } finally { w.close(); }
}
const onMisApp = (url: string) => { try { const u = new URL(url); return u.protocol === "https:" && u.host === MIS_HOST && u.pathname.startsWith("/nxui/kimmis/"); } catch { return false; } };
// the least time left for the hand-off and the app to load, or the link is not clicked at all
const LAUNCH_MIN_WAIT_MS = 4000;

// One look into the MIS window: its app has loaded (the session is set by then).
async function appReady(sock: string, id: string, end: number): Promise<boolean> {
  try {
    const res = await fetch("http://localhost/json/list", { unix: sock, redirect: "error", signal: AbortSignal.timeout(2000) });
    const t = (await res.json() as { id?: unknown; webSocketDebuggerUrl?: unknown }[]).find(x => x.id === id);
    if (typeof t?.webSocketDebuggerUrl !== "string") return false;
    const w = await attach(pageSocket(t.webSocketDebuggerUrl, sock), 1 << 20, end);
    try { return await evaluate(w, MIS_READY) === true; } finally { w.close(); }
  } catch { return false; }
}

export async function misLaunch(sock: string, o: Load): Promise<"ok" | "auth" | "none"> {
  const opened = new Set<string>();
  let clicked = false;
  try {
    return await ownTab(sock, o.end, async (tab, own) => {
      await tab.call("Page.enable");
      if ((await tab.call("Page.navigate", { url: PORTAL_MAIN }, 8000)).errorText) return "none";
      await tab.call("Page.bringToFront");
      // the link can render after the greeting: wait for both within the budget
      let at: { x: number; y: number } | undefined;
      for (;;) {
        const st = await evaluate(tab, PORTAL_STATE);
        if (st === "auth") return "auth";
        if (st === "ready") {
          const p = await evaluate(tab, MIS_LINK) as { x?: unknown; y?: unknown } | null;
          if (typeof p?.x === "number" && typeof p.y === "number") { at = { x: p.x, y: p.y }; break; }
        }
        if (Date.now() > o.end - LAUNCH_RESERVE_MS) return "none";
        await o.sleep(250);
      }
      if (Date.now() > o.end - LAUNCH_RESERVE_MS - LAUNCH_MIN_WAIT_MS) return "none";
      try {
        clicked = true;
        for (const type of ["mousePressed", "mouseReleased"])
          await tab.call("Input.dispatchMouseEvent", { type, x: at.x, y: at.y, button: "left", clickCount: 1 });
        for (;;) {
          const mine = await openedBy(tab, own);
          for (const t of mine) opened.add(t.id);
          const app = mine.find(t => onMisApp(t.url));
          if (app && await appReady(sock, app.id, o.end - LAUNCH_RESERVE_MS)) return "ok";
          if (Date.now() > o.end - LAUNCH_RESERVE_MS) return "none";
          await o.sleep(250);
        }
      } finally {
        // a window opened since the last look is ours too
        const last = await openedBy(tab, own).catch(() => openedVia(sock, own).catch(() => []));
        for (const t of last) opened.add(t.id);
      }
    });
  } catch (e) {
    // "auth" means nothing was clicked: a sign-in dialog after the click is no reason for a second one
    if (e instanceof Error && e.message === AUTH && !clicked) return "auth";
    return "none";
  } finally {
    for (const id of opened) await closeTab(sock, id).catch(() => undefined);
  }
}

// A read that met MIS's sign-in: the portal's MIS launch, once; if the portal
// itself asks for a sign-in (nothing clicked), the keeper's SSO login once, then
// that launch. Only on "ok" one more read, each on a fresh budget. At most one
// click; anything else stays owner_auth_required.
export async function readViaPortal<T>(attempt: () => Promise<T>, launch: () => Promise<"ok" | "auth" | "none">,
  ask: () => Promise<string>, fresh: () => void): Promise<T> {
  try { return await attempt(); }
  catch (e) { if (!(e instanceof Error && e.message === AUTH)) throw e; }
  fresh();
  let entered = await launch();
  if (entered === "auth") {
    if ((await ask()) !== "ok") throw new Error(AUTH);
    fresh();
    entered = await launch();
  }
  if (entered !== "ok") throw new Error(AUTH);
  fresh();
  return await attempt();
}

export async function guardedRead<T>(lock: string, allowed: () => boolean, vpn: () => Promise<string>, read: () => Promise<T>) {
  const release = tryEdgeLock(lock);
  if (!release) throw new Error("keeper_busy");
  try {
    if (!allowed() || await vpn() !== "UP" || !allowed()) throw new Error("vpn_unavailable");
    const result = await read();
    if (!allowed()) throw new Error("vpn_unavailable");
    return result;
  } finally { release(); }
}

if (import.meta.main) {
  const budget: Load = { sleep: ms => Bun.sleep(ms), end: Date.now() + READ_MS };
  try {
    const [first, second, ...extra] = process.argv.slice(2);
    // `--probe` and `--menu-tree` are reachable only by root/vault directly: the
    // vault-request allowlist admits only a 32-hex reference in the first position.
    const probe = first === "--probe", tree = first === "--menu-tree";
    if (process.geteuid?.() !== 994 || !first || !second || extra.length !== (probe && [2, 3].includes(extra.length) ? extra.length : 0)) fail();
    if (!probe && !tree && (!/^[a-f0-9]{32}$/.test(first!) || !/^[1-9]\d{16,19}\/[1-9]\d{16,19}$/.test(second!))) fail();
    let read: () => Promise<unknown>;
    if (tree) read = () => menuTreeRead(second!, socketPath, budget);
    else if (probe) {
      // The installer's staged owner value comes on stdin (never argv, which other users can list).
      const owner = (await Bun.stdin.text()).trim();
      if (owner.length > 200) fail();
      read = () => probeRead(second!, socketPath, budget, extra.length
        ? { call: extra[0]!.split("."), arg: extra[1]!, ...(extra[2] ? { search: extra[2].split(".") } : {}) } : undefined, owner);
    }
    else {
      const profile = readFileSync("/etc/dori-vault/mis-status.json");
      const digest = createHash("sha256").update(profile).digest("hex");
      if (spawnSync("/usr/local/libexec/dori-vault/mis-owner-read", [first!, second!, digest], { stdio: "ignore", timeout: 7500 }).status !== 0) fail();
      const site: Site = JSON.parse(profile.toString("utf8"));
      const q = site.queries[first!]; if (!q) fail();
      read = () => listRead(site, q!, socketPath, budget);
    }
    const c = keepConfig(JSON.parse(readFileSync("/etc/dori-vault/vpn-keep.json", "utf8")));
    if (!c.on) throw new Error("vpn_unavailable");
    const tunnel: Tunnel = {};
    const d = realDeps(c.options, (args, opts) => run(args, { ...opts, timeoutMs: 3500 }), undefined, tunnel, undefined, socketPath);
    const allowed = () => vaultReadAllowed(c.options, new Date());
    const fresh = () => { budget.end = Date.now() + READ_MS; }; // no wait is the read's time
    // tunnel only; never launch Edge, submit credentials or retry login
    const inEdge = <T>(use: () => Promise<T>) => guardedRead(lockPath, allowed, d.state, async () => {
      try { await d.ensureAgents("existing-edge"); return await use(); } finally { await stopTunnel(tunnel); }
    });
    const answer = await readViaPortal(() => onDemandRead(c.options, allowed, fresh, () => inEdge(read)), () => onDemandRead(c.options, allowed, fresh, () => inEdge(() => misLaunch(socketPath, budget)), undefined, { once: true }),
      () => askKeeperSso((ms) => Bun.sleep(ms), SSO_WAIT_MS), fresh);
    console.log(JSON.stringify(answer));
  } catch (err) {
    const reason = err instanceof Error && ["keeper_busy", "vpn_unavailable", AUTH].includes(err.message) ? err.message : "unavailable";
    console.log(JSON.stringify({ error: reason })); process.exitCode = 2;
  }
}
