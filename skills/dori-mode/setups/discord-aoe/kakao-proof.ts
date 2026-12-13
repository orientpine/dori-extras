// Process-local attestations only: the agent can write the inbox, so it is never a proof source.
export type KakaoProofRow = {
  readonly channel_id: string;
  readonly id: string;
  readonly author_id: string;
  readonly author_kind: "owner" | "member";
  readonly sent_at: number;
  readonly content: string;
  // The watcher's DORI_KAKAO_MENTION match: someone called this Dori by name (kakao.reply's standing-room evidence).
  readonly mentions_self?: boolean;
};
export type KakaoProofReply =
  | { readonly found: false; readonly error?: string }
  | { readonly found: true; readonly chat: string; readonly log: string; readonly author_id: string;
      readonly author_kind: "owner" | "member"; readonly sent_at: number; readonly quoted: boolean;
      readonly mentions_self: boolean };
export const KAKAO_PROOF_LIMIT = 16384;
const DAY = 86400;

export const normalizeKakaoQuote = (text: string): string =>
  text.replace(/\\([\x21-\x2f\x3a-\x40\x5b-\x60\x7b-\x7e])/g, "$1").replace(/\s+/g, " ").trim();

// Discord quoting: `> ` quotes one line, `>>> ` quotes the rest of the post. Remove one `> ` per line before a `>>> `
// and only the `>>> ` marker itself, so the owner's own `>` characters after it are kept.
const unquoteLines = (text: string): string => text.replace(/^[ \t]*>[ \t]?/gm, "");
export const unquoteRelay = (text: string): string => {
  const block = /^[ \t]*>>>[ \t]?/m.exec(text);
  return block ? unquoteLines(text.slice(0, block.index)) + text.slice(block.index + block[0].length) : unquoteLines(text);
};

const REFERENCE = /kakao:([0-9]{1,20})\/([0-9]{1,20})/g;
const REFERENCE_LINE = /^[ \t]*-#[ \t]*카톡 근거[ \t]+kakao:[0-9]{1,20}\/[0-9]{1,20}\s*$/;

// A relay attests only when, apart from its `-# 카톡 근거 kakao:<chat>/<log>` lines, it is exactly the cited messages in
// the order cited: a short owner message with words of the relaying Dori added around it must not pass.
export function relayIsOwnerText(text: string, reference: string, rows: ReadonlyMap<string, KakaoProofRow>): boolean {
  const cited = [...new Set([...text.matchAll(REFERENCE)].map((match) => `${match[1]}/${match[2]}`))];
  if (!cited.includes(reference)) return false;
  const contents: string[] = [];
  for (const key of cited) {
    const row = rows.get(key);
    if (!row) return false;
    contents.push(row.content);
  }
  const owner = normalizeKakaoQuote(contents.join("\n"));
  const body = text.split("\n").filter((line) => !REFERENCE_LINE.test(line)).join("\n");
  return owner.length > 0 && normalizeKakaoQuote(unquoteRelay(body)) === owner;
}

// What the sending side can see of that rule before a relay goes out (dori send): a post with a `-# 카톡 근거` line is the
// owner's quoted words (`> ` lines or a `>>> ` block) and bare reference lines only. The relaying Dori's own words -
// whom it is for, a summary, times, a note after the reference - make the watcher answer quoted:false and the gate
// refuse the write (2026-12-02: OkDori's relay 1577522890239377510 with a summary under the quote, YooDori's
// calendar write refused), so they go in a separate post. The watcher still decides whether the quote is the owner's.
// A relay is a post whose own text (before dori send adds a --status prefix or a --ping mention) has a line that starts
// with a citation; a citation inside a sentence or code span explains one and is no relay (review 3 of #548). What goes
// out is then checked whole, so a prefix in front of a citation-first relay is refused too (review 2 of #548).
// Mentions typed in front of the citation still make it a relay line.
const REFERENCE_MARK = /^[ \t]*(?:<@!?[0-9]+>[ \t]*)*-#[ \t]*카톡 근거[ \t]+kakao:[0-9]/;
export function kakaoRelayProblem(text: string, sent = text): string | undefined {
  // No exception for code blocks: each one tried let a real relay line through (reviews 5 and 6 of #548). A relay shown
  // in a code block is refused too; an example uses inline code or <chat>/<log>.
  if (!text.split("\n").some((line) => REFERENCE_MARK.test(line))) return undefined;
  // The owner's quoted words may name the mark themselves (review 4 of #548), but the gate asks the watcher about every
  // kakao:<chat>/<log> in the post, so a real citation anywhere but a bare reference line fails it - quoted or not
  // (review 5 of #548).
  let block = false;
  let quoted = 0;
  for (const line of sent.split("\n")) {
    if (REFERENCE_LINE.test(line) || line.trim() === "") continue;
    const quote = /^[ \t]*>/.test(line);
    const marked = /-#[ \t]*카톡 근거/.test(line);
    if (/kakao:[0-9]{1,20}\/[0-9]{1,20}/.test(line)) return !quote && marked ? "a 카톡 근거 line carries more than kakao:<chat>/<log>" : "a citation outside its own 카톡 근거 line";
    if (!quote && !block) return marked ? "a 카톡 근거 line carries more than kakao:<chat>/<log>" : "words outside the owner's quote";
    block ||= /^[ \t]*>>>/.test(line);
    quoted += 1;
  }
  return quoted === 0 ? "no quoted owner words" : undefined;
}

