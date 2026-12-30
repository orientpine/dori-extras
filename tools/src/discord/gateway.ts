import { DiscordReconnect } from "../../../skills/dori-mode/scripts/src/messenger/discord-reconnect.ts";
import type { Interaction } from "../cards/index.ts";
import type { Channel, DiscordMessage } from "./message.ts";
import { isId } from "./state.ts";

const URL = "wss://gateway.discord.gg/?v=10&encoding=json";
const INTENTS = 1 | (1 << 9) | (1 << 12) | (1 << 15);

type Dispatch = { op: 0; s: number } & (
  | { t: "READY"; d: { user: { id: string } } }
  | { t: "GUILD_CREATE"; d: { id: string; threads?: Channel[] } }
  | { t: "THREAD_CREATE" | "THREAD_UPDATE"; d: Channel }
  | { t: "MESSAGE_CREATE"; d: DiscordMessage }
  | { t: "INTERACTION_CREATE"; d: Interaction }
);
type Packet = Dispatch | { op: 10; d: { heartbeat_interval: number } } | { op: 1 | 7 | 9 | 11 };
type Socket = {
  send(data: string): void;
  close(code?: number): void;
  addEventListener(type: "message" | "close", listener: (event: Event) => void): void;
};

type GatewayOptions = {
  readonly token: string;
  readonly signal: AbortSignal;
  readonly open?: (url: string) => Socket;
  readonly dispatch: (event: Dispatch) => void;
  /** Discord refused the connection (bad token, an intent that is off): told once, until a connection works again. */
  readonly refused?: (note: string) => void;
  /** When to connect again; a test passes its own to skip the waits. */
  readonly reconnect?: Pick<DiscordReconnect, "identified" | "ready" | "closed">;
};

export async function runGateway(options: GatewayOptions): Promise<void> {
  const reconnect = options.reconnect ?? new DiscordReconnect(Date.now);
  while (!options.signal.aborted) {
    const code = await connect(options, reconnect);
    if (options.signal.aborted) return;
    const { waitMs, note } = reconnect.closed(code);
    if (note) options.refused?.(note);
    await new Promise<void>(resolve => {
      const done = () => {
        clearTimeout(timer);
        options.signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, waitMs);
      options.signal.addEventListener("abort", done, { once: true });
    });
  }
}

function connect(options: GatewayOptions, reconnect: Pick<DiscordReconnect, "identified" | "ready">): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket: Socket = (options.open ?? (url => new WebSocket(url)))(URL);
    let seq: number | null = null;
    let acked = true;
    let closed = false;
    let beat: ReturnType<typeof setTimeout> | undefined;
    const handshake = setTimeout(() => socket.close(4000), 45_000);
    const send = (op: number, d: unknown) => socket.send(JSON.stringify({ op, d }));
    const heartbeat = () => { acked = false; send(1, seq); };
    const stop = () => socket.close(1000);
    const cleanup = () => {
      closed = true;
      clearTimeout(beat);
      clearTimeout(handshake);
      options.signal.removeEventListener("abort", stop);
    };
    options.signal.addEventListener("abort", stop, { once: true });
    socket.addEventListener("close", event => {
      cleanup();
      resolve(event instanceof CloseEvent ? event.code : 1006);
    });
    socket.addEventListener("message", event => {
      if (closed || !(event instanceof MessageEvent) || typeof event.data !== "string") return;
      try {
        const packet: Packet = JSON.parse(event.data);
        switch (packet.op) {
          case 10: {
            const interval = packet.d.heartbeat_interval;
            if (!Number.isFinite(interval) || interval <= 0 || beat !== undefined) {
              socket.close(4000);
              return;
            }
            const tick = () => {
              if (!acked) return socket.close(4000);
              heartbeat();
              beat = setTimeout(tick, interval);
            };
            beat = setTimeout(tick, Math.random() * interval);
            send(2, {
              token: options.token,
              intents: INTENTS,
              properties: { os: process.platform, browser: "dori-tools", device: "dori-tools" },
            });
            reconnect.identified();
            break;
          }
          case 11: acked = true; break;
          case 1: heartbeat(); break;
          case 7:
          case 9: socket.close(4000); break;
          case 0:
            seq = packet.s;
            if (packet.t === "READY") {
              if (!isId(packet.d.user.id)) throw new Error("Invalid gateway identity");
              clearTimeout(handshake);
              reconnect.ready();
            }
            options.dispatch(packet);
            break;
        }
      } catch {
        cleanup();
        socket.close(4000);
        reject(new Error("Discord gateway packet could not be processed"));
      }
    });
  });
}
