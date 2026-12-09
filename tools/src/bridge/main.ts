import { mkdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { handoffFromEnv } from "../inbox/contract.ts";
import type { Handoff } from "../inbox/contract.ts";
import { kindToken, object, parseConfig } from "./config.ts";
import type { BridgeConfig, Source } from "./config.ts";
import { discordFromEnv } from "./discord.ts";
import type { DiscordPost } from "./discord.ts";
import { hash, readState, writeState } from "./state.ts";
import type { Cursor } from "./state.ts";

type Run = (argv: readonly string[]) => Promise<{ readonly code: number; readonly stdout: Buffer }>;
type BridgeIO = { readonly run: Run; readonly handoff: Handoff; readonly discord: DiscordPost; readonly log: (line: string) => void };
const EMPTY: Cursor = { offset: 0, anchorBytes: 0, anchorHash: "", discardFragment: false };
const LF = 10;

function cursorAt(offset: number, anchor: Buffer, discardFragment = false): Cursor {
  return { offset, anchorBytes: anchor.length, anchorHash: anchor.length ? hash(anchor) : "", discardFragment };
}

function seed(bytes: Buffer): Cursor {
  if (bytes.length && bytes.at(-1) !== LF) {
    // Remember EOF and discard the rest of the already-started row when its newline arrives.
    return cursorAt(bytes.length, bytes.subarray(-4096), true);
  }
  return cursorAt(bytes.length, bytes.subarray(bytes.subarray(0, -1).lastIndexOf(LF) + 1));
}

function tailReader(prefix: readonly string[], file: string, run: Run) {
  return async (offset: number): Promise<Buffer | undefined> => {
    try {
      const result = await run([...prefix, "tail", "-c", `+${offset + 1}`, "--", file]);
      return result.code === 0 ? result.stdout : undefined;
    } catch (error) {
      if (error instanceof Error) return undefined;
      throw error;
    }
  };
}

const token = (value: unknown): string | undefined =>
  typeof value === "string" && /^[A-Za-z0-9_.:@/+%=-]{1,512}$/.test(value) ? value :
    typeof value === "number" && Number.isSafeInteger(value) ? String(value) : undefined;

const kst = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Seoul", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const oneLine = (text: string): string => Array.from(text).slice(0, 500).join("").replace(/[\x00\r\n\u2028\u2029]/g, " ");

function notice(line: Buffer, source: Source, report: boolean) {
  let raw: unknown;
  try {
    raw = JSON.parse(line.toString("utf8"));
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
  const row = object(raw);
  if (!row || !kindToken(row.kind) || row.kind === "alert-bridge" || row.kind === "bridge" || row.type === "activity" ||
      (source.kinds && !source.kinds.includes(row.kind))) return undefined;
  const time = row.ts ?? row.at ?? row.time;
  const lane = report ? token(row.key) : undefined;
  const ref = token(row.id) ?? token(row.ref) ??
    (lane && typeof time === "string" && /^\d{4}-\d\d-\d\dT/.test(time) && Number.isFinite(Date.parse(time))
      ? `${lane}@${new Date(time).toISOString()}:${row.kind}` : undefined);
  if (!ref) return undefined;
  const route = source.routes?.get(row.kind);
  if (route) {
    const start = typeof row.start_iso === "string" && /Z$/.test(row.start_iso) ? Date.parse(row.start_iso) : NaN;
    const title = typeof row.summary === "string" ? oneLine(row.summary).trim() : "";
    if (!token(row.id) || !title || !Number.isFinite(start)) return undefined;
    return {
      key: hash(JSON.stringify([source.name, row.kind, ref])),
      text: `곧 시작: ${title} ${kst.format(start)}`,
      channel: route.channel,
    };
  }
  const body = source.body ? (typeof row.text === "string" ? row.text : row.content) : undefined;
  const content = typeof body === "string" ? oneLine(body) : "";
  return { key: hash(JSON.stringify([source.name, ref])), text: `[BRIDGE ${source.name} kind=${row.kind} id=${ref}] ${content}` };
}

export async function check(config: BridgeConfig, stateDir: string, io: BridgeIO): Promise<boolean> {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const path = join(stateDir, "bridge.json");
  const state = readState(path);
  const active = new Set(config.sources.flatMap(source => source.files.map(file => JSON.stringify([source.name, source.account, file]))));
  let dirty = false;
  for (const key of state.cursors.keys()) {
    if (!active.has(key)) dirty = state.cursors.delete(key) || dirty;
  }
  let ok = true;
  for (const source of config.sources) {
    const prefix = config.prefix.map(arg => arg === "{account}" ? source.account : arg);
    for (const file of source.files) {
      const key = JSON.stringify([source.name, source.account, file]);
      const label = `${source.name} ${file}`;
      const saved = state.cursors.get(key);
      let cursor = saved ?? EMPTY;
      const read = tailReader(prefix, file, io.run);
      let bytes = await read(cursor.offset - cursor.anchorBytes);
      if (bytes && cursor.anchorBytes) {
        const anchor = bytes.subarray(0, cursor.anchorBytes);
        if (anchor.length === cursor.anchorBytes && hash(anchor) === cursor.anchorHash) {
          bytes = bytes.subarray(cursor.anchorBytes);
        } else {
          cursor = EMPTY;
          bytes = await read(0);
        }
      }
      if (!bytes) {
        io.log(`BRIDGE_READ_FAILED ${label}`);
        ok = false;
        continue;
      }
      if (!saved) {
        state.cursors.set(key, seed(bytes));
        writeState(path, state);
        dirty = false;
        io.log(`BRIDGE_SEEDED ${label}`);
        continue;
      }
      let start = 0;
      const report = basename(file) === "reports.jsonl";
      for (let end = bytes.indexOf(LF); end !== -1; end = bytes.indexOf(LF, start)) {
        const line = bytes.subarray(start, end + 1);
        const entry = cursor.discardFragment ? undefined : notice(line, source, report);
        if (entry && !state.delivered.has(entry.key)) {
          try {
            // Upstream HELD is terminal: the pane may already have received it; do not resend.
            if (entry.channel) await io.discord(entry.channel, entry.text);
            else {
              const status = await io.handoff(entry.text, `bridge:${source.name}`);
              if (status === "HELD") io.log(`BRIDGE_HELD ${label}`);
            }
          } catch (error) {
            if (!(error instanceof Error)) throw error;
            io.log(`BRIDGE_HANDOFF_FAILED ${label}`);
            ok = false;
            break;
          }
          state.delivered.add(entry.key);
        }
        cursor = cursorAt(cursor.offset + line.length, line);
        start = end + 1;
      }
      if (cursor !== saved) {
        state.cursors.set(key, cursor);
        writeState(path, state);
        dirty = false;
      }
    }
  }
  if (dirty) writeState(path, state);
  return ok;
}

if (import.meta.main) {
  try {
    if (process.argv.length !== 3 || process.argv[2] !== "check") throw new Error("usage: bun src/bridge/main.ts check");
    const configPath = process.env.DORI_TOOLS_BRIDGE_CONFIG;
    const stateDir = process.env.DORI_TOOLS_STATE;
    if (!configPath || !stateDir) throw new Error("set DORI_TOOLS_BRIDGE_CONFIG and DORI_TOOLS_STATE");
    const config = parseConfig(JSON.parse(readFileSync(configPath, "utf8")));
    const ok = await check(config, stateDir, {
      handoff: handoffFromEnv(),
      discord: discordFromEnv(),
      log: console.log,
      run: async argv => {
        const child = Bun.spawn([...argv], {
          env: process.env, stdin: "ignore", stdout: "pipe", stderr: "ignore", signal: AbortSignal.timeout(5_000),
        });
        const [code, stdout] = await Promise.all([child.exited, new Response(child.stdout).arrayBuffer()]);
        return { code, stdout: Buffer.from(stdout) };
      },
    });
    if (!ok) process.exitCode = 1;
  } catch (error) {
    console.error(`BRIDGE_ERROR ${error instanceof SyntaxError ? "invalid config JSON" : error instanceof Error ? error.message : "unknown error"}`);
    process.exitCode = 1;
  }
}
