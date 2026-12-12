import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import type { DoriConfig, GuardThresholds } from "./config.ts";
import { sampleGuardLoadMemory } from "./host-load-memory.ts";
import { listPanes } from "./panes.ts";
import type { Runner } from "./run.ts";
import { type HcGuardDeps, type HcStuck, hcPass } from "./host-guard-hc.ts";

export type HostSample = {
  readonly load1: number;
  // null: neither memory_pressure nor /proc/meminfo could be read, so memory is unknown and holds nothing
  readonly memFreePct: number | null;
  readonly diskFreeGb: number;
  readonly swapFreeGb: number;
  readonly panes: number;
};

const num = (s: string | undefined, fallback: number): number => {
  const n = Number(s);
  return Number.isFinite(n) ? n : fallback;
};

// unrounded in the sample so 19.9% stays under a 20% floor; shown rounded down so the line never claims the floor
export const memFreeText = (pct: number | null): string => (pct === null ? "memory free unknown" : `memory free ${Math.floor(pct)}%`);

export const sampleHost = async (run: Runner, config: Pick<DoriConfig, "backend" | "runtime">, dataPath = "/"): Promise<HostSample> => {
  const { load1, memFreePct } = await sampleGuardLoadMemory(run); // https://github.com/sisyphuslabs/dori-superagent/pull/264
  const diskFreeGb = (await sampleDiskFreeGb(run, dataPath)) ?? 0;
  const swap = await run(["sysctl", "-n", "vm.swapusage"]);
  const swapFreeGb = num(/free = ([\d.]+)M/.exec(swap.out)?.[1], 0) / 1024;
  const panes = await listPanes(run, config).then((p) => p.length, () => -1);
  return { load1, memFreePct, diskFreeGb, swapFreeGb, panes };
};

// free GB of the filesystem holding path from df -k (null: df did not answer with a number)
const sampleDiskFreeGb = async (run: Runner, path = "/"): Promise<number | null> => {
  const df = await run(["df", "-k", path]);
  const kb = Number(df.out.split("\n").filter(Boolean).at(-1)?.trim().split(/\s+/)[3]);
  return df.code === 0 && Number.isFinite(kb) ? kb / 1_048_576 : null;
};

export const alertReasons = (s: HostSample, t: GuardThresholds): string[] => {
  const r: string[] = [];
  if (s.load1 > t.loadAlert) r.push(`load ${s.load1.toFixed(0)} > ${t.loadAlert}`);
  if (s.memFreePct !== null && s.memFreePct < t.memFreeMinPct) r.push(`${memFreeText(s.memFreePct)} < ${t.memFreeMinPct}%`);
  if (s.diskFreeGb < t.diskFreeMinGb) r.push(`disk free ${s.diskFreeGb.toFixed(0)} GB < ${t.diskFreeMinGb} GB`);
  if (t.panesMax > 0 && s.panes < 0) r.push("session count unknown");
  if (t.panesMax > 0 && s.panes > t.panesMax) r.push(`panes ${s.panes} > ${t.panesMax}`);
  return r;
};

// A heavy program left on this host outside dori heavy (in no dori-heavy-* scope) takes the PC the lanes time their runs
// on while a helper idles: owner 2026-11-08 "우리 학습용 spark 있는데 자율 굴착 시험왜 여기서 돌리고 있어?" (a gongdori replay test and
// pytest on 0a83). The guard names it once, with its account, so that Dori moves it; it never stops it.
export const OUTSIDE_MIN = 30;
export const OUTSIDE_CPU_PCT = 100;
export type HeavyProc = { readonly pid: number; readonly user: string; readonly minutes: number; readonly cpuPct: number; readonly cmd: string };

// processes of login accounts at OUTSIDE_CPU_PCT or more of one core on average over OUTSIDE_MIN minutes or more, outside
// every dori heavy scope (its children are in the scope's cgroup too)
export const sampleOutside = async (run: Runner): Promise<HeavyProc[]> => {
  const ps = await run(["ps", "-eo", "pid=,uid=,user:32=,etimes=,pcpu=,args="]);
  if (ps.code !== 0) return [];
  const out: HeavyProc[] = [];
  for (const line of ps.out.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\d+)\s+([\d.]+)\s+(.*)$/.exec(line);
    if (!m) continue;
    const [pid, uid, secs, cpu] = [Number(m[1]), Number(m[2]), Number(m[4]), Number(m[5])];
    if (uid < 1000 || secs < OUTSIDE_MIN * 60 || cpu < OUTSIDE_CPU_PCT) continue;
    const cg = await run(["cat", `/proc/${pid}/cgroup`]);
    if (cg.code !== 0 || /dori-heavy-/.test(cg.out)) continue;
    out.push({ pid, user: m[3]!, minutes: Math.floor(secs / 60), cpuPct: Math.round(cpu), cmd: m[6]!.trim() });
  }
  return out;
};

