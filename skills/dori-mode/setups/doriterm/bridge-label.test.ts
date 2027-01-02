import { expect, test } from "bun:test";
import { bridgeCommand, ensureBridges, leadTabs, stopBridges } from "./bridge.ts";
import { tabsOf, type Workspace } from "./bridge-tabs.ts";
import type { Runner } from "../../scripts/src/run.ts";

type Row = {
  readonly address: string;
  readonly name: string;
  readonly argv: readonly string[];
  labels: Readonly<Record<string, string>>;
  state: string;
};
const bridge = { name: "zzangdori" };
const labels = { "dori.doriterm": "bridge", "dori.row": bridge.name, "dori.role": "lead" };
const laneLabels = { ...labels, "dori.role": "lane" };
const foreign = (name: string, address = "t1"): Row => ({ address, name, argv: ["sleep", "600"], labels: {}, state: "live" });

// Stateful hc boundary: ls deliberately omits argv AND labels, as the real 0.1.18 binary does.
function core(initial: readonly Row[] = [], lanes: { key: string; terminal: string; core?: string }[] = [], restricted = false, refusesLabels = false) {
  const rows = [...initial];
  const run: Runner = async (args) => {
    if (args[0] === "/bin/sh") return restricted ? { code: 1, out: "", err: "sudo: no new privileges" } : { code: 0, out: JSON.stringify(lanes), err: "" };
    let out = "";
    switch (args[1]) {
      case "exec":
        if (args[2] !== "--") throw new Error("exec requires a raw command");
        out = JSON.stringify(lanes);
        break;
      case "ls": {
        const filters = args.flatMap((a, i) => a === "--label" ? [args[i + 1] ?? ""] : []);
        out = JSON.stringify({ terminals: rows.filter((r) => filters.every((f) => {
          const [k = "", v] = f.split("=");
          return r.labels[k] === v;
        })).map(({ address, name, state }) => ({ address, name, state })) });
        break;
      }
      case "get":
        out = JSON.stringify(rows.find((r) => r.address === args[3]));
        break;
      case "run": {
        const separator = args.indexOf("--");
        const name = args[args.indexOf("--name") + 1] ?? "";
        if (rows.some((r) => r.name === name && r.state === "live")) return { code: 1, out: "", err: "name held" };
        const entries = args.slice(0, separator).flatMap((a, i) => a === "--label" ? [args[i + 1] ?? ""] : []);
        rows.push({ address: `t${rows.length + 10}`, name, argv: args.slice(separator + 1), labels: Object.fromEntries(entries.map((f) => f.split("="))), state: "live" });
        break;
      }
      case "label": {
        if (refusesLabels) return { code: 1, out: "", err: "core busy" };
        const row = rows.find((r) => r.address === args[2]);
        const [k = "", v = ""] = (args[3] ?? "").split("=");
        if (row) row.labels = { ...row.labels, [k]: v };
        break;
      }
      case "kill": {
        const row = rows.find((r) => r.address === args[2]);
        if (row) row.state = "finished";
        break;
      }
      case "rm": {
        const index = rows.findIndex((r) => r.address === args[2]);
        if (index >= 0) rows.splice(index, 1);
        break;
      }
      default:
        throw new Error(`unexpected hc call ${args.join(" ")}`);
    }
    return { code: 0, out, err: "" };
  };
  return { rows, run, lanes };
}

test("new bridges carry ownership and row labels", async () => {
  const hc = core();
  await ensureBridges(hc.run, [bridge]);
  expect(hc.rows.map((r) => ({ name: r.name, labels: r.labels, argv: r.argv }))).toEqual([
    { name: bridge.name, labels, argv: bridgeCommand(bridge) },
  ]);
});

test.each(["zzangdori", "a".repeat(32)])("a foreign holder of %s survives while a labeled fallback row stays visible across timer runs", async (name) => {
  const own = { name };
  const lane = foreign(name);
  const fallback = `${name.slice(0, 28)}-row`;
  const hc = core([lane, foreign(fallback, "t2")]);
  await ensureBridges(hc.run, [own]);
  await ensureBridges(hc.run, [own]);
  expect(hc.rows.map((r) => r.name)).toEqual([name, fallback, `${name.slice(0, 26)}-row-2`]);
  expect(hc.rows[2]?.labels).toEqual({ ...labels, "dori.row": name });
  await stopBridges(hc.run, [own]);
  expect(hc.rows).toEqual([lane, foreign(fallback, "t2")]);
});

