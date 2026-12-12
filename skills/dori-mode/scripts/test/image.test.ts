import { expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ImageError, imageFromStream, imageLogin, imageRequest, makeImage } from "../src/image.ts";
import { type Ran, run, type Runner } from "../src/run.ts";

setDefaultTimeout(30_000); // load-proof: the CLI tests here start dori image (bun src/cli.ts) as a child process five times; a loaded host slows them several times over, so this file, not the suite, gets 30 s

const b64url = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString("base64url");
// an OAuth access token as ChatGPT issues it: the account id is a claim of the token
const jwt = (account?: string): string => `${b64url({ alg: "none" })}.${b64url(account ? { "https://api.openai.com/auth": { chatgpt_account_id: account } } : {})}.sig`;
const login = { access: "tok-test", accountId: "acct-test" };
const event = (data: unknown): string => `data: ${JSON.stringify(data)}\n\n`;
const done = (result: string, revised = "a revised prompt"): string =>
  event({ type: "response.output_item.done", item: { type: "image_generation_call", result, revised_prompt: revised } });
// omo answering auth check: the argv it was asked with is kept
const omo = (ran: Ran, asked: (readonly string[])[] = []): Runner => async (argv) => { asked.push(argv); return ran; };
const legacy = { name: "default", route: "legacy", source: "login", blocked: false, pinned: false };
// what `omo auth check --provider chatgpt-subscription --json --credentials` prints for a ready login
const check = (over: Record<string, unknown> = {}): string =>
  JSON.stringify({ status: "ready", provider: "chatgpt-subscription", authType: "oauth", accounts: [legacy], credentials: jwt("acct-B"), ...over });
const ready = (over: Record<string, unknown> = {}): Ran => ({ code: 0, out: check(over), err: "" });

test("the request asks Codex for one image_generation call with the prompt, size and reference images", () => {
  // When
  const { url, init } = imageRequest(login, { prompt: "a red fox", size: "1536x1024", model: "gpt-6.1-sol", refs: [{ mime: "image/jpeg", data: "QUJD" }] });
  // Then
  expect(url).toBe("https://chatgpt.com/backend-api/codex/responses");
  expect(init.method).toBe("POST");
  expect(init.headers).toEqual({
    Authorization: "Bearer tok-test",
    "chatgpt-account-id": "acct-test",
    "OpenAI-Beta": "responses=experimental",
    originator: "codex_cli_rs",
    "Content-Type": "application/json",
    Accept: "text/event-stream",
  });
  const body = JSON.parse(String(init.body));
  expect(body.model).toBe("gpt-6.1-sol");
  expect(body.stream).toBe(true);
  expect(body.store).toBe(false);
  expect(body.tools).toEqual([{ type: "image_generation", size: "1536x1024", quality: "high", output_format: "png" }]);
  expect(body.input).toEqual([{ role: "user", content: [{ type: "input_text", text: "a red fox" }, { type: "input_image", image_url: "data:image/jpeg;base64,QUJD" }] }]);
});

test("the login is the credential omo's auth check exports for chatgpt-subscription, with the account id from its claim", async () => {
  // Given
  const asked: (readonly string[])[] = [];
  // When
  const got = await imageLogin(omo(ready(), asked));
  // Then
  expect(got).toEqual({ access: jwt("acct-B"), accountId: "acct-B" });
  expect(asked).toEqual([["omo", "auth", "check", "--provider", "chatgpt-subscription", "--json", "--credentials"]]);
});

test("a signed-out Continue with ChatGPT account beside the Codex login is no obstacle", async () => {
  // When
  const got = await imageLogin(omo(ready({ accounts: [legacy, { ...legacy, name: "login-2", route: "siwc", signedOut: true }] })));
  // Then
  expect(got.accountId).toBe("acct-B");
});