export const lookupKakaoProof = (rows: ReadonlyMap<string, KakaoProofRow>, reference: string): KakaoProofRow | undefined => rows.get(reference);

export function pruneKakaoProof(rows: Map<string, KakaoProofRow>, now: number): void {
  for (const [key, value] of rows) {
    if (!Number.isFinite(value.sent_at) || now - value.sent_at > DAY || value.sent_at > now) rows.delete(key);
  }
  while (rows.size > 5000) {
    const first = rows.keys().next();
    if (!first.done) rows.delete(first.value);
  }
}

export function rememberKakaoProof(rows: Map<string, KakaoProofRow>, row: KakaoProofRow, now: number): void {
  rows.delete(`${row.channel_id}/${row.id}`);
  rows.set(`${row.channel_id}/${row.id}`, row);
  pruneKakaoProof(rows, now);
}

export function handleKakaoProofRequest(raw: string, rows: ReadonlyMap<string, KakaoProofRow>): KakaoProofReply {
  if (Buffer.byteLength(raw) > KAKAO_PROOF_LIMIT) return { found: false, error: "too-large" };
  try {
    const request: unknown = JSON.parse(raw);
    if (!request || typeof request !== "object" || !("chat" in request) || !("log" in request) || !("text" in request)
        || typeof request.chat !== "string" || !/^[0-9]{1,20}$/.test(request.chat)
        || typeof request.log !== "string" || !/^[0-9]{1,20}$/.test(request.log) || typeof request.text !== "string") {
      return { found: false, error: "bad-request" };
    }
    const row = lookupKakaoProof(rows, `${request.chat}/${request.log}`);
    if (!row) return { found: false };
    return { found: true, chat: request.chat, log: request.log, author_id: row.author_id,
      author_kind: row.author_kind, sent_at: row.sent_at,
      quoted: relayIsOwnerText(request.text, `${request.chat}/${request.log}`, rows),
      mentions_self: row.mentions_self === true };
  } catch (error) {
    if (error instanceof SyntaxError) return { found: false, error: "bad-request" };
    throw error;
  }
}

// Mutable connection framing; the deadline is total time, not an idle timer a slow sender can reset.
type Connection = { bytes: Buffer; done: boolean; timer: ReturnType<typeof setTimeout> };
const finish = (socket: Bun.Socket<Connection>, reply: KakaoProofReply): void => {
  if (socket.data.done) return;
  socket.data.done = true;
  clearTimeout(socket.data.timer);
  socket.end(`${JSON.stringify(reply)}\n`);
};

// The socket is in Linux's abstract namespace, which native Windows does not have: there the watcher says so once and
// watches without it (the egress gate that asks it runs on Linux only).
export function startKakaoProofSocket(name: string, rows: Map<string, KakaoProofRow>, log: (line: string) => void, platform: string = process.platform): Bun.UnixSocketListener<Connection> | null {
  if (name === "off") return null;
  if (platform === "win32") {
    log("KAKAO_PROOF_OFF win32: no abstract Unix sockets on native Windows");
    return null;
  }
  try {
    const listener = Bun.listen<Connection>({
      unix: `\0${name}`,
      socket: {
        open(socket) {
          socket.data = { bytes: Buffer.alloc(0), done: false,
            timer: setTimeout(() => finish(socket, { found: false, error: "timeout" }), 2000) };
        },
        data(socket, chunk) {
          if (socket.data.done) return;
          const newline = chunk.indexOf(10);
          const part = newline < 0 ? chunk : chunk.subarray(0, newline + 1);
          if (socket.data.bytes.length + part.length > KAKAO_PROOF_LIMIT) {
            finish(socket, { found: false, error: "too-large" });
            return;
          }
          socket.data.bytes = Buffer.concat([socket.data.bytes, part]);
          if (newline >= 0) {
            pruneKakaoProof(rows, Date.now() / 1000);
            finish(socket, handleKakaoProofRequest(socket.data.bytes.toString("utf8"), rows));
          }
        },
        close(socket) { clearTimeout(socket.data.timer); },
        error(socket) { clearTimeout(socket.data.timer); socket.terminate(); },
      },
    });
    log(`KAKAO_PROOF_READY ${name}`);
    return listener;
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    log(`KAKAO_PROOF_OFF ${"code" in error ? String(error.code) : error.name}`);
    return null;
  }
}
