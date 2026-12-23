import { CardError } from "./store.ts";

/** A request Discord refused (status, and its JSON error code if it sent one) or that never got an answer (no status). */
export class DiscordError extends CardError {
  constructor(readonly status?: number, readonly code?: unknown) {
    super(status === undefined ? "Discord request failed" : `Discord request failed (HTTP ${status})`);
  }
}

export async function discordRequest(path: string, request: {
  readonly body?: object;
  readonly method?: "PATCH";
  readonly authenticated: boolean;
  readonly onStatus?: (status: number) => void;
}): Promise<Response> {
  const headers = new Headers({ "Content-Type": "application/json" });
  if (request.authenticated) {
    const token = process.env.DORI_DISCORD_TOKEN?.trim();
    if (!token) throw new CardError("set DORI_DISCORD_TOKEN");
    headers.set("Authorization", `Bot ${token}`);
  }
  let response: Response;
  try {
    response = await fetch(`https://discord.com/api/v10${path}`, {
      method: request.method ?? (request.body ? "POST" : "GET"), headers, body: JSON.stringify(request.body), redirect: "error",
      signal: AbortSignal.timeout(request.authenticated ? 10_000 : 2_500),
    });
  } catch {
    // Fetch errors can contain the interaction URL, including its credential.
    throw new DiscordError();
  }
  request.onStatus?.(response.status);
  if (!response.ok) {
    const body: unknown = await response.json().catch(() => undefined);
    throw new DiscordError(response.status, body && typeof body === "object" && "code" in body ? body.code : undefined);
  }
  return response;
}