test.each<[string, Ran]>([
  ["omo has no login", { code: 1, out: JSON.stringify({ status: "not_ready", provider: "chatgpt-subscription", reason: "credentials_not_configured", accounts: [] }), err: "" }],
  ["omo is missing", { code: 127, out: "", err: "omo: not found" }],
  ["the answer is not JSON", { code: 0, out: "ready", err: "" }],
  ["the status is not ready", ready({ status: "expired" })],
  ["no credential is exported", ready({ credentials: undefined })],
  ["the credential is not one token", ready({ credentials: `${jwt("a")}\n${jwt("b")}` })],
])("%s: IMAGE_NO_LOGIN", async (_what, ran) => {
  await expect(imageLogin(omo(ran))).rejects.toMatchObject({ code: "IMAGE_NO_LOGIN" });
});

test.each<[string, Ran, string, string]>([
  ["a pinned account", ready({ accounts: [legacy, { ...legacy, name: "login-2", pinned: true }] }), "IMAGE_LOGIN_PINNED", "login-2"],
  ["a live Continue with ChatGPT account", ready({ accounts: [legacy, { ...legacy, name: "login-3", route: "siwc" }] }), "IMAGE_LOGIN_NOT_CODEX", "login-3"],
  ["a token with no Codex account claim", ready({ credentials: jwt() }), "IMAGE_LOGIN_NOT_CODEX", "chatgpt_account_id"],
  ["an empty account list (omo could not read it)", ready({ accounts: [] }), "IMAGE_LOGIN_UNKNOWN", "accounts"],
  ["no account list", ready({ accounts: undefined }), "IMAGE_LOGIN_UNKNOWN", "accounts"],
])("%s is refused", async (_what, ran, code, names) => {
  const refused = imageLogin(omo(ran));
  await expect(refused).rejects.toMatchObject({ code });
  await expect(refused).rejects.toThrow(names);
});

test("the stream gives the last image and the error events", () => {
  // Given
  const sse = `${event({ type: "response.created" })}data: not json\n\n${done("AAAA")}${event({ type: "error", message: "boom" })}`;
  // When
  const parsed = imageFromStream(sse);
  // Then
  expect(parsed.image).toBe("AAAA");
  expect(parsed.revised).toBe("a revised prompt");
  expect(parsed.errors).toEqual([JSON.stringify({ type: "error", message: "boom" })]);
});

const dir = (): string => mkdtempSync(join(tmpdir(), "dori-image-test-"));
const loggedIn = omo(ready({ credentials: jwt("acct-test") }));

test("no login is refused before any request", async () => {
  // Given
  let calls = 0;
  const out = join(dir(), "x.png");
  // When
  const made = makeImage({ run: omo({ code: 1, out: "", err: "" }), fetch: async () => { calls++; return new Response(""); } }, { out, prompt: "p", size: "1024x1024", model: "m", refs: [] });
  // Then
  await expect(made).rejects.toBeInstanceOf(ImageError);
  expect(calls).toBe(0);
  expect(await Bun.file(out).exists()).toBe(false);
});

test("an image in the stream is written to the out path, sent with omo's token and reference images as data URLs", async () => {
  // Given
  const tmp = dir();
  const ref = join(tmp, "ref.png");
  writeFileSync(ref, "PNGDATA");
  let sent: RequestInit = {};
  const out = join(tmp, "sub", "out.png");
  // When
  const made = await makeImage({ run: loggedIn, fetch: async (_url, init) => { sent = init; return new Response(done(Buffer.from("IMG").toString("base64"))); } }, { out, prompt: "p", size: "auto", model: "m", refs: [ref] });
  // Then
  expect(await Bun.file(out).text()).toBe("IMG");
  expect(made).toEqual({ out, bytes: 3, revised: "a revised prompt" });
  expect(sent.headers).toMatchObject({ Authorization: `Bearer ${jwt("acct-test")}`, "chatgpt-account-id": "acct-test" });
  expect(JSON.parse(String(sent.body)).input[0].content[1]).toEqual({ type: "input_image", image_url: `data:image/png;base64,${Buffer.from("PNGDATA").toString("base64")}` });
});