test("a bridge found by its row label is kept and stopped even under an unrelated name", async () => {
  const row: Row = { ...foreign("renamed"), argv: bridgeCommand(bridge), labels };
  const hc = core([row]);
  await ensureBridges(hc.run, [bridge]);
  expect(hc.rows).toEqual([row]);
  await stopBridges(hc.run, [bridge]);
  expect(hc.rows).toEqual([]);
});

test("rows that ran before rows had a role get it in place, and a second run changes nothing", async () => {
  const { "dori.role": _role, ...before } = labels;
  const shown = { "dori.tab": "1", space: "dori", where: "dori / lead" };
  const lead: Row = { ...foreign(bridge.name), argv: bridgeCommand(bridge), labels: { ...before, ...shown } };
  const lane: Row = { ...foreign("zzangdori-work-one", "t2"), argv: [...bridgeCommand(bridge), "", "t7"], labels: { ...before, "dori.lane": "work-one", "dori.core": "default" } };
  const other = foreign("owner", "t3");
  const hc = core([lead, lane, other], [{ key: "work-one", terminal: "t7" }]);
  const calls: string[] = [];
  const run: Runner = async (args, opts) => { calls.push(String(args[1])); return hc.run(args, opts); };
  await ensureBridges(run, [bridge]);
  const after = [
    { ...lead, labels: { ...labels, ...shown } },
    { ...lane, labels: { ...laneLabels, "dori.lane": "work-one", "dori.core": "default" } },
    other,
  ];
  expect(hc.rows).toEqual(after);
  expect(calls.filter((c) => ["run", "kill", "rm"].includes(c))).toEqual([]);
  calls.length = 0;
  await ensureBridges(run, [bridge]);
  expect(calls).not.toContain("label");
});

test("a role that cannot be set keeps no row from starting, and the run still fails", async () => {
  const { "dori.role": _role, ...before } = labels;
  const lead: Row = { ...foreign(bridge.name), argv: bridgeCommand(bridge), labels: before };
  const hc = core([lead], [{ key: "work-one", terminal: "t7" }], false, true);
  await expect(ensureBridges(hc.run, [bridge])).rejects.toThrow("role of zzangdori failed: core busy");
  expect(hc.rows.map((r) => r.name)).toEqual(["zzangdori", "zzangdori-work-one"]);
});

test("labels without the exact command never grant bridge ownership", async () => {
  const lane = { ...foreign("zzangdori"), labels };
  const hc = core([lane]);
  await ensureBridges(hc.run, [bridge]);
  expect(hc.rows.map((r) => r.name)).toEqual(["zzangdori", "zzangdori-row"]);
  await stopBridges(hc.run, [bridge]);
  expect(hc.rows).toEqual([lane]);
});

test("open hc lanes get distinct labeled rows even when sanitized names collide", async () => {
  const hc = core([], [{ key: "work.one", terminal: "t7" }, { key: "work-one", terminal: "t8" }]);
  await ensureBridges(hc.run, [bridge]);
  expect(hc.rows.map((r) => ({ name: r.name, argv: r.argv, labels: r.labels }))).toEqual([
    { name: "zzangdori", argv: bridgeCommand(bridge), labels },
    { name: "zzangdori-work-one", argv: [...bridgeCommand(bridge), "", "t7"], labels: { ...laneLabels, "dori.lane": "work.one", "dori.core": "default" } },
    { name: "zzangdori-work-one-row", argv: [...bridgeCommand(bridge), "", "t8"], labels: { ...laneLabels, "dori.lane": "work-one", "dori.core": "default" } },
  ]);
});

test("a hardened bridge host discovers account lanes through its independent hc core", async () => {
  const own = { name: "okdori", account: "okdori" };
  const hc = core([], [{ key: "work-one", terminal: "t7" }], true);
  await ensureBridges(hc.run, [own]);
  expect(hc.rows.map((r) => ({ name: r.name, argv: r.argv }))).toEqual([
    { name: "okdori", argv: bridgeCommand(own) },
    { name: "okdori-work-one", argv: [...bridgeCommand(own), "t7"] },
  ]);
});

test("a closed or ended lane row is removed while the lead and foreign labeled terminals stay live", async () => {
  const lane = { ...foreign("unrelated"), labels: { ...labels, "dori.lane": "work-one" } };
  const ended = { ...foreign("old-row", "t2"), argv: [...bridgeCommand(bridge), "", "t7"], labels: { ...labels, "dori.lane": "work-one", "dori.core": "default" } };
  const hc = core([lane, ended]);
  await ensureBridges(hc.run, [bridge]);
  expect(hc.rows.map((r) => r.name)).toEqual(["unrelated", "zzangdori"]);
});

