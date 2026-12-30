import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loginArgv, phoneLogin, readAccount } from "../../setups/discord-aoe/kakao-login.ts";
import { holdKakaoLock, kakaoOptions } from "../../setups/discord-aoe/kakao-core.ts";
import { ask, listen } from "../../setups/discord-aoe/kakao-watch.ts";
import { viaEnvFile } from "./fakes.ts";

const SETUP = join(import.meta.dir, "..", "..", "setups", "discord-aoe");
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const scratch = () => { const dir = mkdtempSync(join(tmpdir(), "kakao-cli-")); dirs.push(dir); return dir; };

// The fake agent-messenger is a script Bun runs, started as npm installs a CLI: a symlink-like sh wrapper on Unix, a
// .cmd shim on native Windows (whose script the watcher reads from the shim to find the SDK beside it).
const fakeCli = (dir: string) => {
  const calls = JSON.stringify(join(dir, "calls.log"));
  const script = join(dir, "fake-cli.js");
  writeFileSync(
    script,
    `import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(${calls}, args.join(" ") + "\\n");
if (args[1] === "auth") writeFileSync(${JSON.stringify(join(dir, "seen-password"))}, readFileSync(args[6] ?? ""));
process.exit(3);
`,
  );
  const cli = join(dir, process.platform === "win32" ? "agent-messenger.cmd" : "agent-messenger");
  if (process.platform === "win32") writeFileSync(cli, `@ECHO off\r\nSET dp0=%~dp0\r\n"${process.execPath}" "%dp0%\\fake-cli.js" %*\r\nexit /b %ERRORLEVEL%\r\n`);
  else writeFileSync(cli, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
  chmodSync(cli, 0o755);
  // The SDK beside the CLI script, as in the agent-messenger package: each login and each send is one line.
  const sdk = join(realpathSync(dir), "platforms", "kakaotalk");
  mkdirSync(sdk, { recursive: true });
  writeFileSync(
    join(sdk, "index.js"),
    `import { appendFileSync } from "node:fs";
const log = (line) => appendFileSync(${calls}, line + "\\n");
export const Long = { fromString: (s) => s };
export class KakaoTalkClient {
  async login() {}
  async acquireSession() { log("login"); return {}; }
  onPush() {}
  onSessionEvent() {}
  close() { log("close"); }
  lookupAuthorName() { return null; }
  async getChats() { return []; }
  async getMessagePage() { return { messages: [], complete: true }; }
  async getChat() { return undefined; }
  async executeWithReconnect(run) { return run({ session: {}, loginResult: {} }); }
  async getMessages() { return [{ log_id: "5", author_id: 2, message: "x".repeat(300000), sent_at: 0 }]; }
  async sendAttachment(chat, data, name) { log("file " + chat + " " + name + " " + data.length); return { success: true, status_code: 0, log_id: "8" }; }
  async sendMessage(chat, text) { log("send " + chat + " " + text); return { success: true, status_code: 0, log_id: "7" }; }
}
`,
  );
  return cli;
};
const start = (script: string, args: string[], env: Record<string, string>, cwd: string) =>
  Bun.spawn(["bun", join(SETUP, script), ...args], { cwd, env: viaEnvFile({ PATH: process.env["PATH"] ?? "", HOME: cwd, DORI_ENV_FILE: join(cwd, "none.env"), ...env }), stdout: "pipe", stderr: "pipe" });
const runScript = async (script: string, args: string[], env: Record<string, string>, cwd: string) => {
  const p = start(script, args, env, cwd);
  return Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]).then(([out, err, code]) => ({ out, err, code }));
};
// Reads a watcher's output until a line holds `word`.
const until = async (p: ReturnType<typeof start>, word: string) => {
  let seen = "";
  const reader = p.stdout.getReader();
  while (!seen.includes(word)) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`the watcher ended before ${word}: ${seen}`);
    seen += new TextDecoder().decode(value);
  }
  reader.releaseLock();
  return seen;
};