test.each([
  [401, "IMAGE_HTTP_401"],
  [500, "IMAGE_HTTP_500"],
])("an HTTP %i answer is an error, nothing written", async (status, code) => {
  // Given
  const out = join(dir(), "out.png");
  // When
  const made = makeImage({ run: loggedIn, fetch: async () => new Response("nope", { status }) }, { out, prompt: "p", size: "auto", model: "m", refs: [] });
  // Then
  await expect(made).rejects.toMatchObject({ code });
  expect(await Bun.file(out).exists()).toBe(false);
});

// dori image as run: a fake `omo` first on PATH prints the auth check answer, and a preload counts every request
const cliImage = async (answer: Ran): Promise<{ ran: Ran; requests: string[]; wrote: boolean }> => {
  const tmp = dir();
  const bin = join(tmp, "bin");
  mkdirSync(bin);
  writeFileSync(join(tmp, "answer.json"), answer.out);
  writeFileSync(join(bin, "omo"), `#!/bin/sh\ncat '${join(tmp, "answer.json")}'\nexit ${answer.code}\n`, { mode: 0o700 });
  writeFileSync(join(tmp, "config.json"), JSON.stringify({ stateDir: tmp, watchLog: join(tmp, "watch.log"), defaultCwd: tmp }));
  const requests = join(tmp, "requests");
  const out = join(tmp, "out.png");
  const ran = await run(["env", `PATH=${bin}:${process.env["PATH"]}`, `DORI_CONFIG=${join(tmp, "config.json")}`, `DORI_STATE_DIR=${tmp}`, `DORI_ENV_FILE=${join(tmp, "missing.env")}`, `DORI_TEST_FETCH_LOG=${requests}`,
    process.execPath, "--preload", join(import.meta.dir, "fixtures/image-fetch-counter.ts"), join(import.meta.dir, "../src/cli.ts"), "image", out, "--text", "a blue circle"]);
  return { ran, requests: existsSync(requests) ? (await Bun.file(requests).text()).trim().split("\n") : [], wrote: existsSync(out) };
};

test("dori image with a Codex login sends its one request (the request counter counts)", async () => {
  // When
  const got = await cliImage(ready());
  // Then
  expect(got.requests).toEqual(["https://chatgpt.com/backend-api/codex/responses"]);
  expect(got.wrote).toBe(false);
});

test.each<[string, Ran, string]>([
  ["no login", { code: 1, out: JSON.stringify({ status: "not_ready", accounts: [] }), err: "" }, "IMAGE_NO_LOGIN"],
  ["a pinned account", ready({ accounts: [{ ...legacy, pinned: true }] }), "IMAGE_LOGIN_PINNED default"],
  ["a live Continue with ChatGPT account", ready({ accounts: [legacy, { ...legacy, name: "login-3", route: "siwc" }] }), "IMAGE_LOGIN_NOT_CODEX login-3"],
  ["an unread account list", ready({ accounts: [] }), "IMAGE_LOGIN_UNKNOWN"],
])("dori image with %s exits 2 with its line, before any request and writing nothing", async (_what, answer, line) => {
  // When
  const got = await cliImage(answer);
  // Then
  expect(got.ran.code).toBe(2);
  expect(`${got.ran.out}${got.ran.err}`).toContain(line);
  expect(got.requests).toEqual([]);
  expect(got.wrote).toBe(false);
});

test("a stream with no image is IMAGE_NONE", async () => {
  // When
  const made = makeImage({ run: loggedIn, fetch: async () => new Response(event({ type: "response.failed", response: { error: { message: "moderation" } } })) }, { out: join(dir(), "o.png"), prompt: "p", size: "auto", model: "m", refs: [] });
  // Then
  await expect(made).rejects.toMatchObject({ code: "IMAGE_NONE" });
});
