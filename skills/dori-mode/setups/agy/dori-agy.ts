#!/usr/bin/env bun
// dori-agy: one bounded call to the Antigravity CLI (agy) in headless (print) mode, stream-json in and out
// (https://antigravity.google/docs/cli/headless). Setup, login and terms: README.md beside this file.
// Runs under the flock taken by the dori-agy wrapper, so calls are serial.
// The prompt comes from a file and goes to agy on stdin: never on argv, never in the log.
// Limits: a per-call time cap, a halt after a ToS-style refusal, and a stop with no retry when Google says the quota is used up.
// There is no count cap: Google's own 5-hour and weekly quota is the limit (owner, 2026-12-08, Q757).
// --data says whose material the prompt is; personal and company material is refused until the owner decides the
// Interactions training setting (terms 5) and a person creates $STATE/PRIVATE_OK.
// No --dangerously-skip-permissions: actions that need approval are soft-denied by agy itself.
// With no agy installed it prints DORI_AGY_NOT_INSTALLED and how to set it up, sends nothing and exits 3.
// First used on ZzangDori's account (2026-11-26 to 2026-12-08), moved into the fork unchanged apart from finding agy.
// `dori-agy image` asks agy's built-in image subagent (Nano Banana 3 on a personal account) for pictures instead of
// text, under the same lock, stops and --data rules, and moves the files it made into --out (README.md, "Images").
import { parseArgs } from "node:util";
import { appendFileSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";

const env = process.env;
// where agy is: DORI_AGY_BIN, else the official installer's place (curl -fsSL https://antigravity.google/cli | bash puts it
// in ~/.local/bin), else the place ZzangDori's first install used, else agy on PATH
const findAgy = (): string | undefined => {
  if (env["DORI_AGY_BIN"]) return existsSync(env["DORI_AGY_BIN"]) ? env["DORI_AGY_BIN"] : undefined;
  return [join(homedir(), ".local/bin/agy"), join(homedir(), ".local/share/antigravity-cli/bin/agy")].find((p) => existsSync(p)) ?? Bun.which("agy") ?? undefined;
};
const STATE = env["DORI_AGY_STATE"] ?? join(homedir(), ".local/state/dori-agy");
const TIMEOUT_MAX = Number(env["DORI_AGY_TIMEOUT_MAX"] ?? 1200);
const EXIT = { ok: 0, usage: 2, missing: 3, halted: 4, timeout: 5, agy: 6, empty: 7, quota: 8, private: 9, context: 11 } as const;
// headless plan mode soft-denies any tool the model asks for and ends the turn with no text (2026-11-26, 82af13ee),
// so by default the prompt opens with this line; --raw sends the prompt file as it is
const GUARD = "도구·파일·명령을 쓰지 말고 계획도 세우지 말고, 아래 부탁에 글로만 바로 답해 줘.\n\n";
// what Google's suspension answers say (11/16 report cases): stop, never retry or switch accounts
const BANNED = /violation of terms of service|TOS_VIOLATION|PERMISSION_DENIED|service has been disabled|account (has been )?(suspended|disabled)/i;
// the account folder beside the login file holds what belongs to the Google account, not to one caller: the lock (taken
// by the wrapper), the suspension and quota stops, and agy's own home. Calls with other state folders share it
const ACCOUNT = join(homedir(), ".gemini/dori-agy");
const HALTED = join(ACCOUNT, "HALTED");
// Google's quota answer (RESOURCE_EXHAUSTED / 429); after one, calls stay refused until `agy usage` shows the quota back
const QUOTA = /RESOURCE_EXHAUSTED|quota|rate.?limit|\b429\b/i;
const QUOTA_STOP = join(ACCOUNT, "QUOTA_STOP");
const PRIVATE_OK = join(STATE, "PRIVATE_OK");
const DATA = ["public", "personal", "company"] as const;
// a last net under a wrong --data public: private/ paths, resident numbers, mobile numbers
const PRIVATE_PATH = /(^|\/)private\/|\.private\./;
const PRIVATE_TEXT = /\b\d{6}-[1-4]\d{6}\b|\b01[016789]-\d{3,4}-\d{4}\b/;

const fail = (code: number, line: string): never => {
  console.error(line);
  process.exit(code);
};

// --task and --weight pick the model for a job from this table (README.md beside this file, "Models by job"; compared on
// 2026-12-09, lanes agy-model-routing and agy-model-routing-v2): the first candidate whose quota group is not stopped
// (and, for Carbon, while enough of the Gemini five-hour quota is left). The last is always from the other quota group,
// so a used-up Gemini quota does not stop the job. --model always wins; with neither, agy uses its saved model as before
const HYDROGEN = "gemini-4-hydrogen-high";
const NEON = "gemini-4-neon-high";
const NEON_XHIGH = "gemini-4-neon-xhigh";
const CARBON = "gemini-4-carbon-high";
const SONNET = "claude-sonnet-5-5-high";
const WEIGHTS = ["light", "normal", "heavy"] as const;
type Weight = (typeof WEIGHTS)[number];
const TASKS = {
  polish: { light: [HYDROGEN, SONNET], normal: [NEON, SONNET], heavy: [NEON, SONNET] },
  review: { light: [HYDROGEN, SONNET], normal: [NEON, SONNET], heavy: [NEON, SONNET] },
  summarize: { light: [HYDROGEN, SONNET], normal: [NEON, SONNET], heavy: [NEON, SONNET] },
  translate: { light: [HYDROGEN, SONNET], normal: [NEON, SONNET], heavy: [NEON, SONNET] },
  research: { light: [HYDROGEN, SONNET], normal: [NEON, SONNET], heavy: [NEON, SONNET] },
  design: { light: [NEON, SONNET], normal: [NEON_XHIGH, SONNET], heavy: [CARBON, NEON_XHIGH, SONNET] },
  debug: { light: [NEON, SONNET], normal: [NEON_XHIGH, SONNET], heavy: [CARBON, NEON_XHIGH, SONNET] },
} as const satisfies Record<string, Record<Weight, readonly string[]>>;
type Task = keyof typeof TASKS;
// with no --weight a prompt of at most LIGHT_MAX characters is light, anything longer normal; heavy (Carbon) is only asked for
const LIGHT_MAX = 600;
// a Carbon call took about five points of the shared Gemini five-hour quota where Neon took one, so it goes out only while
// at least this much of that quota is left; under it, or when agy usage does not read, the job goes to the next candidate
const CARBON_FLOOR = Number(env["DORI_AGY_CARBON_FLOOR"]?.trim() || 40);

// the aspect ratios agy's generate_image takes as AspectRatio
const ASPECTS = ["1:1", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "21:9"];
const IMAGE = process.argv[2] === "image";
const USAGE = `usage: dori-agy -f <prompt file> --data public|personal|company [--task ${Object.keys(TASKS).join("|")}] [--weight ${WEIGHTS.join("|")}] [--model <slug>] [--conversation <id>] [--timeout <s>] [--raw]
       dori-agy image -f <prompt file> --out <folder> --data public|personal|company [--aspect ${ASPECTS.join("|")}] [--transparent] [--ref <image>]... [--model <slug>] [--timeout <s>]`;
const TEXT_ONLY = ["task", "weight", "conversation", "raw"] as const;
const IMAGE_ONLY = ["out", "aspect", "transparent", "ref"] as const;
const opts = (() => {
  try {
    return parseArgs({ args: process.argv.slice(IMAGE ? 3 : 2), options: { file: { type: "string", short: "f" }, data: { type: "string" }, task: { type: "string" }, weight: { type: "string" }, conversation: { type: "string" }, model: { type: "string" }, timeout: { type: "string" }, raw: { type: "boolean" },
      out: { type: "string" }, aspect: { type: "string" }, transparent: { type: "boolean" }, ref: { type: "string", multiple: true } }, strict: true }).values;
  } catch (e) {
    return fail(EXIT.usage, `DORI_AGY_USAGE ${(e as Error).message}\n${USAGE}`);
  }
})();
for (const o of IMAGE ? TEXT_ONLY : IMAGE_ONLY) if (opts[o] !== undefined) fail(EXIT.usage, `DORI_AGY_USAGE --${o} ${IMAGE ? "is not for dori-agy image" : "is only for dori-agy image"}\n${USAGE}`);
if (!opts.file) fail(EXIT.usage, `DORI_AGY_USAGE -f <prompt file> is required\n${USAGE}`);
if (IMAGE && !opts.out) fail(EXIT.usage, `DORI_AGY_USAGE dori-agy image needs --out <folder>\n${USAGE}`);
if (opts.aspect !== undefined && !ASPECTS.includes(opts.aspect)) fail(EXIT.usage, `DORI_AGY_USAGE --aspect must be one of ${ASPECTS.join("|")}\n${USAGE}`);
if (!DATA.includes(opts.data as (typeof DATA)[number])) fail(EXIT.usage, `DORI_AGY_USAGE --data must be one of ${DATA.join("|")}: public = public documents, our own code and test text; personal = the owner's, his wife's or anyone else's personal material; company = company material\n${USAGE}`);
if (opts.task !== undefined && !Object.hasOwn(TASKS, opts.task)) fail(EXIT.usage, `DORI_AGY_USAGE --task must be one of ${Object.keys(TASKS).join("|")}\n${USAGE}`);
if (opts.weight !== undefined && !WEIGHTS.includes(opts.weight as Weight)) fail(EXIT.usage, `DORI_AGY_USAGE --weight must be one of ${WEIGHTS.join("|")}\n${USAGE}`);
if (opts.weight !== undefined && opts.task === undefined) fail(EXIT.usage, `DORI_AGY_USAGE --weight needs --task\n${USAGE}`);
const BIN = findAgy() ?? fail(EXIT.missing, `DORI_AGY_NOT_INSTALLED no agy here (${env["DORI_AGY_BIN"] ? `DORI_AGY_BIN=${env["DORI_AGY_BIN"]} does not exist` : "not in ~/.local/bin nor on PATH"}): nothing was sent. To connect Antigravity, install it (curl -fsSL https://antigravity.google/cli | bash), log in once with AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy, as skills/dori-mode/setups/agy/README.md says; otherwise go on without agy`);
mkdirSync(STATE, { recursive: true, mode: 0o700 });
mkdirSync(ACCOUNT, { recursive: true, mode: 0o700 });
// a stop an older dori-agy kept in the state folder moves to the account; one that cannot move still counts there
for (const stop of [HALTED, QUOTA_STOP]) {
  const old = join(STATE, basename(stop));
  if (!existsSync(old) || existsSync(stop)) continue;
  try {
    renameSync(old, stop);
  } catch {
    fail(EXIT.halted, `DORI_AGY_HALTED a stop of an older dori-agy is at ${old} and could not move to ${stop}; a person moves it; nothing was sent`);
  }
}
if (existsSync(join(STATE, "HALTED"))) fail(EXIT.halted, `DORI_AGY_HALTED ${join(STATE, "HALTED")} is there; a person must check the account and remove it`);
if (existsSync(HALTED)) fail(EXIT.halted, `DORI_AGY_HALTED an earlier call got a suspension-style refusal (${readFileSync(HALTED, "utf8").trim()}); a person must check the account and remove ${HALTED}`);

const prompt = (() => {
  try {
    return readFileSync(opts.file!, "utf8");
  } catch (e) {
    return fail(EXIT.usage, `DORI_AGY_USAGE cannot read the prompt file ${opts.file} (${(e as NodeJS.ErrnoException).code ?? "unreadable"})\n${USAGE}`);
  }
})();
if (!prompt.trim()) fail(EXIT.usage, "DORI_AGY_USAGE the prompt file is empty");
// what a picture file is, from its first bytes: the format, the pixel size and whether it can be transparent
type Picture = { format: "png" | "jpeg" | "webp"; width: number; height: number; alpha: boolean };
const picture = (b: Buffer): Picture | undefined => {
  if (b.length > 33 && b.readUInt32BE(0) === 0x89504e47 && b.readUInt32BE(4) === 0x0d0a1a0a) {
    // colour types 4 and 6 carry alpha; any other gets it only from a tRNS chunk before the image data
    let trns = false;
    for (let at = 8; at + 8 <= b.length; at += 12 + b.readUInt32BE(at)) {
      const type = b.toString("latin1", at + 4, at + 8);
      if (type === "tRNS") trns = true;
      if (type === "IDAT") break;
    }
    return { format: "png", width: b.readUInt32BE(16), height: b.readUInt32BE(20), alpha: b[25] === 4 || b[25] === 6 || trns };
  }
  if (b[0] === 0xff && b[1] === 0xd8) {
    // the frame header (SOF0 to SOF15 but DHT, JPG and DAC) holds the size; JPEG has no alpha
    for (let at = 2; at + 9 < b.length && b[at] === 0xff; at += 2 + b.readUInt16BE(at + 2)) {
      const m = b[at + 1]!;
      if (m >= 0xc0 && m <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(m)) return { format: "jpeg", width: b.readUInt16BE(at + 7), height: b.readUInt16BE(at + 5), alpha: false };
    }
    return undefined;
  }
  if (b.length > 30 && b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP") {
    const chunk = b.toString("latin1", 12, 16);
    if (chunk === "VP8X") return { format: "webp", width: b.readUIntLE(24, 3) + 1, height: b.readUIntLE(27, 3) + 1, alpha: (b[20]! & 0x10) !== 0 };
    if (chunk === "VP8L") { const v = b.readUInt32LE(21); return { format: "webp", width: (v & 0x3fff) + 1, height: ((v >> 14) & 0x3fff) + 1, alpha: ((v >> 28) & 1) === 1 }; }
    if (chunk === "VP8 ") return { format: "webp", width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff, alpha: false };
  }
  return undefined;
};
const refs = opts.ref ?? [];
for (const r of refs) {
  const head = (() => {
    try {
      return readFileSync(r).subarray(0, 65536);
    } catch (e) {
      return fail(EXIT.usage, `DORI_AGY_USAGE cannot read the reference image ${r} (${(e as NodeJS.ErrnoException).code ?? "unreadable"})`);
    }
  })();
  if (!picture(head)) fail(EXIT.usage, `DORI_AGY_USAGE the reference ${r} is not a PNG, JPEG or WebP picture`);
}
if (!existsSync(PRIVATE_OK)) {
  // the path as given, from the working folder, and through any link: a prompt or reference inside private/ is refused however it is named
  const inPrivate = (f: string): boolean => [f, resolve(f), realpathSync(f)].some((p) => PRIVATE_PATH.test(p));
  const why = opts.data !== "public" ? `--data ${opts.data}` : inPrivate(opts.file!) ? "the prompt file is under private/ or named *.private.*" : refs.some(inPrivate) ? "a reference image is under private/ or named *.private.*" : PRIVATE_TEXT.test(prompt) ? "the prompt holds a resident or mobile number" : "";
  if (why) fail(EXIT.private, `DORI_AGY_PRIVATE ${why}: personal and company material does not go to agy until the owner decides the training-use setting (terms 5); nothing was sent`);
}
const timeoutS = Math.min(opts.timeout ? Number(opts.timeout) : TIMEOUT_MAX, TIMEOUT_MAX);
if (!(timeoutS > 0)) fail(EXIT.usage, `DORI_AGY_USAGE --timeout must be a positive number of seconds (at most ${TIMEOUT_MAX})`);

const day = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul" }).format(new Date());
// agy reads files in its workspace even in plan mode, so it always works in this empty folder of the tool's own
// where it really is: through a linked state folder agy would find the rules of the repository it sits in.
// An image call gets a fresh folder of its own, holding only copies of its references, removed when the call ends
const workDir = IMAGE ? join(STATE, "image-work", crypto.randomUUID()) : join(STATE, "work");
mkdirSync(workDir, { recursive: true, mode: 0o700 });
const cwd = realpathSync(workDir);
if (IMAGE) process.on("exit", () => rmSync(cwd, { recursive: true, force: true }));
const refNames = refs.map((r, i) => `ref-${i + 1}${extname(r).toLowerCase()}`);
refs.forEach((r, i) => copyFileSync(r, join(cwd, refNames[i]!)));
// agy reads its settings, rules, skills, custom agents, hooks, plugins and MCP servers from ~/.gemini
// (https://antigravity.google/docs/customization-discovery), and saved settings outrank plan mode. So it runs with a home of
// its own, where nothing of the user's is but a link to the login token file: agy keeps its own built-ins there and finds
// none of the user's customizations. The token is never read or copied here; one agy rewrites (a new file renamed over
// the link) is renamed back over the user's file, and the link is set again. The home, ~/.gemini/dori-agy/home, sits
// beside the login file, so the rename never crosses filesystems, and the account lock guards every touch of its link;
// any failure there ends the call with kind=login
const AGY_HOME = join(ACCOUNT, "home");
const TOKEN = ".gemini/antigravity-cli/antigravity-oauth-token";
const userToken = join(homedir(), TOKEN);
const homeToken = join(AGY_HOME, TOKEN);
const loginFailed = (e: unknown): never => fail(EXIT.agy, `DORI_AGY_ERROR kind=login: the link from agy's home ${homeToken} to the login file ${userToken} could not be set (${(e as NodeJS.ErrnoException).code ?? "error"}); if a file is left at the first path it is agy's refreshed login, and a person moves it over the second; nothing more is sent until then`);
const linkToken = (): void => {
  try {
    mkdirSync(dirname(homeToken), { recursive: true, mode: 0o700 });
    const st = (() => {
      try {
        return lstatSync(homeToken);
      } catch {
        return undefined; // no link yet
      }
    })();
    if (st?.isSymbolicLink() && readlinkSync(homeToken) === userToken) return;
    if (st?.isFile()) {
      mkdirSync(dirname(userToken), { recursive: true, mode: 0o700 });
      renameSync(homeToken, userToken);
    } else if (st) rmSync(homeToken, { recursive: true, force: true });
    symlinkSync(userToken, homeToken);
  } catch (e) {
    loginFailed(e);
  }
};
linkToken();
// only what agy needs from the environment: no tokens or dori settings of this account leak into it
// agy keeps its login in its own file store, not the GNOME keyring, which is locked after every reboot (owner Q729, 2026-12-03)
const childEnv: Record<string, string> = { HOME: AGY_HOME, PATH: "/usr/local/bin:/usr/bin:/bin", LANG: env["LANG"] ?? "C.UTF-8", TERM: "dumb", AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1" };

// agy also puts AGENTS.md, GEMINI.md and the .agents/ folder of its workspace into the prompt: the work folder, and each
// folder above it up to the repository root when it sits in one (agy looks for .git, .hg and .jj). A rule may inline other
// files. They would go out beside a public prompt unchecked, so any of them refuses the call
const AGENT_FILES = ["AGENTS.md", "GEMINI.md", ".agents", ".agent", "_agents", "_agent"];
const workspaceRules = (): string[] => {
  const exists = (p: string): boolean => existsSync(p);
  let root: string | undefined;
  for (let d = cwd; ; d = dirname(d)) {
    if ([".git", ".hg", ".jj"].some((m) => exists(join(d, m)))) root = d;
    if (root || dirname(d) === d) break;
  }
  const found: string[] = [];
  for (let d = cwd; ; d = dirname(d)) {
    found.push(...AGENT_FILES.map((f) => join(d, f)).filter(exists));
    if (!root || d === root || dirname(d) === d) break;
  }
  if (root && exists(join(root, ".gemini/config.json"))) found.push(join(root, ".gemini/config.json"));
  return found;
};
const rules = workspaceRules();
if (rules.length) fail(EXIT.context, `DORI_AGY_CONTEXT ${rules.join(" ")}: agy would put these into the prompt beside it, unchecked; nothing was sent; move them away for dori-agy's calls`);

// QUOTA_STOP names the groups Google said were used up (an older stop with no groups= line: every group). A call asks
// `agy usage` (not a model call) only for its own groups that are stopped: the model's group, or every group with no
// --model, since agy then uses its saved model preference. A group whose quota is back leaves the stop; the others stay
const GROUPS = ["Gemini Models", "Claude and GPT models"];
const groupsOf = (model: string | undefined): string[] => (model ? [/claude|gpt/i.test(model) ? GROUPS[1]! : GROUPS[0]!] : GROUPS);
const readStopped = (): string[] => (existsSync(QUOTA_STOP) ? (/^groups=(.*)$/m.exec(readFileSync(QUOTA_STOP, "utf8"))?.[1]?.split("|").filter(Boolean) ?? GROUPS) : []);
// agy usage (not a model call), asked at most once per call: whether it answered, and its rows of group, limit, percent
// left and reset time
let usageCache: { answered: boolean; rows: string[][] } | undefined;
const readUsage = (): { answered: boolean; rows: string[][] } => (usageCache ??= askUsage());
const askUsage = (): { answered: boolean; rows: string[][] } => {
  const u = Bun.spawnSync([BIN, "usage", "--json"], { cwd, env: childEnv, stdout: "pipe", stderr: "pipe", timeout: 60_000 });
  try {
    const usage = JSON.parse(u.stdout.toString()) as { status?: string; response?: string };
    return { answered: u.exitCode === 0 && usage.status === "SUCCESS", rows: String(usage.response ?? "").split("\n").map((l) => l.split("\t")) };
  } catch {
    return { answered: false, rows: [] }; // unreadable usage keeps a stop and skips Carbon
  }
};
const left = (r: string[]): number => Number.parseFloat(r[2] ?? "");
// the reason a call to this model may not go out, or undefined when it may (lifting the stops of groups whose quota is back)
const quotaBlock = (model: string | undefined): string | undefined => {
  const stopped = readStopped();
  const asked = groupsOf(model).filter((g) => stopped.includes(g));
  if (!asked.length) return undefined;
  const group = asked.join(" / ");
  const usage = readUsage();
  const answered = usage.answered;
  const rows = usage.rows.filter((r) => asked.includes(r[0] ?? ""));
  // the stop lifts only on an answer that reads: agy usage succeeded and every asked group has rows of finite percentages
  const empty = rows.filter((r) => left(r) <= 0);
  const unread = !answered || asked.some((g) => !rows.some((r) => r[0] === g)) || rows.some((r) => !Number.isFinite(left(r)));
  if (unread || empty.length) {
    const reset = empty.map((r) => r[3]).sort().at(-1) ?? "unknown";
    return `DORI_AGY_QUOTA stopped since a quota answer (${readFileSync(QUOTA_STOP, "utf8").split("\n")[0]?.trim()}); ${group} quota ${empty.length ? `is used up until ${reset}` : "could not be read"}; nothing was sent, do not retry`;
  }
  const still = stopped.filter((g) => !asked.includes(g));
  if (still.length) writeFileSync(QUOTA_STOP, `${readFileSync(QUOTA_STOP, "utf8").split("\n")[0]}\ngroups=${still.join("|")}\n`, { mode: 0o600 });
  else rmSync(QUOTA_STOP);
  return undefined;
};
// Carbon only while the Gemini five-hour quota has CARBON_FLOOR percent left (README.md, "Models by job")
const carbonBlock = (model: string | undefined): string | undefined => {
  if (model !== CARBON) return undefined;
  const usage = readUsage();
  const five = usage.rows.find((r) => r[0] === GROUPS[0] && /five hour/i.test(r[1] ?? ""));
  const pct = five ? left(five) : Number.NaN;
  if (usage.answered && pct >= CARBON_FLOOR) return undefined;
  return `DORI_AGY_SKIP ${CARBON}: Gemini five-hour quota ${usage.answered && Number.isFinite(pct) ? `has ${pct}% left, under ${CARBON_FLOOR}%` : "could not be read"}`;
};
const task = opts.task as Task | undefined;
// the weight is the table's: with --model it picks nothing and is not recorded
const weight: Weight | undefined = opts.model ? undefined : task && ((opts.weight as Weight | undefined) ?? ([...prompt].length <= LIGHT_MAX ? "light" : "normal"));
const candidates: readonly (string | undefined)[] = opts.model ? [opts.model] : task && weight ? TASKS[task][weight] : [undefined];
// the floor is the table's: a Carbon named with --model goes out like any other --model
const tableCarbon = !opts.model && candidates.includes(CARBON);
if (tableCarbon && !(CARBON_FLOOR >= 0 && CARBON_FLOOR <= 100)) fail(EXIT.usage, `DORI_AGY_USAGE DORI_AGY_CARBON_FLOOR must be a percentage from 0 to 100, not ${env["DORI_AGY_CARBON_FLOOR"]}`);
// the first candidate whose quota is not stopped (nor Carbon under its floor); when every one is, the refusal names each
// of them, and a later candidate that goes says on stderr why the ones before it were passed over
const blocks: string[] = [];
const model = candidates.find((c) => {
  const block = quotaBlock(c) ?? (tableCarbon ? carbonBlock(c) : undefined);
  if (block) blocks.push(block);
  return !block;
});
if (blocks.length === candidates.length) fail(EXIT.quota, blocks.join("\n"));
// DORI_AGY_QUOTA stays the tag of a refused call (exit 8); a candidate passed over on the way to one that goes is a skip
for (const [i, b] of blocks.entries()) console.error(b.startsWith("DORI_AGY_SKIP") ? b : `DORI_AGY_SKIP ${candidates[i]}: its quota group is stopped and agy usage still shows it used up`);

// an image call may only make pictures: accept-edits lets agy run its image subagent (plan mode soft-denies it), these
// deny rules (for this session only, never saved) refuse every command, web page, download and MCP tool, and any other
// ask, such as a file outside the work folder, is denied in headless mode
const IMAGE_SETTINGS = { toolPermission: "request-review", permissions: { deny: ["command(*)", "read_url(*)", "execute_url(*)", "download_url(*)", "mcp(*)"] } };
const modeArgs = IMAGE ? ["--mode", "accept-edits", "--sandbox", "--disable-slash-commands", "--settings", JSON.stringify(IMAGE_SETTINGS)] : ["--mode", "plan", "--sandbox"];
const argv = [BIN, "--input-format", "stream-json", "--output-format", "stream-json", ...modeArgs,
  ...(opts.conversation ? ["--conversation", opts.conversation] : []), ...(model ? ["--model", model] : [])];
const IMAGE_GUARD = "generate_image 도구로 아래 그림만 만들어 줘. 명령 실행, 웹 열기, 파일 만들기·고치기는 하지 말고, 그림은 도구가 저장하는 곳에 그대로 둬. 끝나면 만든 그림 이름만 말해 줘.\n";
const imageAsk = (): string => IMAGE_GUARD + [opts.aspect && `비율(AspectRatio): ${opts.aspect}`, opts.transparent && "배경: 완전히 투명하게 (알파 채널이 있는 PNG, 체크무늬나 흰 바탕 없이)",
  refNames.length && `참고 이미지(작업 폴더): ${refNames.join(", ")}`].filter(Boolean).map((l) => `${l}\n`).join("") + "\n" + prompt;
const started = Date.now();
// setsid makes agy the leader of its own process group, so a timeout kills everything it started
// agy also gets the account lock (fd 9, which the wrapper took): a supervisor killed outright leaves the lock with agy
// until agy ends, so no other call shares its home meanwhile
const proc = Bun.spawn(["setsid", ...argv], { cwd, env: childEnv, stdio: ["pipe", "pipe", "pipe", "ignore", "ignore", "ignore", "ignore", "ignore", "ignore", "inherit"] });
const killAgy = (): void => {
  try { process.kill(-proc.pid, "SIGKILL"); } catch { /* the group already ended */ }
};
// agy is in its own session, out of reach of a signal to this one: a supervisor that is stopped takes agy's group with it
for (const [sig, n] of [["SIGINT", 2], ["SIGTERM", 15], ["SIGHUP", 1]] as const)
  process.on(sig, () => {
    killAgy();
    void proc.exited.then(() => {
      linkToken();
      process.exit(128 + n);
    });
  });
let timedOut = false;
const timer = setTimeout(() => {
  timedOut = true;
  killAgy();
}, timeoutS * 1000);
proc.stdin.write(JSON.stringify({ event: "user", message: { content: IMAGE ? imageAsk() : opts.raw ? prompt : GUARD + prompt } }) + "\n");
await proc.stdin.end();
const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
clearTimeout(timer);

type Result = { conversation_id?: string; status?: string; response?: string; error?: string; usage?: { total_tokens?: number } };
let result: Result | undefined;
for (const line of out.split("\n")) {
  if (!line.trim()) continue;
  try {
    const ev = JSON.parse(line) as { event?: string; result?: Result };
    if (ev.event === "result") result = ev.result;
  } catch { /* a non-JSON line is a diagnostic, not the answer */ }
}
const seconds = Math.round((Date.now() - started) / 100) / 10;
const status = timedOut ? "TIMEOUT" : result?.status ?? "NO_RESULT";
// generate_image saves into the artifact folder of a conversation in agy's home (brain/<id>/): the main one's, or its
// image subagent's; the work folder is looked at too, for a picture agy wrote there itself. References are not results
const BRAIN = join(AGY_HOME, ".gemini/antigravity-cli/brain");
const ID = /^[\w-]+$/;
const listed = (dir: string): string[] => {
  try {
    return readdirSync(dir);
  } catch {
    return []; // no such folder: nothing there
  }
};
const made = (conv: string): string[] => {
  const subs = ID.test(conv) ? listed(join(BRAIN, conv, ".system_generated/subagents")).map((f) => basename(f, ".json")) : [];
  const dirs = [cwd, ...[conv, ...subs].filter((c) => ID.test(c)).map((c) => join(BRAIN, c))];
  return dirs.flatMap((d) => listed(d).filter((f) => !(d === cwd && refNames.includes(f))).map((f) => join(d, f)))
    .filter((p) => statSync(p).isFile() && picture(readFileSync(p).subarray(0, 65536)));
};
const images = IMAGE && status === "SUCCESS" ? made(result?.conversation_id ?? "") : [];
// with no picture, the image subagent's failure is only in agy's answer: a used-up quota, or no capacity for the model
const noImage = IMAGE && status === "SUCCESS" && !images.length ? result?.response ?? "" : "";
const banned = !timedOut && status !== "SUCCESS" && BANNED.test(`${result?.error ?? ""}\n${err}`);
const quota = !timedOut && !banned && ((status !== "SUCCESS" && QUOTA.test(`${result?.error ?? ""}\n${err}`)) || /RESOURCE_EXHAUSTED|\b429\b/.test(noImage));
// metadata only: never the prompt, the answer, or agy's error text (it may quote the prompt)
const record = { at: new Date().toISOString(), day, conversation_id: result?.conversation_id ?? "", status, banned, quota, agy_exit: code, seconds, data: opts.data, task: opts.task ?? null, weight: weight ?? null, model: model ?? null,
  prompt_bytes: Buffer.byteLength(prompt), raw: !!opts.raw, response_bytes: Buffer.byteLength(result?.response ?? ""), total_tokens: result?.usage?.total_tokens ?? null,
  ...(IMAGE ? { image: true, images: images.length, aspect: opts.aspect ?? null, transparent: !!opts.transparent, refs: refs.length } : {}) };
// the stops first, then the login, then the record: a full disk or a failed rename never loses a stop or the answer
const written = (path: string, text: string): string => {
  try {
    writeFileSync(path, text, { mode: 0o600 });
    return "";
  } catch (e) {
    return ` (the stop could not be written at ${path}: ${(e as NodeJS.ErrnoException).code ?? "error"}; stop using agy until a person checks)`;
  }
};
const stopNote = banned ? written(HALTED, `${record.at} status=${status} agy_exit=${code}\n`) : quota ? written(QUOTA_STOP, `${record.at} status=${status} agy_exit=${code}\ngroups=${[...new Set([...readStopped(), ...groupsOf(model)])].join("|")}\n`) : "";
linkToken();
try {
  appendFileSync(join(STATE, "calls.jsonl"), JSON.stringify(record) + "\n", { mode: 0o600 });
} catch (e) {
  console.error(`DORI_AGY_RECORD_FAILED ${join(STATE, "calls.jsonl")}: ${(e as NodeJS.ErrnoException).code ?? "error"}`);
}
const tail = `conversation=${record.conversation_id || "-"} seconds=${seconds} tokens=${record.total_tokens ?? "-"}${weight ? ` weight=${weight}` : ""} model=${model ?? "default"}`;

if (timedOut) fail(EXIT.timeout, `DORI_AGY_TIMEOUT killed after ${timeoutS}s; ${tail}`);
if (banned) fail(EXIT.halted, `DORI_AGY_HALTED agy answered with a suspension-style refusal; every later call is refused until a person removes ${HALTED}${stopNote}; ${tail}`);
if (quota) fail(EXIT.quota, `DORI_AGY_QUOTA Google answered that the quota is used up; do not retry, tell the lead in one line; later calls are refused until agy usage shows the quota back${stopNote}; ${tail}`);
// agy's error text may quote the prompt or the answer, so only its kind is printed
const agyError = `${result?.error ?? ""}\n${err}`;
const kind = /not logged in|authenticat|\b401\b/i.test(agyError) ? "auth" : /network|ECONN|unavailable|\b503\b|deadline/i.test(agyError) ? "network" : "other";
if (status !== "SUCCESS") fail(EXIT.agy, `DORI_AGY_ERROR status=${status} agy_exit=${code} kind=${kind}${kind === "auth" ? " (log in again: AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy, setups/agy/README.md)" : ""}; ${tail}`);
if (IMAGE) {
  if (/\b503\b|no capacity|UNAVAILABLE/i.test(noImage)) fail(EXIT.agy, `DORI_AGY_ERROR kind=capacity: Google had no capacity for the image model; try again later, once; ${tail}`);
  if (!images.length) fail(EXIT.empty, `DORI_AGY_EMPTY no picture was made; ${tail}`);
  // each picture is moved, never over a file already in --out: a taken name gets -2, -3 and so on
  const place = (src: string): string => {
    const ext = extname(src);
    for (let n = 1; ; n++) {
      const dst = join(opts.out!, n === 1 ? basename(src) : `${basename(src, ext)}-${n}${ext}`);
      try {
        copyFileSync(src, dst, constants.COPYFILE_EXCL);
        rmSync(src);
        return dst;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      }
    }
  };
  for (const src of images) {
    const dst = (() => {
      try {
        mkdirSync(opts.out!, { recursive: true });
        return place(src);
      } catch (e) {
        return fail(EXIT.agy, `DORI_AGY_ERROR kind=out: a picture could not go into ${opts.out} (${(e as NodeJS.ErrnoException).code ?? "error"}); it is still at ${src}; ${tail}`);
      }
    })();
    const bytes = readFileSync(dst);
    const p = picture(bytes)!;
    console.log(`DORI_AGY_IMAGE ${resolve(dst)} sha256=${new Bun.CryptoHasher("sha256").update(bytes).digest("hex")} bytes=${bytes.length} format=${p.format} size=${p.width}x${p.height} alpha=${p.alpha ? "yes" : "no"}`);
    if (opts.transparent && !p.alpha) console.error(`DORI_AGY_NO_ALPHA ${resolve(dst)}: --transparent was asked, but this ${p.format} has no alpha channel`);
  }
  console.error(`DORI_AGY_OK images=${images.length} ${tail}`);
  process.exit(EXIT.ok);
}
// a SUCCESS with no text is not an answer
if (!(result?.response ?? "").trim()) fail(EXIT.empty, `DORI_AGY_EMPTY ${tail}`);
process.stdout.write(result!.response ?? "");
console.error(`DORI_AGY_OK ${tail}`);