test("the watcher as a process: off without an id; one login serves commands of other processes at once; without it they are refused and log in for nothing", async () => {
  const dir = scratch();
  const off = await runScript("kakao-watch.ts", [], {}, dir);
  expect([off.code, off.out.trim()]).toEqual([0, "KAKAO_WATCH_OFF DORI_KAKAO_SELF_ID is not set"]);
  const env = { DORI_KAKAO_SELF_ID: "9", DORI_KAKAO_STATE_DIR: dir, DORI_KAKAO_INBOX: join(dir, "inbox.jsonl"), DORI_KAKAO_CLI: fakeCli(dir), AGENT_MESSENGER_CONFIG_DIR: join(dir, "am"), DORI_KAKAO_PROOF_SOCKET: "off", DORI_KAKAO_SEND_GAP_MS: "1", DORI_KAKAO_ROOM_GAP_MS: "1" };
  const command = (...words: string[]) => runScript("kakao-watch.ts", words, env, dir);
  const calls = () => (existsSync(join(dir, "calls.log")) ? readFileSync(join(dir, "calls.log"), "utf8").trim().split("\n") : []);
  const alone = await command("message", "send", "100", "early");
  expect([alone.code, alone.err, calls()]).toEqual([3, expect.stringContaining("KAKAO_OFF the KakaoTalk watcher is not running"), []]);
  const old = await command("--mark-read", "100", "6", "5");
  expect([old.code, old.err, calls()]).toEqual([2, expect.stringContaining("KAKAO_REFUSED"), []]);
  const w = start("kakao-watch.ts", [], env, dir);
  try {
    await until(w, "KAKAO_SESSION_UP");
    const [a, b, list, second] = await Promise.all([command("message", "send", "100", "one"), command("message", "send", "--", "200", "-two"), command("message", "list", "100"), command()]);
    expect([a.code, b.code, JSON.parse(list.out)[0].message.length]).toEqual([0, 0, 300000]);
    expect([second.code, second.err.trim()]).toEqual([1, "KAKAO_WATCH_OFF another watcher already runs with this state directory"]);
    expect(calls().sort()).toEqual(["login", "send 100 one", "send 200 -two"]);
    // a file is named from the caller's folder, and may be called like the room
    const elsewhere = join(dir, "elsewhere");
    mkdirSync(elsewhere);
    writeFileSync(join(elsewhere, "100"), "abc");
    const file = await runScript("kakao-watch.ts", ["message", "upload", "100", "100"], env, elsewhere);
    expect([file.code, file.err, calls().at(-1)]).toEqual([0, "", "file 100 100 3"]);
    // a sign-in beside a running watcher would evict it: the login's lock is taken
    expect(holdKakaoLock(join(dir, "am", "kakao.lock"))).toBeUndefined();
  } finally {
    w.kill();
    await w.exited;
  }
  expect((await command("message", "send", "100", "late")).code).toBe(3);
  const free = holdKakaoLock(join(dir, "am", "kakao.lock"));
  expect([calls().filter((l) => l === "login").length, free === undefined]).toEqual([1, false]);
  free?.release();
});

// a Windows pipe is no file that could be in the way
test.skipIf(process.platform === "win32")("a socket that cannot be opened keeps the watcher off, with the reason and no login", async () => {
  const dir = scratch();
  mkdirSync(join(dir, "kakao-watch.sock"));
  const cli = fakeCli(dir);
  const r = await runScript("kakao-watch.ts", [], { DORI_KAKAO_SELF_ID: "9", DORI_KAKAO_STATE_DIR: dir, DORI_KAKAO_CLI: cli, AGENT_MESSENGER_CONFIG_DIR: join(dir, "am"), DORI_KAKAO_PROOF_SOCKET: "off" }, dir);
  expect([r.code, r.err.trim(), existsSync(join(dir, "calls.log"))]).toEqual([1, expect.stringMatching(/^KAKAO_WATCH_OFF its local socket .* cannot be opened/), false]);
});

test("an agent-messenger too old to hold a connection keeps the watcher off, with the reason and no login", async () => {
  const dir = scratch();
  const cli = fakeCli(dir);
  const sdk = join(realpathSync(dir), "platforms", "kakaotalk", "index.js");
  writeFileSync(sdk, readFileSync(sdk, "utf8").replace("async acquireSession()", "async other()"));
  const r = await runScript("kakao-watch.ts", [], { DORI_KAKAO_SELF_ID: "9", DORI_KAKAO_STATE_DIR: dir, DORI_KAKAO_CLI: cli, AGENT_MESSENGER_CONFIG_DIR: join(dir, "am"), DORI_KAKAO_PROOF_SOCKET: "off" }, dir);
  expect([r.code, r.err.trim(), existsSync(join(dir, "calls.log"))]).toEqual([1, expect.stringMatching(/^KAKAO_WATCH_OFF .*too old.*no acquireSession/), false]);
});