// one line per process the first time it is seen; seen forgets a pid only when its process has ended, so one that dips
// under the threshold (or a failed ps) and comes back is not named again
export const outsideLines = (procs: readonly HeavyProc[], seen: Set<number>, alive = (pid: number): boolean => existsSync(`/proc/${pid}`)): string[] => {
  for (const pid of seen) if (!alive(pid)) seen.delete(pid);
  return procs.filter((p) => !seen.has(p.pid)).map((p) => {
    seen.add(p.pid);
    return `HOST_GUARD HEAVY_OUTSIDE ${p.user} pid ${p.pid}: ${p.minutes} min at ${p.cpuPct}% CPU outside dori heavy (${p.cmd.slice(0, 120)}); training, simulation and GPU tests go through dori heavy <label> --kind gpu --sync <paths> -- <command> (a training spark takes them), other heavy work through --kind cpu or browser`;
  });
};

// kinds: every reason kind (its first word: load, memory, disk, session, panes) seen since the alert began, so a reason
// that comes and goes during one alert is printed once; unsaved: the last write of statePath failed, so it is written again
// next pass; hc: the hc cores seen stuck, by name (host-guard-hc.ts)
export type GuardState = { alerting: boolean; computeReady?: boolean; kinds?: readonly string[]; unsaved?: boolean; hc?: Record<string, HcStuck> };

export const guardTick = (s: HostSample, t: GuardThresholds, state: GuardState): string[] => {
  const out: string[] = [];
  const reasons = alertReasons(s, t);
  const alerting = reasons.length > 0;
  const kinds = state.alerting ? new Set(state.kinds) : new Set<string>();
  const fresh = reasons.some((r) => !kinds.has(r.split(" ")[0] ?? ""));
  if (alerting && fresh) out.push(`HOST_GUARD ALERT ${reasons.join(" | ")}`);
  if (!alerting && state.alerting) out.push(`HOST_GUARD CLEAR load ${s.load1.toFixed(0)}, ${memFreeText(s.memFreePct)}, disk free ${s.diskFreeGb.toFixed(0)} GB, swap free ${s.swapFreeGb.toFixed(1)} GB`);
  for (const r of reasons) kinds.add(r.split(" ")[0] ?? "");
  state.alerting = alerting;
  state.kinds = [...kinds];
  const ready = s.load1 < t.loadOk;
  if (ready !== state.computeReady) {
    out.push(ready ? `HOST_GUARD COMPUTE_READY load ${s.load1.toFixed(0)} < ${t.loadOk}` : `HOST_GUARD COMPUTE_BUSY load ${s.load1.toFixed(0)}`);
    state.computeReady = ready;
  }
  return out;
};

export type GuardDeps = {
  readonly statePath: string;
  // the hc cores to check (unset: none, as on a herdr or aoe host)
  readonly hc?: HcGuardDeps;
};

export const guardStatePath = (stateDir: string): string => join(stateDir, "guard.json");

export const readGuardState = (path: string): GuardState => {
  try {
    const s = JSON.parse(readFileSync(path, "utf8")) as GuardState;
    return { alerting: s.alerting === true, kinds: Array.isArray(s.kinds) ? s.kinds : [], ...(typeof s.hc === "object" && s.hc !== null && Object.keys(s.hc).length ? { hc: s.hc } : {}) };
  } catch {
    return { alerting: false };
  }
};

// One guard pass: guardTick's lines and the hc cores' (a stuck own core is restarted), kept in statePath so a restarted
// guard neither prints one alert again nor loses count of a stuck core; a state file that could not be written is tried
// again next pass.
export const guardPass = async (s: HostSample, t: GuardThresholds, state: GuardState, deps: GuardDeps): Promise<string[]> => {
  // what another guard process saw is in the file: read it, unless this process's own last write of it failed
  if (!state.unsaved) Object.assign(state, { hc: undefined }, readGuardState(deps.statePath));
  const saved = (): string => JSON.stringify({ alerting: state.alerting, kinds: state.kinds, ...(state.hc && Object.keys(state.hc).length ? { hc: state.hc } : {}) });
  const was = saved();
  const out = guardTick(s, t, state);
  if (deps.hc) out.push(...(await hcPass(deps.hc, state, alertReasons(s, t).find((r) => r.startsWith("disk ")))));
  if (saved() !== was || state.unsaved) {
    // written beside it and renamed over it, so a reader never sees half a file
    const tmp = `${deps.statePath}.tmp`;
    try {
      mkdirSync(dirname(deps.statePath), { recursive: true });
      writeFileSync(tmp, `${saved()}\n`);
      renameSync(tmp, deps.statePath);
      state.unsaved = false;
    } catch (e) {
      state.unsaved = true;
      out.push(`HOST_GUARD STATE_FAIL ${deps.statePath} (${e instanceof Error ? e.message : String(e)}); tried again next pass`);
    }
  }
  return out;
};
