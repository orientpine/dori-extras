#!/usr/bin/env bun
// Signs the Dori's Kakao account in for kakao-watch.ts: agent-messenger kakaotalk auth login, under the login's lock, which a
// running watcher holds: stop the watcher first, unless it has stopped itself (KAKAO_AUTH_EXPIRED).
// The login and password come from DORI_KAKAO_ACCOUNT_FILE (KAKAO_EMAIL=, KAKAO_PASSWORD=); the password reaches
// agent-messenger only through a 0600 file that is removed afterwards. --phone <country code> turns a phone number
// login like 010-1234-5678 into +82 1012345678.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { envFilePath, loadEnvFile, resolveInstance } from "../../scripts/src/config.ts";
import { type KakaoLock, kakaoOptions, LOCK_BUSY, LOCK_WAIT_S, ownsLock, takeKakaoLock } from "./kakao-core.ts";

export const readAccount = (text: string): { login: string; password: string } => {
  const lines = text.split("\n").map((l) => /^\s*([A-Z_]+)=(.*)$/.exec(l));
  const get = (key: string) => lines.find((m) => m?.[1] === key)?.[2]?.trim().replace(/^(["'])(.*)\1$/, "$2") ?? "";
  return { login: get("KAKAO_EMAIL"), password: get("KAKAO_PASSWORD") };
};

export const phoneLogin = (login: string, countryCode: string): string => {
  const digits = login.replace(/[^0-9]/g, "");
  return `+${countryCode} ${digits.startsWith("0") ? digits.slice(1) : digits}`;
};

// On Linux the login takes flock without timeout(1): it is run by hand, and timeout(1) would put it in a background
// process group where it cannot read the terminal. It waits LOCK_WAIT_S for the lock beside the login, as every other
// call does, then gives up with LOCK_BUSY having run nothing: a second login while another process on this computer
// uses the account would evict that session and be one more login (orientpine/cytoplasm#321). On native
// Windows and macOS there is no flock(1) (ownsLock): there the login holds kakao.lock itself (below), hands it to the
// login it starts, and runs the bare command.
export const loginArgv = (lock: string, cli: string, login: string, passwordFile: string, deviceType: string, platform: string = process.platform): string[] => {
  const argv = [cli, "kakaotalk", "auth", "login", "--email", login, "--password-file", passwordFile, "--device-type", deviceType, "--pretty"];
  return ownsLock(platform) ? argv : ["flock", "-w", String(LOCK_WAIT_S), "-E", String(LOCK_BUSY), lock, ...argv];
};

if (import.meta.main) {
  await resolveInstance(process.cwd());
  await loadEnvFile(envFilePath());
  const options = kakaoOptions(process.env);
  const accountFile = process.env["DORI_KAKAO_ACCOUNT_FILE"];
  if (!accountFile) {
    console.error("KAKAO_LOGIN_FAIL DORI_KAKAO_ACCOUNT_FILE is not set");
    process.exit(2);
  }
  const account = readAccount(readFileSync(accountFile, "utf8"));
  if (!account.login || !account.password) {
    console.error(`KAKAO_LOGIN_FAIL ${accountFile} needs KAKAO_EMAIL and KAKAO_PASSWORD`);
    process.exit(2);
  }
  const phone = process.argv.indexOf("--phone");
  const login = phone >= 0 ? phoneLogin(account.login, process.argv[phone + 1] ?? "") : account.login;
  mkdirSync(dirname(options.lock), { recursive: true, mode: 0o700 });
  const dir = mkdtempSync(join(tmpdir(), "kakao-login-"));
  const passwordFile = join(dir, "password");
  writeFileSync(passwordFile, account.password, { mode: 0o600 });
  // Native Windows and macOS: the watcher's lock, held until the login is done (and by the login itself: the flock fd as its fd 3 on
  // macOS). Either way a holder that keeps it LOCK_WAIT_S ends the login with LOCK_BUSY having run nothing, rather than
  // a wait nobody sees the end of. (taken inside the try, so the password file goes even when taking the lock throws)
  const own = ownsLock(process.platform);
  let held: KakaoLock | undefined;
  try {
    if (own) held = await takeKakaoLock(options.lock, Date.now() + LOCK_WAIT_S * 1000);
    if (own && !held) {
      console.error(`KAKAO_LOGIN_LOCK_BUSY ${options.lock} still held by another KakaoTalk call after ${LOCK_WAIT_S} s`);
      process.exitCode = LOCK_BUSY;
    } else {
      const argv = loginArgv(options.lock, options.cli, login, passwordFile, process.env["DORI_KAKAO_DEVICE_TYPE"] || "tablet");
      const p = held?.fd === undefined ? Bun.spawn(argv, { stdio: ["inherit", "inherit", "inherit"] }) : Bun.spawn(argv, { stdio: ["inherit", "inherit", "inherit", held.fd] });
      const code = await p.exited;
      if (code === LOCK_BUSY) console.error(`KAKAO_LOGIN_LOCK_BUSY ${options.lock} still held by another KakaoTalk call after ${LOCK_WAIT_S} s`);
      console.log(`KAKAO_LOGIN_EXIT ${code}`);
      process.exitCode = code;
    }
  } finally {
    held?.release();
    rmSync(dir, { recursive: true, force: true });
  }
}
