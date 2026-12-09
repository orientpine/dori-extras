import { CardError } from "./store.ts";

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
    throw new CardError("Discord request failed");
  }
  request.onStatus?.(response.status);
  if (!response.ok) throw new CardError(`Discord request failed (HTTP ${response.status})`);
  return response;
}
