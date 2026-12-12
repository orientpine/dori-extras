import { expect, test } from "bun:test";
import { loginFlow, typeInto, type Cdp } from "../../setups/moodori-vpn-keep/keep.ts";

// A scripted Secuway portal behind a fake CDP: frames move on after the login and the OTP send buttons are clicked.
type Page = { otpChoice?: boolean; focus?: Record<string, boolean>; throwOn?: string; holds?: Record<string, number>; noOtpField?: boolean; navError?: string; protocolError?: string; stuckAgentCheck?: boolean };
const fakePortal = (page: Page = {}) => {
  const typed: string[] = [];
  const clicked: string[] = [];
  let stage: "login" | "cert" | "done" = "login";
  let focused = "";
  const value: Record<string, number> = {};
  const frame = (url: string) => ({ frame: { id: "top", url: "https://vpn.example.com/" }, childFrames: [{ frame: { id: "f", url } }] });
  const send = async (method: string, params: Record<string, unknown> = {}): Promise<unknown> => {
    if (page.protocolError === method) throw new Error(`${method}: protocol error`);
    if (method === "Page.navigate") return { result: page.navError ? { errorText: page.navError } : { frameId: "top" } };
    if (method === "Page.getFrameTree") return { result: { frameTree: frame(page.stuckAgentCheck ? "https://vpn.example.com/activexloading" : stage === "login" ? "https://vpn.example.com/login.jsp" : stage === "cert" ? "https://vpn.example.com/flag3_cert.jsp" : "https://vpn.example.com/bookmark.jsp") } };
    if (method === "Page.createIsolatedWorld") return { result: { executionContextId: 7 } };
    if (method === "Input.insertText") { typed.push(`${focused}=${params["text"]}`); value[focused] = page.holds?.[focused] ?? String(params["text"]).length; return { result: {} }; }
    if (method !== "Runtime.evaluate") return { result: {} };
    const x = String(params["expression"]);
    const name = /\[name=(\w+)\]/.exec(x)?.[1] ?? "";
    if (page.throwOn && x.includes(`[name=${page.throwOn}]`)) return { result: { result: { type: "object" }, exceptionDetails: { text: "Uncaught", exception: { description: "TypeError: e is null" } } } };
    const val = (v: unknown) => ({ result: { result: { type: typeof v, value: v } } });
    if (x.includes("readyState")) return val("ready"); if (x.includes("vxs")) return val(page.otpChoice ?? true);
    if (x.startsWith("!!")) return val(!page.noOtpField);
    if (x.includes("e.focus()")) { const ok = page.focus?.[name] ?? true; if (ok) focused = name; return val(ok); }
    if (x.includes("e.value.length")) return val(focused === name ? value[name] ?? 0 : -1);
    if (x.includes("go(")) { clicked.push("login"); stage = "cert"; return val(true); }
    if (x.includes("전송")) { clicked.push("otp"); stage = "done"; return val(true); }
    return val(undefined);
  };
  const V: Cdp = { send, dialogs: [], close: () => {} };
  return { V, typed, clicked };
};
const instant = { now: () => 15_000, sleep: async () => {} };
const flow = (page: Page) => {
  const p = fakePortal(page);
  const run = loginFlow(p.V, "https://vpn.example.com/", async () => ["the-id", "the-pw"], () => "123456", instant).catch((e: Error) => `THROW ${e.message}`);
  return run.then((r) => ({ r, typed: p.typed, clicked: p.clicked }));
};

test("the login flow types the account and the MOTP code each into its own focused field and ends OK at the bookmark page", async () => {
  expect(await flow({})).toEqual({ r: "OK", typed: ["userid=the-id", "userpw=the-pw", "usersms=123456"], clicked: ["login", "otp"] });
});

test("a stuck agent check gives up sooner on the direct path without reading credentials", async () => {
  for (const [direct, limit] of [[true, 16_000], [false, 90_000]] as const) {
    const p = fakePortal({ stuckAgentCheck: true });
    let elapsed = 0;
    const clock = { ...instant, sleep: async (ms: number) => { elapsed += ms; } };
    const unexpected = (): never => { throw new Error("credentials must not be read on the agent check page"); };
    expect(await loginFlow(p.V, "https://vpn.example.com/", unexpected, unexpected, clock, undefined, direct)).toBe("no login page");
    expect(elapsed).toBe(limit);
    expect(p.typed).toEqual([]);
  }
});

test("a field that is missing, not focused, throws in the page or does not hold the text gets no secret and stops the login", async () => {
  expect(await flow({ otpChoice: false })).toEqual({ r: "THROW OTP login choice not found or not chosen", typed: [], clicked: [] });
  expect(await flow({ focus: { userpw: false } })).toEqual({ r: "THROW userpw field not found or not focused", typed: ["userid=the-id"], clicked: [] });
  expect(await flow({ throwOn: "userid" })).toEqual({ r: "THROW page script failed: TypeError: e is null", typed: [], clicked: [] });
  expect(await flow({ holds: { userpw: 3 } })).toEqual({ r: "THROW userpw field holds other text than was typed", typed: ["userid=the-id", "userpw=the-pw"], clicked: [] });
  expect(await flow({ focus: { usersms: false } })).toEqual({ r: "THROW usersms field not found or not focused", typed: ["userid=the-id", "userpw=the-pw"], clicked: ["login"] });
  expect(await flow({ noOtpField: true })).toEqual({ r: "no otp field", typed: ["userid=the-id", "userpw=the-pw"], clicked: ["login"] });
});

test("a navigation error or a CDP protocol error fails the login before anything is typed", async () => {
  expect(await flow({ navError: "net::ERR_NAME_NOT_RESOLVED" })).toEqual({ r: "THROW navigate: net::ERR_NAME_NOT_RESOLVED", typed: [], clicked: [] });
  expect(await flow({ protocolError: "Page.createIsolatedWorld" })).toEqual({ r: "THROW Page.createIsolatedWorld: protocol error", typed: [], clicked: [] });
});

test("typeInto sends no text when the page script throws", async () => {
  const sent: string[] = [];
  const send = async (method: string) => { sent.push(method); return { result: { result: { type: "object" }, exceptionDetails: { text: "Uncaught" } } }; };
  await expect(typeInto(send, 1, "userpw", "x")).rejects.toThrow("page script failed: Uncaught");
  expect(sent).toEqual(["Runtime.evaluate"]);
});
