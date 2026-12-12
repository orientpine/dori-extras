import { PORTAL_MAIN, SSO_URL, ssoFlow, type Cdp } from "../../setups/moodori-vpn-keep/keep.ts";

// Fictional account and code: no test output, log, answer or stop reason may ever hold them.
export const ID = "SECRET-ID-41", PW = "SECRET-PW-97", CODE = "123456";
export const leaks = (texts: unknown[]) => texts.filter((t) => [ID, PW, CODE].some((s) => JSON.stringify(t).includes(s)));
export const clock = { now: () => 15_000, sleep: async () => {} };

// The company SSO view in the keeper's Edge. oneStep: the code field shows from the start (since 2026-12-04), else it
// shows after the first loginProc(); after: what the portal does once the account is in (the portal main page, a
// dialog as for a wrong password that echoes it, a lockout dialog, or "settled": the session is set but the top page
// stays on the SSO hand-off, and the portal main page reopened greets the owner, or not for "settled-no-welcome");
// captcha: the view asks for one; already: the session still holds, so the view moves on to the portal by itself;
// stale: a dialog came before the account went.
export type View = {
  oneStep?: boolean; after?: "portal" | "wrong" | "locked" | "settled" | "settled-no-welcome";
  captcha?: boolean; already?: boolean; stale?: boolean;
};
export const fakeSso = (v: View) => {
  const pg = { url: v.already ? PORTAL_MAIN : SSO_URL, otp: v.oneStep === true, focused: "", typed: {} as Record<string, number>, steps: [] as string[], creds: 0, session: false };
  const dialogs: string[] = v.stale ? ["세션이 만료되었습니다"] : [];
  const out = (value: unknown) => ({ result: { result: { value } } });
  const V: Cdp = {
    dialogs,
    close: () => {},
    send: async (method, params = {}) => {
      if (method === "Page.getFrameTree") return { result: { frameTree: { frame: { id: "top", url: pg.url } } } };
      if (method === "Page.createIsolatedWorld") return { result: { executionContextId: 7 } };
      if (method === "Page.navigate") {
        if (params["url"] === PORTAL_MAIN) pg.steps.push("reopen portal");
        pg.url = v.already && params["url"] === SSO_URL ? PORTAL_MAIN : String(params["url"]);
        return { result: {} };
      }
      if (method === "Input.insertText") { pg.typed[pg.focused] = String(params["text"]).length; pg.steps.push(`type ${pg.focused}`); return {}; }
      if (method !== "Runtime.evaluate") return {};
      const x = String(params["expression"]);
      if (x.includes("captcha")) return out(v.captcha ? "captcha" : "ready");
      if (x.includes("환영합니다")) return out(pg.session && v.after === "settled" && pg.url.startsWith(PORTAL_MAIN));
      if (x.startsWith("!!(document.querySelector('#otp_code')")) return out(pg.otp);
      if (x.includes("OTP로그인")) { pg.steps.push("otp tab"); return out(true); }
      if (x.includes("e.focus()")) { pg.focused = /querySelector\('([^']+)'\)/.exec(x)?.[1] ?? ""; return out(true); }
      if (x.includes("e.value.length")) return out(pg.typed[/querySelector\('([^']+)'\)/.exec(x)?.[1] ?? ""] ?? 0);
      if (x.includes("loginProc")) {
        pg.steps.push("loginProc");
        if (!pg.otp) pg.otp = true; // the two-step view shows the code field now
        else if (v.after === "wrong") dialogs.push(`비밀번호가 일치하지 않습니다 (${PW})`);
        else if (v.after === "locked") dialogs.push("계정이 잠겼습니다. 관리자에게 문의하세요");
        else if (v.after === "settled" || v.after === "settled-no-welcome") { pg.session = true; pg.url = "https://sso.kimm.re.kr/sso/user/login/proc"; }
        else pg.url = PORTAL_MAIN;
        return out(true);
      }
      return out("");
    },
  };
  const creds = async (): Promise<[string, string]> => { pg.creds++; return [ID, PW]; };
  return { V, pg, creds };
};
export const flow = async (v: View) => {
  const f = fakeSso(v);
  const sent: boolean[] = [];
  const r = await ssoFlow(f.V, f.creds, () => CODE, clock, (s) => sent.push(s));
  return { r, steps: f.pg.steps, typed: f.pg.typed, creds: f.pg.creds, sent };
};
