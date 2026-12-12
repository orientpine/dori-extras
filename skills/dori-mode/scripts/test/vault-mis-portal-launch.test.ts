import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { misLaunch, readViaPortal } from "../../setups/moodori-vpn-keep/mis-status.ts";
import { PORTAL_MAIN } from "../../setups/moodori-vpn-keep/keep.ts";

// A value the MIS hand-off carries in its query and the portal shows on its page: never in any answer.
const QUERY = "token=SECRET-MIS-TOKEN-55", PAGE = "Fiction Owner 님 환영합니다";
const AUTH = "owner_auth_required";

// The keeper's Edge behind its unix socket, as mis-status.ts reaches it. signedIn: the portal main page greets the
// owner, else it shows a password field; link: the portal has its 통합지급신청서 link; window: one click on it opens a new
// window that goes through MIS's SSO hand-off to the MIS app ("app"), stays on the hand-off ("stuck"), stays blank
// ("blank") or none opens; ownerMis: meanwhile the owner opens an MIS app tab of his own (no opener of ours);
// linkLate: the link renders a few looks after the greeting; dialogAfterClick: the portal raises a dialog on the click.
type Shape = { signedIn: boolean; link?: boolean; window?: "app" | "stuck" | "blank" | "none"; ownerMis?: boolean; linkLate?: boolean; dialogAfterClick?: boolean; dialogOnPortal?: boolean };
const fakeEdge = (shape: Shape) => {
  const dir = mkdtempSync(join(tmpdir(), "mis-launch-"));
  const sock = join(dir, "edge.sock");
  let linkLooks = 0, targetLooks = 0;
  const pages = new Map<string, string>([["owner", PORTAL_MAIN]]); // the owner's own portal tab: never closed
  const opener = new Map<string, string>();
  const seen = { clicks: 0, closed: [] as string[], navigated: [] as string[], readyLooks: 0 };
  let n = 0;
  const value = (v: unknown) => ({ result: { value: v } });
  const answer = (id: string, method: string, params: Record<string, unknown>) => {
    if (method === "Page.navigate") { pages.set(id, String(params["url"])); seen.navigated.push(String(params["url"])); return {}; }
    if (method === "Input.dispatchMouseEvent") {
      if (params["type"] === "mouseReleased") {
        seen.clicks++;
        if (shape.ownerMis) pages.set("ownermis", `https://mis.kimm.re.kr/nxui/kimmis/indexQ.jsp?${QUERY}`);
        if (shape.window && shape.window !== "none") {
          const w = `mis${++n}`;
          opener.set(w, id);
          pages.set(w, shape.window === "blank" ? "about:blank" : `https://mis.kimm.re.kr/passni5/sso/ssoLogin.jsp?${QUERY}`);
          if (shape.window === "app") queueMicrotask(() => pages.set(w, `https://mis.kimm.re.kr/nxui/kimmis/indexQ.jsp?${QUERY}`));
        }
      }
      return {};
    }
    if (method === "Target.getTargets") {
      targetLooks++;
      return { targetInfos: [...pages].map(([targetId, url]) => ({ targetId, type: "page", url, ...(opener.has(targetId) ? { openerId: opener.get(targetId) } : {}) })) };
    }
    if (method !== "Runtime.evaluate") return {};
    const x = String(params["expression"]);
    // the MIS app in its window: loaded only from the second look on
    if (x.includes("nexacro")) return value(/\/nxui\/kimmis\//.test(pages.get(id) ?? "") && ++seen.readyLooks >= 2);
    if (x.includes("환영합니다")) return value(pages.get(id) === PORTAL_MAIN ? (shape.signedIn ? "ready" : "auth") : "wait");
    if (x.includes("통합지급신청서")) {
      linkLooks++;
      return value(shape.link === false || (shape.linkLate && linkLooks < 3) ? null : { x: 640, y: 185 });
    }
    return value(PAGE);
  };
  const server = Bun.serve<{ id: string }>({
    unix: sock,
    fetch(req, srv) {
      const u = new URL(req.url);
      if (u.pathname === "/json/new") {
        const id = `own${++n}`;
        pages.set(id, "about:blank");
        return Response.json({ id, type: "page", webSocketDebuggerUrl: `ws://localhost/devtools/page/${id}` });
      }
      if (u.pathname === "/json/list")
        return Response.json([...pages].map(([id, url]) => ({ id, type: "page", url, webSocketDebuggerUrl: `ws://localhost/devtools/page/${id}` })));
      if (u.pathname.startsWith("/json/close/")) { const id = u.pathname.slice(12); seen.closed.push(id); pages.delete(id); return new Response("ok"); }
      const id = /^\/devtools\/page\/(\w+)$/.exec(u.pathname)?.[1];
      return id && srv.upgrade(req, { data: { id } }) ? undefined : new Response("no", { status: 404 });
    },
    websocket: {
      message(ws, data) {
        const m = JSON.parse(String(data)) as { id: number; method: string; params?: Record<string, unknown> };
        ws.send(JSON.stringify({ id: m.id, result: answer(ws.data.id, m.method, m.params ?? {}) }));
        if (shape.dialogOnPortal && m.method === "Page.navigate")
          ws.send(JSON.stringify({ method: "Page.javascriptDialogOpening", params: { type: "alert" } }));
        if (shape.dialogAfterClick && m.method === "Input.dispatchMouseEvent" && m.params?.["type"] === "mouseReleased")
          ws.send(JSON.stringify({ method: "Page.javascriptDialogOpening", params: { type: "alert" } }));
      },
    },
  });
  // Install the poll callback before launch. It runs after CDP answers, so
  // absence scenarios can spend the polling budget after two observations
  // without sleeping through the real deadline or exhausting cleanup time.
  const launch = () => {
    const load = {
      end: Date.now() + 12_000,
      sleep: async () => {
        if ((shape.link === false && linkLooks >= 2) ||
            (shape.window !== "app" && targetLooks >= 2)) {
          load.end = Date.now() + 3_000;
        }
      },
    };
    return misLaunch(sock, load);
  };
  return { sock, seen, pages, launch, stop: () => { server.stop(true); rmSync(dir, { recursive: true, force: true }); } };
};
const budget = (ms: number) => ({ sleep: (t: number) => Bun.sleep(Math.min(t, 20)), end: Date.now() + ms });

test("MIS opened directly shows its sign-in; the portal's own MIS launch sets the session and the read succeeds", async () => {
  const e = fakeEdge({ signedIn: true, window: "app" });
  let reads = 0, asked = 0;
  try {
    const r = await readViaPortal(async () => { if (++reads === 1) throw new Error(AUTH); return "list"; },
      () => misLaunch(e.sock, budget(12000)), async () => { asked++; return "ok"; }, () => {});
    expect({ r, reads, asked, clicks: e.seen.clicks, navigated: e.seen.navigated }).toEqual({ r: "list", reads: 2, asked: 0, clicks: 1, navigated: [PORTAL_MAIN] });
    // every window the read opened is closed (its own tab and the MIS window), the owner's tab never
    expect({ closed: e.seen.closed.toSorted(), left: [...e.pages.keys()], looks: e.seen.readyLooks }).toEqual({ closed: ["mis2", "own1"], left: ["owner"], looks: 2 });
  } finally { e.stop(); }
});

test("a link that renders after the greeting is still clicked once; a dialog after the click is never 'nothing clicked'", async () => {
  const late = fakeEdge({ signedIn: true, window: "app", linkLate: true });
  try {
    expect([await misLaunch(late.sock, budget(12000)), late.seen.clicks]).toEqual(["ok", 1]);
  } finally { late.stop(); }
  const alert = fakeEdge({ signedIn: true, window: "app", dialogAfterClick: true });
  try {
    expect([await misLaunch(alert.sock, budget(12000)), alert.seen.clicks, [...alert.pages.keys()]]).toEqual(["none", 1, ["owner"]]);
  } finally { alert.stop(); }
});

test("an MIS tab the owner opens during the launch is neither taken as the launch nor closed; a blank window of ours is closed", async () => {
  const owner = fakeEdge({ signedIn: true, window: "none", ownerMis: true });
  try {
    expect(await owner.launch()).toBe("none");
    expect({ closed: owner.seen.closed, left: [...owner.pages.keys()].toSorted() }).toEqual({ closed: ["own1"], left: ["owner", "ownermis"] });
  } finally { owner.stop(); }
  const blank = fakeEdge({ signedIn: true, window: "blank", ownerMis: true });
  try {
    expect(await blank.launch()).toBe("none");
    expect({ closed: blank.seen.closed.toSorted(), left: [...blank.pages.keys()].toSorted() }).toEqual({ closed: ["mis2", "own1"], left: ["owner", "ownermis"] });
  } finally { blank.stop(); }
});

test("the portal page itself shows a sign-in: nothing is clicked, the keeper's login is asked once, then the one launch", async () => {
  const shape: Shape = { signedIn: false, window: "app" };
  const e = fakeEdge(shape);
  const order: string[] = [];
  try {
    const r = await readViaPortal(async () => { order.push("read"); if (order.length === 1) throw new Error(AUTH); return "list"; },
      async () => { const got = await misLaunch(e.sock, budget(12000)); order.push(`launch:${got}:${e.seen.clicks}`); return got; },
      async () => { order.push("ask"); shape.signedIn = true; return "ok"; }, () => {});
    expect({ r, order }).toEqual({ r: "list", order: ["read", "launch:auth:0", "ask", "launch:ok:1", "read"] });
    const refused = fakeEdge({ signedIn: false, window: "app" });
    try {
      const got = await readViaPortal(async () => { throw new Error(AUTH); }, () => misLaunch(refused.sock, budget(12000)),
        async () => "stopped", () => {}).then(String, (err: Error) => err.message);
      expect({ got, clicks: refused.seen.clicks }).toEqual({ got: AUTH, clicks: 0 });
    } finally { refused.stop(); }
  } finally { e.stop(); }
});

test("no MIS window within the budget (or no link) is owner_auth_required, with no second read and nothing left open", async () => {
  for (const shape of [{ signedIn: true, window: "none" }, { signedIn: true, window: "stuck" }, { signedIn: true, link: false }] as Shape[]) {
    const e = fakeEdge(shape);
    let reads = 0;
    try {
      const got = await readViaPortal(async () => { reads++; throw new Error(AUTH); }, e.launch,
        async () => "ok", () => {}).then(String, (err: Error) => err.message);
      expect({ got, reads, clicks: e.seen.clicks, left: [...e.pages.keys()] })
        .toEqual({ got: AUTH, reads: 1, clicks: shape.link === false ? 0 : 1, left: ["owner"] });
    } finally { e.stop(); }
  }
});

test("exactly one launch per read: the sign-in again after a launch is owner_auth_required, never a second click", async () => {
  const e = fakeEdge({ signedIn: true, window: "app" });
  let reads = 0, launches = 0;
  try {
    const got = await readViaPortal(async () => { reads++; throw new Error(AUTH); },
      async () => { launches++; return misLaunch(e.sock, budget(12000)); }, async () => "ok", () => {}).then(String, (err: Error) => err.message);
    expect({ got, reads, launches, clicks: e.seen.clicks }).toEqual({ got: AUTH, reads: 2, launches: 1, clicks: 1 });
    // a read that does not meet a sign-in never launches
    const plain = await readViaPortal(async () => "list", async () => { launches++; return "ok"; }, async () => "ok", () => {});
    expect({ plain, launches }).toEqual({ plain: "list", launches: 1 });
  } finally { e.stop(); }
});

test("the launch answers a category only: no query string, URL or page text reaches it", async () => {
  const answers: string[] = [];
  for (const shape of [{ signedIn: true, window: "app" }, { signedIn: false }, { signedIn: true, window: "stuck" }] as Shape[]) {
    const e = fakeEdge(shape);
    try { answers.push(await e.launch()); } finally { e.stop(); }
  }
  expect(answers).toEqual(["ok", "auth", "none"]);
  expect(JSON.stringify(answers).includes("SECRET") || JSON.stringify(answers).includes("Fiction")).toBe(false);
});

test("a dialog on the portal before any click is a sign-in; other errors pass through; a second sign-in after the login stops", async () => {
  const d = fakeEdge({ signedIn: true, window: "app", dialogOnPortal: true });
  try {
    expect([await misLaunch(d.sock, budget(12000)), d.seen.clicks]).toEqual(["auth", 0]);
  } finally { d.stop(); }
  const calls: string[] = [];
  const busy = await readViaPortal(async () => { throw new Error("keeper_busy"); }, async () => { calls.push("launch"); return "ok"; },
    async () => { calls.push("ask"); return "ok"; }, () => {}).then(String, (e: Error) => e.message);
  const twice = await readViaPortal(async () => { throw new Error(AUTH); }, async () => { calls.push("launch2"); return "auth"; },
    async () => { calls.push("ask2"); return "ok"; }, () => {}).then(String, (e: Error) => e.message);
  expect({ busy, twice, calls }).toEqual({ busy: "keeper_busy", twice: AUTH, calls: ["launch2", "ask2", "launch2"] });
});
