import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { currentTmuxSession } from "./aoe.ts";
import { configPath, envFilePath } from "./config.ts";
import { recordThreadPost } from "./done-flow.ts";
import { ownerSpeechProblem } from "./owner-speech.ts";
import { koreanOwnerProblem, textRefusal, textWarning } from "./owner-text-warning.ts";
import { retiredNameProblem } from "./retired-names.ts";
import { bareThreadName } from "./messenger/discord-thread.ts";
import { statusOf } from "./registry.ts";
import { realClock, run } from "./run.ts";
import { fetchHttp } from "./messenger/http.ts";
import type { DiscordFile } from "./messenger/upload-files.ts";
import { Discord, tokenBotId } from "./messenger/discord.ts";
import { openCardIds, QuestionCards, QuestionStore } from "./messenger/discord-cards.ts";
import { ThreadStatusQueue } from "./messenger/thread-status-queue.ts";
import { transcribe, TranscriptionError } from "./messenger/voice.ts";
import type { Cli } from "./cli-context.ts";
import { die } from "./cli-context.ts";

export const makeDiscordDeps = (cli: Pick<Cli, "deps" | "config">) => {
  const { deps, config } = cli;

  // A post this session made in an open lane's own work thread is recorded on that lane, so its close does not post the same
  // result a second time (done-flow.ts recordThreadPost). Not recording it only means the close posts its summary as before.
  const notePost = async (thread: string, id: string, text: string): Promise<void> => {
    const here = await currentTmuxSession(run).catch(() => "");
    await recordThreadPost(deps.registry, here, thread, id, text, new Date().toISOString()).catch((e: unknown) => console.error(`THREAD_POST_NOT_RECORDED discord:${thread} ${id}: ${(e instanceof Error ? e.message : String(e)).slice(0, 160)}`));
  };
  const withFileNames = (text: string, files: readonly DiscordFile[]): string => [text, ...files.map((f) => `[file] ${f.filename}`)].filter(Boolean).join("\n");
  const env = (name: string): string => process.env[name]?.trim() || die(`${name} is not set`);
  const idList = (value: string | undefined): string[] => (value ?? "").split(/[\s,]+/).filter(Boolean);
  const watchMatch = (value: string | undefined): { watchMatch?: RegExp } => {
    const source = value?.trim();
    if (!source) return {};
    try {
      return { watchMatch: new RegExp(source) };
    } catch {
      return die(`DORI_DISCORD_WATCH_MATCH is not a valid regular expression: ${source}`);
    }
  };
  // Discord writes go out only as this Dori's own bot: the token's bot must be discord.botId when that is set, and is never
  // any pair Dori's bot (DORI_DISCORD_PAIR_BOT). An inherited token of another Dori fails here instead of posting as it.
  const discordBotProblem = (token: string): string | undefined => {
    const bot = tokenBotId(token);
    const pairBots = idList(process.env["DORI_DISCORD_PAIR_BOT"]);
    const where = `config ${configPath()}, env file ${envFilePath()}`;
    if (config.discord.botId && bot !== config.discord.botId)
      return `DISCORD_BOT_MISMATCH DORI_DISCORD_TOKEN is bot ${bot ?? "unknown"}, but this Dori is bot ${config.discord.botId} (discord.botId; ${where}). Nothing was sent. An inherited token of another Dori? Unset the DORI_DISCORD_* variables or fix the token.`;
    if (bot && pairBots.includes(bot)) return `DISCORD_BOT_MISMATCH DORI_DISCORD_TOKEN is the pair Dori's bot ${bot} (DORI_DISCORD_PAIR_BOT; ${where}). Nothing was sent.`;
    return undefined;
  };
  const checkedDiscordToken = (token: string): string => {
    const why = discordBotProblem(token);
    return why ? die(why, 2) : token;
  };
  // DORI_DISCORD_API: the REST base for a Dori whose only way out is an egress gate (setups/egress-gate); unset = Discord
  const discordApi = (): string => process.env["DORI_DISCORD_API"]?.trim() || "https://discord.com/api/v10";
  // the gateway socket follows HTTPS_PROXY when one is set, like fetch does
  const gatewaySocket = (): WebSocket => {
    const proxy = process.env["HTTPS_PROXY"]?.trim() || process.env["https_proxy"]?.trim();
    return new WebSocket("wss://gateway.discord.gg/?v=10&encoding=json", proxy ? { proxy } : undefined);
  };
  const ownDiscord = (token: string): Discord => {
    const why = discordBotProblem(token);
    if (why) throw new Error(why);
    const dc: Discord = new Discord(fetchHttp, realClock, token, discordApi(), undefined, async (id, name) => {
      const problem = koreanOwnerProblem(bareThreadName(name, config.discord), config.discord.locale);
      if (problem && await ownerPlace(dc, id)) textWarning(config.watchLog, "thread name", "OWNER_NOT_KOREAN", problem);
    });
    return dc;
  };
  const discordClient = () => ownDiscord(checkedDiscordToken(env("DORI_DISCORD_TOKEN")));
  // A Discord place that is the owner's: DORI_DISCORD_CHANNEL, a thread in it, or a DM (a bot's DM is with the owner). The pair
  // channel is the Doris' own. A place that cannot be looked up counts as his.
  const ownerPlace = async (dc: Discord, id: string): Promise<boolean> => {
    const channel = process.env["DORI_DISCORD_CHANNEL"]?.trim() ?? "";
    if (id === (process.env["DORI_DISCORD_PAIR_CHANNEL"]?.trim() || undefined)) return false;
    if (id === channel) return true;
    const c = await dc.call<{ type?: number; parent_id?: string | null }>("GET", `/channels/${id}`).catch(() => undefined);
    return !c || c.type === 1 || (channel !== "" && c.parent_id === channel);
  };
  // What dori send, thread and ask post for the owner is in the speech this Dori uses with him (owner-speech.ts
  // ownerSpeechProblem), refused before anything is sent; the place is looked up only for a text that fails. Prose with
  // no Hangul is refused too (korean-discord: a warning 2026-11-17..2026-12-01 KST with no false alarm, judged on
  // 2026-12-01 06:31 KST by lane ledger-checks-promote and confirmed by the lead; refused from this merge on). A UTC time without KST is not checked (its warning was removed,
  // owner Q740, 2026-12-04).
  // An attached file's exact name is not prose either (`Dockerfile`, `result final.png` as the whole caption): whole
  // names only, longest first, so `Dockerfile` never eats the start of an attached `Dockerfile.prod`.
  const withoutNames = (text: string, names: readonly string[]): string => [...names].sort((a, b) => b.length - a.length)
    .reduce((t, name) => t.replace(new RegExp(`(?<![\\w.-])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w.-])`, "g"), " "), text);
  const ownerSpeech = async (text: string, what: string, toOwner: () => Promise<boolean>, fileNames: readonly string[] = []): Promise<void> => {
    const problem = ownerSpeechProblem(text, config.discord.locale, config.discord.ownerSpeech);
    const prose = withoutNames(text, fileNames);
    const korean = koreanOwnerProblem(prose, config.discord.locale);
    const retired = retiredNameProblem(prose, config.discord.retiredNames);
    if ((problem || korean || retired) && await toOwner()) {
      if (retired) die(textRefusal(config.watchLog, what, "OLD_DORI_NAME_REFUSED", retired,
        "형에게 가는 글에 이제 안 쓰는 이름이 있어서 보내지 않았어. 화살표 오른쪽 말로 바꿔 다시 보내(인용·코드·링크·경로 안의 이름은 그대로 둬도 돼)"), 2);
      if (korean) die(textRefusal(config.watchLog, what, "OWNER_NOT_KOREAN", korean,
        "형에게 가는 글에 한글 문장이 없어서 보내지 않았어. 한국어로 고쳐 다시 보내(코드·인용·링크·식별자·명령 줄은 한글이 없어도 돼)"), 2);
      if (problem) die(`SPEECH_REFUSED ${what}: ${problem}; nothing was sent`, 2);
    }
  };
  // question cards and their answers; DORI_DISCORD_STATE_DIR keeps them where an existing install already has them
  const cardDir = (): string => process.env["DORI_DISCORD_STATE_DIR"]?.trim() || join(config.stateDir, "discord");
  // every thread status change goes through this queue: coalesced, retried after a 429, decided by the open cards and
  // the lanes still working in the thread
  // working, or sent back to work by an objection (not-done); a lane that claimed done or is paused waits like the thread
  // The lane whose close runs a thread hook (DORI_CLOSING_LANE) is still open in the registry then, but no longer works there.
  const workingLanes = async (t: string): Promise<string[]> =>
    (await deps.registry.open()).filter((l) => l.key !== process.env["DORI_CLOSING_LANE"] && l.thread === `discord:${t}` && (statusOf(l) === "working" || statusOf(l) === "not-done")).map((l) => l.key);
  const threadStatuses = (dc: Discord, log: (line: string) => void = (line) => console.error(line)) => {
    const store = new QuestionStore(cardDir());
    return new ThreadStatusQueue({ dc, words: config.discord, file: join(cardDir(), "thread-status.json"), openCards: (t) => openCardIds(store, t), workingLanes, now: realClock.now, log });
  };
  const questionCards = (dc: Discord, statuses: ThreadStatusQueue = threadStatuses(dc)) => new QuestionCards(dc, new QuestionStore(cardDir()), { channel: env("DORI_DISCORD_CHANNEL"), owner: env("DORI_DISCORD_OWNER"), words: config.discord }, realClock.now, statuses);
  const transcribeUrl = async (url: string, filename: string): Promise<string> => {
    const dir = mkdtempSync(join(tmpdir(), "dori-voice-"));
    try {
      const res = await fetch(url);
      if (!res.ok) throw new TranscriptionError(`voice download failed: ${res.status}`);
      const file = join(dir, filename.replace(/[^\w.-]/g, "_") || "voice");
      await Bun.write(file, await res.arrayBuffer());
      return await transcribe(run, config.hooks.transcribe, file);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  return { notePost, withFileNames, env, idList, watchMatch, discordBotProblem, checkedDiscordToken, discordApi, gatewaySocket, ownDiscord, discordClient, ownerPlace, ownerSpeech, cardDir, workingLanes, threadStatuses, questionCards, transcribeUrl };
};
