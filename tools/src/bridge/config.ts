import { isAbsolute } from "node:path";

const deskKinds = new Set(["mail", "plaud", "recall"]);
const reservedTargets = new Set(["lead", "self", "duty", "duty-loop", "hourly-loop"]);
export type Route = { readonly type: "discord"; readonly target: string } |
  { readonly type: "lane"; readonly target: string };

/**
 * Node fault ledger rows (fault-open, fault-stale, fault-close): open a threadless fix lane in `cwd` (at most
 * `maxLanes` open fix lanes at once), announce stale in a Discord channel.
 */
export type Faults = { readonly cwd: string; readonly announce: string; readonly maxLanes: number };
export const faultKinds: ReadonlySet<string> = new Set(["fault-open", "fault-stale", "fault-close"]);

/** Network blips held back for `hold` ms (README "Network blips"); `markers` maps a marker to the host it is about. */
export type Blip = { readonly hold: number; readonly probeEvery: number; readonly markers: ReadonlyMap<string, string> };
const hostName = (value: unknown): value is string =>
  typeof value === "string" && /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(value);

export type Source = {
  readonly name: string;
  readonly account: string;
  readonly files: readonly string[];
  readonly body: boolean;
  readonly kinds?: readonly string[];
  readonly routes?: ReadonlyMap<string, Route>;
  readonly faults?: Faults;
  readonly blip?: Blip;
};
export type BridgeConfig = { readonly prefix: readonly string[]; readonly sources: readonly Source[] };

export const object = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value)) : undefined;

export const kindToken = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(value);

const strings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((part: unknown) => typeof part === "string" && !!part && !/[\x00-\x1f\x7f]/.test(part));

function parseRoutes(raw: unknown): ReadonlyMap<string, Route> | undefined {
  if (raw === undefined) return undefined;
  const routes = object(raw);
  if (!routes) throw new Error("bridge source routes must be an object");
  return new Map<string, Route>(Object.entries(routes).map(([kind, value]): [string, Route] => {
    const { to, body, template } = object(value) ?? {};
    if (typeof to === "string") {
      const channel = /^discord:([1-9]\d{16,19})$/.exec(to)?.[1];
      if (channel && kind === "calendar-soon" && body === true && template === "calendar-soon") {
        return [kind, { type: "discord", target: channel }];
      }
      const lane = /^lane:([a-z][a-z0-9-]{1,40})$/.exec(to)?.[1];
      if (lane && !reservedTargets.has(lane) && deskKinds.has(kind) &&
          (body === undefined || body === false) && template === undefined) {
        return [kind, { type: "lane", target: lane }];
      }
    }
    throw new Error("invalid bridge route: use a calendar-soon Discord template or a metadata-only mail, Plaud, or Recall lane");
  }));
}

function parseFaults(raw: unknown): Faults | undefined {
  if (raw === undefined) return undefined;
  const { cwd, announce, maxLanes = 2 } = object(raw) ?? {};
  const channel = typeof announce === "string" ? /^discord:([1-9]\d{16,19})$/.exec(announce)?.[1] : undefined;
  if (typeof cwd !== "string" || !isAbsolute(cwd) || /[\x00-\x1f\x7f]/.test(cwd) || !channel ||
      typeof maxLanes !== "number" || !Number.isSafeInteger(maxLanes) || maxLanes < 1) {
    throw new Error("bridge source faults requires an absolute cwd, an announce discord:<channel id> and maxLanes >= 1");
  }
  return { cwd, announce: channel, maxLanes };
}

function parseBlip(raw: unknown): Blip | undefined {
  if (raw === undefined) return undefined;
  const settings = object(raw);
  if (!settings) throw new Error("bridge source blip must be an object");
  const { holdSeconds = 180, probeSeconds = 15, markers = {} } = settings;
  const pairs = Object.entries(object(markers) ?? { "": "" });
  const seconds = (value: unknown, max: number): value is number =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= max;
  const marker = (pair: [string, unknown]): pair is [string, string] => /^[A-Z][A-Z0-9_]{1,63}$/.test(pair[0]) && hostName(pair[1]);
  const named = pairs.filter(marker);
  if (!seconds(holdSeconds, 86_400) || !seconds(probeSeconds, 3_600) || named.length !== pairs.length) {
    throw new Error("bridge source blip takes holdSeconds and probeSeconds (whole seconds) and markers {MARKER: host}");
  }
  return { hold: holdSeconds * 1000, probeEvery: probeSeconds * 1000, markers: new Map(named.map(([m, host]) => [m, host.toLowerCase()])) };
}

/**
 * The host a watcher's connection-failure line is about: a failed name lookup quoted by a line whose marker (the word
 * after its ISO time) is a failure (..._FAIL, ..._FAILING), else its marker's configured host. A message or mail that
 * merely quotes a lookup error is no failure line.
 */
export function blipHost(text: string, blip: Blip): string | undefined {
  const marker = /^\S+Z ([A-Z][A-Z0-9_]+)\b/.exec(text)?.[1];
  if (!marker) return undefined;
  const lookup = /_FAIL(?:ING)?$/.test(marker)
    ? /getaddrinfo (?:EAI_AGAIN|EAI_FAIL|ENOTFOUND|ETIMEOUT|ETIMEDOUT) ([A-Za-z0-9.-]+)/.exec(text)?.[1] : undefined;
  return hostName(lookup) ? lookup.toLowerCase() : blip.markers.get(marker);
}

export function parseConfig(raw: unknown): BridgeConfig {
  const { prefix, sources } = object(raw) ?? {};
  // An empty prefix is the explicit opt-in to read the files directly as the service user; `account` is then only a label.
  if (!strings(prefix) || (prefix.length && (!prefix.includes("{account}") || prefix[0] === "{account}")) || !Array.isArray(sources)) {
    throw new Error("bridge config requires a command prefix with a separate {account} argument (or an empty prefix to read the files directly) and a sources array");
  }
  const names = new Set<string>();
  return { prefix, sources: sources.map((entry: unknown): Source => {
    const { name, account, files, body, kinds, routes, faults, blip } = object(entry) ?? {};
    if (typeof name !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(name) || names.has(name) ||
        typeof account !== "string" || !/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(account) ||
        !strings(files) || !files.length || !files.every(isAbsolute) || typeof body !== "boolean" ||
        (kinds !== undefined && (!strings(kinds) || !kinds.every(kindToken)))) {
      throw new Error("bridge source requires a unique name, account, absolute file paths, boolean body, and optional kinds array");
    }
    names.add(name);
    return { name, account, files: [...new Set(files)], body, kinds, routes: parseRoutes(routes), faults: parseFaults(faults),
      blip: parseBlip(blip) };
  }) };
}
