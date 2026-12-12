import { expect, test } from "bun:test";
import { defaultConfig } from "../src/config.ts";
import { checkReviewers, familyOf, ModelCheckError, reviewerOrder, reviewers } from "../src/reviewer-models.ts";
import type { Ran, Runner } from "../src/run.ts";
import { depsFor, fakeClock, newWorld } from "./fakes.ts";

const MODELS = ["test-omo", "--list-models"];
const AUTH = ["test-omo", "auth", "check", "--provider", "{provider}", "--json"];
const authKey = (provider: string) => `test-omo auth check --provider ${provider} --json`;
const catalog = [
  "provider              model             context",
  "github-copilot        gpt-6-astra       600K",
  "chatgpt-subscription  gpt-6-astra       600K",
  "anthropic-subscription claude-fable-5-1 1M",
].join("\n");
const ok = (out: string): Ran => ({ code: 0, out, err: "" });

const fakeHost = (responses: Readonly<Record<string, Ran>>) => {
  const base = depsFor(newWorld(), fakeClock(0), "/home/test");
  const run: Runner = async (argv) => {
    const result = responses[argv.join(" ")];
    if (!result) throw new Error(`unexpected command: ${argv.join(" ")}`);
    return result;
  };
  return { ...base, run, config: { ...base.config, explore: { ...base.config.explore, modelsCommand: MODELS, authCommand: AUTH } } };
};

test("defaults prefer GPT, then Claude, then Grok; a Claude lane skips its own family", () => {
  const { models, first } = defaultConfig("/home/test").reviewers;
  const lane = "anthropic-subscription/claude-opus-5-5:medium";
  expect(models.slice(0, 3).map(familyOf)).toEqual(["openai", "anthropic", "xai"]);
  expect(familyOf("github-copilot/gpt-6.1-sol")).toBe("openai");
  expect(reviewers(lane, models).map(familyOf)).toEqual(["openai", "xai", "openai", "xai", "openai"]);
  expect(reviewers(lane, ["github-copilot/claude-opus-5.5", "xai/grok-4"])).toEqual(["xai/grok-4"]);
  expect(reviewerOrder(models, first)).toEqual([first, ...models.filter((model) => model !== first)]);
});

test("host checks skip unoffered models and unknown providers, and preserve the level on provider fallback", async () => {
  const deps = fakeHost({
    [MODELS.join(" ")]: ok(catalog),
    [authKey("github-copilot")]: ok(JSON.stringify({ status: "not_ready", accounts: [] })),
    [authKey("chatgpt-subscription")]: ok(JSON.stringify({ status: "ready" })),
    [authKey("anthropic-subscription")]: ok(JSON.stringify({
      status: "not_ready", reason: "provider_not_found", accounts: [{ blocked: false }],
    })),
  });

  expect(await checkReviewers(deps, [
    "github-copilot/gpt-unlisted", "nosuch/model-x", "github-copilot/gpt-6-astra:high", "anthropic-subscription/claude-fable-5-1",
  ])).toEqual([
    { listed: "github-copilot/gpt-unlisted", note: "github-copilot does not offer gpt-unlisted, and no logged-in provider offers gpt-unlisted" },
    { listed: "nosuch/model-x", note: "omo knows no provider nosuch, and no logged-in provider offers model-x" },
    { listed: "github-copilot/gpt-6-astra:high", call: "chatgpt-subscription/gpt-6-astra:high", note: "github-copilot is not logged in; chatgpt-subscription serves it" },
    { listed: "anthropic-subscription/claude-fable-5-1", call: "anthropic-subscription/claude-fable-5-1", note: "offered and logged in" },
  ]);
});

test("a nonzero model-list exit raises ModelCheckError even with catalog output", async () => {
  const deps = fakeHost({ [MODELS.join(" ")]: { code: 1, out: catalog, err: "model listing failed" } });
  await expect(checkReviewers(deps, ["github-copilot/gpt-6-astra"])).rejects.toThrow(ModelCheckError);
});

test("a failed auth command without JSON makes that provider unavailable", async () => {
  const deps = fakeHost({
    [MODELS.join(" ")]: ok(catalog),
    [authKey("anthropic-subscription")]: { code: 1, out: "", err: "auth check failed" },
  });
  const listed = "anthropic-subscription/claude-fable-5-1";
  expect(await checkReviewers(deps, [listed])).toEqual([
    { listed, note: "anthropic-subscription is not logged in, and no logged-in provider offers claude-fable-5-1" },
  ]);
});