test("a lane moving to another hc terminal replaces its old row and stop removes all owned rows", async () => {
  const hc = core([], [{ key: "work-one", terminal: "t7" }]);
  await ensureBridges(hc.run, [bridge]);
  hc.lanes.splice(0, 1, { key: "work-one", terminal: "t9" });
  await ensureBridges(hc.run, [bridge]);
  expect(hc.rows.filter((r) => r.labels["dori.lane"] === "work-one").map((r) => r.argv.at(-1))).toEqual(["t9"]);
  await stopBridges(hc.run, [bridge]);
  expect(hc.rows).toEqual([]);
});

test("a lane whose Dori moved to another hc core gets a new row even at the same local address (review 2 of #456)", async () => {
  const hc = core([], [{ key: "work-one", terminal: "t7", core: "old" }]);
  await ensureBridges(hc.run, [bridge]);
  hc.lanes.splice(0, 1, { key: "work-one", terminal: "t7", core: "new" });
  await ensureBridges(hc.run, [bridge]);
  expect(hc.rows.filter((r) => r.labels["dori.lane"] === "work-one" && r.state === "live").map((r) => r.labels["dori.core"])).toEqual(["new"]);
});

test("a lane row never takes another listed row's name (review 2 of #456)", async () => {
  const hc = core([], [{ key: "bb", terminal: "t7" }]);
  await ensureBridges(hc.run, [{ name: "aa" }, { name: "aa-bb" }]);
  expect(hc.rows.find((r) => r.name === "aa-bb")?.labels).toEqual({ ...labels, "dori.row": "aa-bb" });
  expect(hc.rows.find((r) => r.labels["dori.row"] === "aa" && r.labels["dori.lane"] === "bb")?.name).toBe("aa-bb-row");
});

// The window as the SDK shows it: spaces of tabs, each tab the terminals in it. As the SDK does, hidePane refuses a tab that
// also shows a terminal the owner opened, and one whose terminal hc no longer knows.
function windowOf(hc: ReturnType<typeof core>, spaces: Record<string, string[][]> = {}) {
  let broken = false;
  const names: string[] = [];
  const workspace: Workspace = {
    spaces: async () => Object.values(spaces).map((tabs) => ({ tabs: tabs.map((t) => ({ terminals: t.map((address) => ({ address, known: true, protected: address.startsWith("own") })) })) })),
    ensureSpace: async (name) => { spaces[name] ??= []; },
    show: async (terminal, space, { name, at }) => { names.push(name); spaces[space]?.splice(at ?? Infinity, 0, [terminal]); },
    hidePane: async (pane) => {
      if (broken) throw new Error("core busy");
      for (const tabs of Object.values(spaces)) {
        const i = tabs.findIndex((t) => t.includes(pane));
        if (i < 0) continue;
        if (tabs[i]?.some((t) => t.startsWith("own") || !hc.rows.some((r) => r.address === t))) throw Object.assign(new Error("protected"), { kind: "protected" });
        tabs.splice(i, 1);
      }
    },
  };
  return { spaces, names, tabs: tabsOf(workspace), breakHide: (on: boolean) => { broken = on; } };
}
const laneRow = (hc: ReturnType<typeof core>, key: string) => hc.rows.find((r) => r.labels["dori.lane"] === key)?.address ?? "none";
const leadRow = (hc: ReturnType<typeof core>) => hc.rows.find((r) => r.name === bridge.name)?.address ?? "none";

test("an open lane gets a tab in the dori space after the lead's, and the tab goes when the lane closes", async () => {
  const hc = core([], [{ key: "work-one", terminal: "t7" }, { key: "work-two", terminal: "t8" }]);
  const w = windowOf(hc, { "": [["own1"]] });
  await ensureBridges(hc.run, [bridge], w.tabs);
  const two = laneRow(hc, "work-two");
  expect(w.spaces).toEqual({ "": [["own1"]], dori: [[leadRow(hc)], [laneRow(hc, "work-one")], [two]] });
  hc.lanes.splice(0, 1);
  await ensureBridges(hc.run, [bridge], w.tabs);
  expect(w.spaces).toEqual({ "": [["own1"]], dori: [[leadRow(hc)], [two]] });
  await stopBridges(hc.run, [bridge], w.tabs);
  expect(w.spaces).toEqual({ "": [["own1"]], dori: [] });
});

