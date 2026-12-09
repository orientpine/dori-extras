import { isAbsolute } from "node:path";

export type DiscordRoute = { readonly channel: string };

export type Source = {
  readonly name: string;
  readonly account: string;
  readonly files: readonly string[];
  readonly body: boolean;
  readonly kinds?: readonly string[];
  readonly routes?: ReadonlyMap<string, DiscordRoute>;
};
export type BridgeConfig = { readonly prefix: readonly string[]; readonly sources: readonly Source[] };

export const object = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value)) : undefined;

export const kindToken = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(value);

const strings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((part: unknown) => typeof part === "string" && !!part && !/[\x00-\x1f\x7f]/.test(part));

function parseRoutes(raw: unknown): ReadonlyMap<string, DiscordRoute> | undefined {
  if (raw === undefined) return undefined;
  const routes = object(raw);
  if (!routes) throw new Error("bridge source routes must be an object");
  return new Map(Object.entries(routes).map(([kind, value]) => {
    const { to, body, template } = object(value) ?? {};
    const channel = typeof to === "string" ? /^discord:([1-9]\d{16,19})$/.exec(to)?.[1] : undefined;
    if (!channel || kind !== "calendar-soon" || body !== true || template !== "calendar-soon") {
      throw new Error("bridge Discord route requires calendar-soon, a Discord ID, body:true and the calendar-soon template");
    }
    return [kind, { channel }];
  }));
}

export function parseConfig(raw: unknown): BridgeConfig {
  const { prefix, sources } = object(raw) ?? {};
  if (!strings(prefix) || !prefix.includes("{account}") || prefix[0] === "{account}" || !Array.isArray(sources)) {
    throw new Error("bridge config requires a command prefix with a separate {account} argument and a sources array");
  }
  const names = new Set<string>();
  return { prefix, sources: sources.map((entry: unknown): Source => {
    const { name, account, files, body, kinds, routes } = object(entry) ?? {};
    if (typeof name !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(name) || names.has(name) ||
        typeof account !== "string" || !/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(account) ||
        !strings(files) || !files.length || !files.every(isAbsolute) || typeof body !== "boolean" ||
        (kinds !== undefined && (!strings(kinds) || !kinds.every(kindToken)))) {
      throw new Error("bridge source requires a unique name, account, absolute file paths, boolean body, and optional kinds array");
    }
    names.add(name);
    return { name, account, files: [...new Set(files)], body, kinds, routes: parseRoutes(routes) };
  }) };
}
