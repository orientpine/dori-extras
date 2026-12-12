import { expect, onTestFinished, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeAlertBridge } from "../src/alert-bridge.ts";
import { loadConfig } from "../src/config.ts";
import { inboxRows } from "../src/inbox-append.ts";
import { run } from "../src/run.ts";
import { withState } from "./fakes.ts";

const ts = "2026-01-01T12:00:00.000Z";
const mail = (id: string) => ({ kind: "mail", id, at: ts, body: "private message: 편지" });
const line = (row: unknown): string => `${JSON.stringify(row)}\n`;
const reportFile = "lanes/fake-lane/reports.jsonl";
const inboxFile = "discord/inbox.jsonl";
const bridged = (alertKind: string, ref: string) => ({
  ts, id: expect.stringMatching(/^alert-bridge-[a-f0-9]{64}$/), kind: "alert-bridge",
  content: `vault: ${alertKind} ${ref}`, source: "vault", ref, alertKind,
});

const fixture = async (destination: "default" | "env" | "handover" = "default", defaultSource = false) => {
  const root = withState();
  onTestFinished(root.done);
  const stateDir = join(root.dir, "lead");
  const vault = join(root.dir, "vault");
  const source = { name: "vault", account: "fixture-account", stateDir: vault, ...(defaultSource ? {} : { files: [inboxFile, reportFile] }) };
  mkdirSync(join(vault, "lanes/fake-lane"), { recursive: true });
  mkdirSync(join(vault, "discord"), { recursive: true });
  const input = join(vault, inboxFile);
  const reports = join(vault, reportFile);
  writeFileSync(reports, "");
  const logs: string[] = [];
  // Fixture prefix discards the account argument and runs the same tail as production, without sudo.
  const bridgeCommandPrefix = ["sh", "-c", 'shift; exec "$@"', "fixture", "{account}"];
  const configFile = join(root.dir, "config.json");
  const envFile = join(root.dir, "fixture.env");
  const targets = {
    default: join(stateDir, inboxFile), env: join(root.dir, "env-inbox.jsonl"), handover: join(root.dir, "handover-inbox.jsonl"),
  };
  if (destination !== "default") writeFileSync(envFile, `DORI_DISCORD_INBOX=${targets.env}\n`);
  const handover = destination === "handover" ? { inbox: targets.handover } : {};
  writeFileSync(configFile, JSON.stringify({ stateDir, bridges: [source], bridgeCommandPrefix, handover }));
  const config = await loadConfig(configFile, root.dir);
  const tick = () => makeAlertBridge(config, run, (msg) => logs.push(msg));
  const freshness = () => run(["env", "-i", `PATH=${process.env["PATH"]}`, `HOME=${root.dir}`,
    `DORI_CONFIG=${configFile}`, `DORI_STATE_DIR=${stateDir}`, `DORI_ENV_FILE=${envFile}`,
    process.execPath, join(import.meta.dir, "../src/cli.ts"), "freshness"]);
  return { input, reports, logs, tick, freshness, rows: () => inboxRows(targets[destination], () => {}), targets, stateDir };
};

test("new refs bridge once across source files and later ticks", async () => {
  const f = await fixture();
  writeFileSync(f.input, "");
  const tick = f.tick();
  await tick();
  appendFileSync(f.input, line(mail("mail-1")));
  appendFileSync(f.reports, line({ ...mail("mail-1"), kind: "milestone" }));
  await tick();
  await tick();
  expect(f.rows()).toEqual([bridged("mail", "mail-1")]);
});

test("a native lane report crosses in a lead notice without its payload", async () => {
  const f = await fixture();
  writeFileSync(f.input, "");
  appendFileSync(f.reports, line({ type: "activity", key: "fake-lane", at: ts, state: "running", text: "private activity" }));
  appendFileSync(f.reports, line({ type: "report", key: "fake-lane", at: ts, kind: "blocker", text: "private blocker", content: "also private", extra: { nested: "private" } }));
  await f.tick()();
  expect(f.rows()).toEqual([bridged("blocker", `fake-lane@${ts}:blocker`)]);
});

test("after restart only appended bytes are processed, including a completed partial row", async () => {
  const f = await fixture();
  const partial = line(mail("mail-3"));
  writeFileSync(f.input, line(mail("mail-1")) + line(mail("mail-2")) + partial.slice(0, -4));
  await f.tick()();
  expect(f.rows()).toHaveLength(2);
  // An equal-sized edit before the last complete row is outside the tail cursor, not a new row.
  writeFileSync(f.input, line(mail("mail-X")) + line(mail("mail-2")) + partial);
  await f.tick()();
  expect(f.rows()).toEqual(["mail-1", "mail-2", "mail-3"].map((ref) => bridged("mail", ref)));
});

test("an unreadable source warns only on state transitions and does not stall other files", async () => {
  const f = await fixture();
  appendFileSync(f.reports, line({ ...mail("report-1"), kind: "milestone" }));
  const tick = f.tick();
  await tick();
  await tick();
  expect(f.logs).toEqual(["ALERT_BRIDGE_WARN vault/discord/inbox.jsonl file missing"]);
  expect(f.rows()).toEqual([bridged("milestone", "report-1")]);
  writeFileSync(f.input, "");
  await tick();
  rmSync(f.input);
  await tick();
  await tick();
  expect(f.logs).toEqual([
    "ALERT_BRIDGE_WARN vault/discord/inbox.jsonl file missing",
    "ALERT_BRIDGE_OK vault/discord/inbox.jsonl recovered",
    "ALERT_BRIDGE_WARN vault/discord/inbox.jsonl file missing",
  ]);
});

test.each(["default", "env", "handover"] as const)("freshness delivers to the %s lead inbox", async (destination) => {
  const f = await fixture(destination, true);
  writeFileSync(f.input, line({ ...mail("order-1"), kind: "dashboard-order" }));
  const result = await f.freshness();
  expect(result.code).toBe(0);
  expect(f.rows()).toEqual([bridged("dashboard-order", "order-1")]);
  expect(Object.entries(f.targets).filter(([, path]) => existsSync(path)).map(([name]) => name)).toEqual([destination]);
});

test("freshness restart recovers an append from the configured inbox when checkpointing failed", async () => {
  const f = await fixture("handover", true);
  writeFileSync(f.input, line(mail("mail-1")));
  // Fail the checkpoint write after the row has reached the inbox, then retry in a new process.
  const blocked = join(f.stateDir, "alert-bridge.json.tmp");
  mkdirSync(blocked, { recursive: true });
  const interrupted = await f.freshness();
  expect(interrupted.out).toContain("ALERT_BRIDGE_WARN local checkpoint or inbox I/O failed");
  expect(f.rows()).toEqual([bridged("mail", "mail-1")]);
  rmSync(blocked, { recursive: true });
  const restarted = await f.freshness();
  expect(restarted.code).toBe(0);
  expect(f.rows()).toEqual([bridged("mail", "mail-1")]);
});