test("the leads' tabs come first, in the listed order", async () => {
  const hc = core([], [{ key: "work-one", terminal: "t7" }]);
  const w = windowOf(hc);
  await ensureBridges(hc.run, [{ name: "aa" }, { name: "bb" }], w.tabs);
  const names = w.spaces["dori"]?.map(([address]) => hc.rows.find((r) => r.address === address)?.name);
  expect(names).toEqual(["aa", "bb", "aa-work-one", "bb-work-one"]);
});

test("a lead's tab carries the name the host sets, each time its row is made again", async () => {
  const hc = core([], [{ key: "work-one", terminal: "t7" }]);
  const w = windowOf(hc);
  const named = leadTabs([{ name: "aa" }, { name: "bb" }], "aa=짱돌(리드)");
  await ensureBridges(hc.run, named, w.tabs);
  await stopBridges(hc.run, [{ name: "aa" }, { name: "bb" }], w.tabs);
  await ensureBridges(hc.run, named, w.tabs);
  const once = ["짱돌(리드)", "work-one", "bb (lead)", "work-one"];
  expect(w.names).toEqual([...once, ...once]);
});

test.each(["aa", "aa=", "=x", "cc=x"])("a lead tab setting %s that names no listed row or no tab is refused", (spec) => {
  expect(() => leadTabs([{ name: "aa" }], spec)).toThrow("bad lead tab");
});

test("tabs that cannot be taken out keep no row from starting, and the run still fails", async () => {
  const hc = core([], [{ key: "work-one", terminal: "t7" }]);
  const w = windowOf(hc);
  await ensureBridges(hc.run, [bridge], w.tabs);
  const lead = hc.rows.find((r) => r.name === bridge.name);
  if (lead) lead.state = "finished";
  hc.lanes.splice(0, 1, { key: "work-two", terminal: "t8" });
  w.breakHide(true);
  await expect(ensureBridges(hc.run, [bridge], w.tabs)).rejects.toThrow("core busy");
  const live = () => hc.rows.filter((r) => r.state === "live").map((r) => r.name);
  expect(live()).toEqual(["zzangdori", "zzangdori-work-two"]);
  w.breakHide(false);
  await ensureBridges(hc.run, [bridge], w.tabs);
  expect(hc.rows.map((r) => r.name)).toEqual(live());
  expect(w.spaces["dori"]?.flat().sort()).toEqual(hc.rows.map((r) => r.address).sort());
});

test("a tab the owner moved stays there, and one the owner took out does not come back", async () => {
  const hc = core([], [{ key: "work-one", terminal: "t7" }, { key: "work-two", terminal: "t8" }]);
  const w = windowOf(hc);
  await ensureBridges(hc.run, [bridge], w.tabs);
  const moved = { mine: [[laneRow(hc, "work-one")]], dori: [[leadRow(hc)]] };
  Object.assign(w.spaces, structuredClone(moved));
  await ensureBridges(hc.run, [bridge], w.tabs);
  expect(w.spaces).toEqual(moved);
});

test("a closed lane's tab that also shows the owner's terminal is left alone while the row still ends", async () => {
  const hc = core([], [{ key: "work-one", terminal: "t7" }]);
  const w = windowOf(hc);
  await ensureBridges(hc.run, [bridge], w.tabs);
  const shared = [laneRow(hc, "work-one"), "own1"];
  w.spaces["dori"] = [shared];
  hc.lanes.splice(0);
  await ensureBridges(hc.run, [bridge], w.tabs);
  expect(w.spaces["dori"]).toEqual([shared]);
  expect(laneRow(hc, "work-one")).toBe("none");
});

test("a tab that could not be taken out keeps the ended row, so the next run finds and removes both", async () => {
  const hc = core([], [{ key: "work-one", terminal: "t7" }]);
  const w = windowOf(hc);
  await ensureBridges(hc.run, [bridge], w.tabs);
  const row = laneRow(hc, "work-one");
  hc.lanes.splice(0);
  w.breakHide(true);
  await expect(ensureBridges(hc.run, [bridge], w.tabs)).rejects.toThrow("core busy");
  expect(hc.rows.find((r) => r.address === row)?.state).toBe("finished");
  w.breakHide(false);
  await ensureBridges(hc.run, [bridge], w.tabs);
  expect({ row: laneRow(hc, "work-one"), tabs: w.spaces["dori"] }).toEqual({ row: "none", tabs: [[leadRow(hc)]] });
});
