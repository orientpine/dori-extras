import type { Interaction } from "../cards/index.ts";
import type { Channel, DiscordMessage } from "./message.ts";
import { isId } from "./state.ts";

const URL = "wss://gateway.discord.gg/?v=10&encoding=json";
const INTENTS = 1 | (1 << 9) | (1 << 12) | (1 << 15);
const FATAL = new Set([4004, 4010, 4011, 4012, 4013, 4014]);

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
};

export async function runGateway(options: GatewayOptions): Promise<void> {
  let delay = 1000;
  while (!options.signal.aborted) {
    const result = await connect(options);
    if (FATAL.has(result.code)) throw new Error(`Discord gateway closed (${result.code})`);
    if (options.signal.aborted) return;
    if (result.ready) delay = 1000;
    await new Promise<void>(resolve => {
      const done = () => {
        clearTimeout(timer);
        options.signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, delay);
      options.signal.addEventListener("abort", done, { once: true });
    });
    delay = Math.min(delay * 2, 10_000);
  }
}

function connect(options: GatewayOptions): Promise<{ code: number; ready: boolean }> {
  return new Promise((resolve, reject) => {
    const socket: Socket = (options.open ?? (url => new WebSocket(url)))(URL);
    let seq: number | null = null;
    let acked = true;
    let ready = false;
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
      resolve({ code: event instanceof CloseEvent ? event.code : 1006, ready });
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
              ready = true;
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
