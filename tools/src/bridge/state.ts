import { createHash, randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { object } from "./config.ts";

export type Cursor = {
  readonly offset: number;
  readonly anchorBytes: number;
  readonly anchorHash: string;
  readonly discardFragment: boolean;
};
/**
 * One network blip of a source's hosts: since `first`, its last failure row at `last`, probed at `probedAt`, every host
 * answering since `upAt` (null while one fails), `told` once its down line reached the lead. Times in ms.
 */
export type Outage = {
  readonly first: number; last: number; probedAt: number; upAt: number | null; told: boolean; sample: string; readonly hosts: string[];
};
export type BridgeState = {
  readonly cursors: Map<string, Cursor>;
  readonly delivered: Set<string>;
  /** source name -> its open outage */
  readonly outages: Map<string, Outage>;
};

export const REF_LIMIT = 10_000;
export const hash = (text: Buffer | string): string => createHash("sha256").update(text).digest("hex");

export function readState(path: string): BridgeState {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return { cursors: new Map(), delivered: new Set(), outages: new Map() };
    }
    throw new Error("cannot read bridge checkpoint");
  }
  const data = object(raw);
  const cursors = object(data?.cursors);
  const delivered: unknown = data?.delivered;
  if (!cursors || !Array.isArray(delivered) ||
      !delivered.every((ref: unknown): ref is string => typeof ref === "string" && /^[a-f0-9]{64}$/.test(ref))) {
    throw new Error("invalid bridge checkpoint");
  }
  // a checkpoint written before outages existed has none
  const outages = data?.outages === undefined ? {} : object(data.outages);
  if (!outages) throw new Error("invalid bridge checkpoint");
  const state: BridgeState = { cursors: new Map(), delivered: new Set(delivered.slice(-REF_LIMIT)), outages: new Map() };
  for (const [key, value] of Object.entries(outages)) {
    const { first, last, probedAt, upAt, told, sample, hosts } = object(value) ?? {};
    const time = (t: unknown): t is number => typeof t === "number" && Number.isFinite(t);
    if (!time(first) || !time(last) || !time(probedAt) || (upAt !== null && !time(upAt)) ||
        typeof told !== "boolean" || typeof sample !== "string" || !Array.isArray(hosts) || !hosts.length ||
        !hosts.every((host: unknown): host is string => typeof host === "string")) {
      throw new Error("invalid bridge outage");
    }
    state.outages.set(key, { first, last, probedAt, upAt, told, sample, hosts });
  }
  for (const [key, value] of Object.entries(cursors)) {
    const { offset, anchorBytes, anchorHash, discardFragment } = object(value) ?? {};
    if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0 ||
        typeof anchorBytes !== "number" || !Number.isSafeInteger(anchorBytes) ||
        anchorBytes < 0 || anchorBytes > offset || (offset > 0 && anchorBytes === 0) ||
        typeof anchorHash !== "string" || (anchorBytes ? !/^[a-f0-9]{64}$/.test(anchorHash) : anchorHash !== "") ||
        typeof discardFragment !== "boolean") {
      throw new Error("invalid bridge cursor");
    }
    state.cursors.set(key, { offset, anchorBytes, anchorHash, discardFragment });
  }
  return state;
}

export function writeState(path: string, state: BridgeState): void {
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify({
      cursors: Object.fromEntries(state.cursors),
      delivered: [...state.delivered].slice(-REF_LIMIT),
      outages: Object.fromEntries(state.outages),
    }), { flag: "wx", mode: 0o600 });
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}