test("the watcher knows when a caller has left before its answer, and answers one that waits", async () => {
  const path = kakaoOptions({ DORI_KAKAO_STATE_DIR: scratch() }).socket;
  let began: (gone: () => boolean) => void = () => {};
  const begun = new Promise<() => boolean>((r) => (began = r));
  let answer: () => void = () => {};
  const waits = new Promise<void>((r) => (answer = r));
  const server = await listen(path, async (words, _budget, gone) => {
    if (words[0] === "whoami") return { code: 0, out: String(gone()), err: "" };
    began(gone);
    await waits;
    return { code: 0, out: "", err: "" };
  });
  const left = new Promise<void>((r) => server.once("connection", (s) => { s.once("end", () => r()); s.once("close", () => r()); }));
  const caller = connect(path, () => caller.write(`${JSON.stringify({ args: ["message", "send"], budget: 5 })}\n`));
  const gone = await begun;
  expect(gone()).toBe(false);
  caller.destroy();
  await left;
  expect(gone()).toBe(true);
  expect((await ask(path, ["whoami"], 5)).out).toBe("false");
  answer();
  await new Promise((down) => server.close(down));
});

test("an answer that is cut off, or never comes, is a named failure", async () => {
  const path = kakaoOptions({ DORI_KAKAO_STATE_DIR: scratch() }).socket;
  for (const [says, code, word] of [["", 1, "KAKAO_FAIL"], ['{"code":0,"out":"half', 1, "KAKAO_FAIL"], [undefined, 124, "KAKAO_TIMEOUT"]] as const) {
    const server = createServer((s) => void s.once("data", () => says !== undefined && s.end(says)));
    await new Promise<void>((up) => server.listen(path, up));
    const a = await ask(path, ["message", "send", "100", "secret body"], says === undefined ? 0.2 : 5);
    expect([a.code, a.err.split(" ")[0], a.err.includes("secret")]).toEqual([code, word, false]);
    await new Promise((down) => server.close(down));
  }
});

test("login reads the account file, formats a phone login, and hands the password over only in a file it removes", async () => {
  expect(readAccount("# KAKAO_PASSWORD=old\nKAKAO_EMAIL=010-1234-5678\nKAKAO_PASSWORD='p w'\n")).toEqual({ login: "010-1234-5678", password: "p w" });
  expect(phoneLogin("010-1234-5678", "82")).toBe("+82 1012345678");
  const login = ["am", "kakaotalk", "auth", "login", "--email", "a@b", "--password-file", "/p", "--device-type", "tablet", "--pretty"];
  expect([loginArgv("/l", "am", "a@b", "/p", "tablet", "linux"), loginArgv("/l", "am", "a@b", "/p", "tablet", "win32"), loginArgv("/l", "am", "a@b", "/p", "tablet", "darwin")]).toEqual([["flock", "-w", "120", "-E", "200", "/l", ...login], login, login]);
  const dir = scratch();
  writeFileSync(join(dir, "kakao.env"), "KAKAO_EMAIL=010-1234-5678\nKAKAO_PASSWORD=secret\n");
  const r = await runScript("kakao-login.ts", ["--phone", "82"], { DORI_KAKAO_STATE_DIR: dir, DORI_KAKAO_ACCOUNT_FILE: join(dir, "kakao.env"), DORI_KAKAO_CLI: fakeCli(dir), AGENT_MESSENGER_CONFIG_DIR: join(dir, "am"), TMPDIR: dir }, dir);
  expect([r.code, r.out.trim(), readFileSync(join(dir, "seen-password"), "utf8")]).toEqual([3, "KAKAO_LOGIN_EXIT 3", "secret"]);
  expect(readFileSync(join(dir, "calls.log"), "utf8").trim()).toMatch(/^kakaotalk auth login --email \+82 1012345678 --password-file \S+[\\/]password --device-type tablet --pretty$/);
  expect(existsSync(join(dir, "am", "kakao.lock"))).toBe(true);
  expect(readFileSync(join(dir, "calls.log"), "utf8")).not.toContain("secret");
  expect([...new Bun.Glob("kakao-login-*").scanSync({ cwd: dir, onlyFiles: false })]).toEqual([]);
});
