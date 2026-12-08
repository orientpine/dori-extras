const API = "https://discord.com/api/v10";

export class DiscordHttpError extends Error {
  constructor(readonly status: number, method: string) {
    super(`Discord ${method} failed (${status})`);
  }
}

export class ShadowWrite extends Error {
  constructor() {
    super("Discord write blocked in shadow mode");
  }
}

export class DiscordRest {
  constructor(
    private readonly config: { readonly token: string; readonly shadow: boolean },
    private readonly transport: typeof fetch = fetch,
  ) {}

  async request(method: string, path: `/${string}`, body?: unknown): Promise<Response> {
    if (this.config.shadow && method !== "GET") throw new ShadowWrite();
    if (!this.config.token) throw new Error("Discord metadata lookup requires DORI_DISCORD_TOKEN");
    for (let attempt = 0; ; attempt++) {
      const response = await this.transport(`${API}${path}`, {
        method,
        headers: {
          Authorization: `Bot ${this.config.token}`,
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(30_000),
      });
      if (response.ok) return response;
      // Retry explicit rate limits only. Do not repeat a write with an ambiguous outcome.
      if (response.status === 429 && attempt < 3) {
        const limit: { retry_after?: number } = await response.json();
        if (typeof limit.retry_after === "number" && limit.retry_after > 0 && limit.retry_after <= 60) {
          await Bun.sleep(Math.ceil(limit.retry_after * 1000));
          continue;
        }
      }
      throw new DiscordHttpError(response.status, method);
    }
  }

  async get<T>(path: `/${string}`): Promise<T> {
    return (await this.request("GET", path)).json();
  }

  // Never forward the bot's authorization to an attachment host.
  async download(url: string): Promise<Response> {
    const target = new URL(url);
    if (target.protocol !== "https:" || target.port || target.username || target.password ||
        !["cdn.discordapp.com", "media.discordapp.net"].includes(target.hostname))
      throw new Error("Unexpected Discord attachment origin");
    const response = await this.transport(target, {
      method: "GET", redirect: "error", signal: AbortSignal.timeout(60_000),
    });
    if (!response.ok) throw new DiscordHttpError(response.status, "GET");
    return response;
  }
}
