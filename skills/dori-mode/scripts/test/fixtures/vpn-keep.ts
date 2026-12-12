import { keepConfig, type KeepDeps, type KeepOptions, type VpnState } from "../../../setups/moodori-vpn-keep/keep.ts";

export const BASE = { enabled: true, pcSsh: "user@pc.example", vpnUrl: "https://vpn.example.com/", credsCommand: ["printf", "id\\npw\\n"], motpFile: "~/motp.json" };
export const options = (over: Record<string, unknown> = {}): KeepOptions => {
  const c = keepConfig({ ...BASE, ...over }, "/home/x", {});
  if (!c.on) throw new Error("expected on");
  return c.options;
};

export const MON_10_KST = new Date("2026-11-02T01:00:00Z");
// state: one answer for every check (a link check after a round too), or answers in turn (the last one repeats); no login here reaches the login button (sent is false), so no round is a stop
export const deps = (state: VpnState | VpnState[], logins: string[], over: Partial<KeepDeps> = {}) => {
  const calls: string[] = [];
  const states = Array.isArray(state) ? [...state] : [state];
  const d: KeepDeps = {
    paused: async () => false,
    state: async () => { calls.push("state"); return (states.length > 1 ? states.shift() : states[0]) ?? "DOWN"; },
    link: async (since) => { calls.push("link"); const up = ((states.length > 1 ? states.shift() : states[0]) ?? "DOWN") === "UP"; return up ? { up, at: since + 1000 } : { up, why: "no Completed start after the last stop" }; },
    wait: async () => { calls.push("wait"); }, ensureAgents: async (mode) => { calls.push(mode ?? "agents"); },
    login: async () => { const r = logins.shift() ?? "FAIL"; calls.push(`login:${r}`); if (r.startsWith("throw")) throw new Error(r); return r; },
    restartAgent: async () => { calls.push("restart"); }, restartEdge: async () => { calls.push("restartEdge"); }, sent: () => false, stop: async (why) => { calls.push(`stop:${why}`); },
    log: (line) => calls.push(`log:${line}`),
    ...over,
  };
  return { d, calls };
};
