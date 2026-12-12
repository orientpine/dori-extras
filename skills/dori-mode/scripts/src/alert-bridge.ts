import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, posix } from "node:path";
import { CheckpointError, takeLock } from "./checkpoint-lock.ts";
import type { BridgeConfig } from "./config-alert-bridge.ts";
import type { DoriConfig } from "./config-types.ts";
import { appendInboxRow, inboxRows, leadInboxPath, parseInboxLine } from "./inbox-append.ts";
import type { Ran, Runner } from "./run.ts";

type Notice = { readonly source: string; readonly kind: string; readonly ref: string; readonly ts: string };
type Cursor = { readonly offset: number; readonly anchorBytes: number; readonly anchorHash: string };
type BridgeState = { readonly cursors: Record<string, Cursor>; readonly seen: Record<string, true> };

const EMPTY: Cursor = { offset: 0, anchorBytes: 0, anchorHash: "" };
const KIND = "alert-bridge";
const hash = (text: string): string => createHash("sha256").update(text).digest("hex");
const key = (...parts: string[]): string => JSON.stringify(parts);
const token = (v: unknown): string | undefined =>
  typeof v === "string" && /^[A-Za-z0-9_.:@/+%=-]{1,512}$/.test(v) ? v :
    typeof v === "number" && Number.isSafeInteger(v) ? String(v) : undefined;

const notice = (source: string, row: unknown, report: boolean): Notice | undefined => {
  if (typeof row !== "object" || row === null || !("kind" in row) || typeof row.kind !== "string" ||
    !/^[a-zA-Z0-9_-]{1,64}$/.test(row.kind) || row.kind === KIND || ("type" in row && row.type === "activity")) return undefined;
  const time = ("ts" in row ? row.ts : undefined) ?? ("at" in row ? row.at : undefined) ?? ("time" in row ? row.time : undefined);
  if (typeof time !== "string" || !/^\d{4}-\d\d-\d\dT/.test(time) || !Number.isFinite(Date.parse(time))) return undefined;
  const ts = new Date(time).toISOString();
  const explicit = ("id" in row ? token(row.id) : undefined) ?? ("ref" in row ? token(row.ref) : undefined);
  const lane = report && "key" in row ? token(row.key) : undefined;
  const ref = explicit ?? (lane ? `${lane}@${ts}:${row.kind}` : undefined);
  return ref ? { source, kind: row.kind, ref, ts } : undefined;
};

// Re-read only the last complete line as an anchor. If the file shrank or was replaced, revisit
// the current file; already delivered refs remain in the lead's checkpoint even if its inbox rotated.
const afterAnchor = (text: string, cursor: Cursor): string | undefined => {
  if (!cursor.anchorBytes) return text;
  const nl = text.indexOf("\n") + 1;
  const anchor = text.slice(0, nl);
  return nl && Buffer.byteLength(anchor) === cursor.anchorBytes && hash(anchor) === cursor.anchorHash ? text.slice(nl) : undefined;
};

const readFailure = (result: Ran): string => {
  if (result.code === 124) return "read timeout";
  if (result.code === 127) return "read command unavailable";
  if (result.err.includes("No such file or directory")) return "file missing";
  return "read refused or failed";
};

export const makeAlertBridge = (config: BridgeConfig & Pick<DoriConfig, "handover" | "stateDir">, run: Runner, log: (line: string) => void): (() => Promise<void>) => {
  const stateFile = join(config.stateDir, "alert-bridge.json");
  const inbox = leadInboxPath(config);
  const failures = new Map<string, string>();
  const status = (label: string, failure?: string): void => {
    const previous = failures.get(label);
    if (failure === previous) return;
    if (failure) {
      log(`ALERT_BRIDGE_WARN ${label} ${failure}`);
      failures.set(label, failure);
    } else {
      log(`ALERT_BRIDGE_OK ${label} recovered`);
      failures.delete(label);
    }
  };
  return async () => {
    if (!config.bridges.length) return;
    let release: (() => void) | undefined;
    try {
      mkdirSync(config.stateDir, { recursive: true, mode: 0o700 });
      release = takeLock(`${stateFile}.lock`, Date.now(), "alert bridge", stateFile);
      const state: BridgeState = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : { cursors: {}, seen: {} };
      let delivered: Set<string> | undefined;
      let changed = false;
      for (const source of config.bridges) {
        const prefix = config.bridgeCommandPrefix.map((arg) => arg === "{account}" ? source.account : arg);
        for (const file of source.files) {
          const label = `${source.name}/${file}`;
          const cursorKey = key(source.name, source.account, source.stateDir, file);
          let cursor = state.cursors[cursorKey] ?? EMPTY;
          const read = (offset: number): Promise<Ran> => run([...prefix, "tail", "-c", `+${offset + 1}`, "--", posix.join(source.stateDir, file)], { preserveOutput: true, timeoutMs: 5_000, env: { LC_ALL: "C" } });
          let result = await read(cursor.offset - cursor.anchorBytes);
          let text = result.code === 0 ? afterAnchor(result.out, cursor) : undefined;
          if (result.code === 0 && text === undefined) {
            cursor = EMPTY;
            result = await read(0);
            if (result.code === 0) text = result.out;
          }
          if (text === undefined) {
            status(label, readFailure(result));
            continue;
          }
          status(label);
          const end = text.lastIndexOf("\n") + 1;
          if (!end && (cursor !== EMPTY || !state.cursors[cursorKey]?.offset)) continue;
          const whole = text.slice(0, end);
          const lines = whole.split("\n").slice(0, -1);
          for (const line of lines) {
            const row = notice(source.name, parseInboxLine(line)?.value, file.endsWith("reports.jsonl"));
            if (!row) continue;
            const dedupeKey = key(row.source, row.ref);
            if (state.seen[dedupeKey]) continue;
            const id = `${KIND}-${hash(dedupeKey)}`;
            // A process can die after appending but before saving the checkpoint. Recover those
            // deliveries from our own inbox before retrying; never inspect another account's lock.
            delivered ??= new Set(inboxRows(inbox, () => {}).flatMap((entry) =>
              entry && typeof entry === "object" && "kind" in entry && entry.kind === KIND &&
                "id" in entry && typeof entry.id === "string" ? [entry.id] : [],
            ));
            if (!delivered.has(id)) appendInboxRow(inbox, {
              ...row,
              id,
              kind: KIND,
              alertKind: row.kind,
              content: `${row.source}: ${row.kind} ${row.ref}`,
            });
            state.seen[dedupeKey] = true;
          }
          const last = lines.at(-1);
          const anchor = last === undefined ? "" : `${last}\n`;
          state.cursors[cursorKey] = {
            offset: cursor.offset + Buffer.byteLength(whole),
            anchorBytes: Buffer.byteLength(anchor),
            anchorHash: anchor ? hash(anchor) : "",
          };
          changed = true;
        }
      }
      if (changed) {
        writeFileSync(`${stateFile}.tmp`, JSON.stringify(state), { mode: 0o600 });
        renameSync(`${stateFile}.tmp`, stateFile);
      }
      status("local");
    } catch (error) {
      if (error instanceof CheckpointError && !release) return; // another freshness process owns this pass
      if (!(error instanceof Error)) throw error;
      status("local", "checkpoint or inbox I/O failed");
    } finally {
      release?.();
    }
  };
};
