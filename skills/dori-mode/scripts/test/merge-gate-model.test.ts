import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { recordHerdrSession } from "../src/herdr-sessions.ts";
import { runningModel } from "../src/lane-model.ts";
import { readReceipt, reviewPr } from "../src/merge-gate.ts";
import { sessionDirFor } from "../src/session-id.ts";
import { cleanup, DIR, deps, PR, world, A } from "./merge-gate-world.ts";

// The merge gate's reviewer is always of another family than the lane's model. With no model chosen (owner 2026-12-09:
// omo's settings pick), that model is read: the lane's chosen one, its session log's last, defaultModel, the lead's.
const dirs: string[] = [];
afterEach(() => {
  cleanup();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const ID = "11111111-2222-4333-8444-777777777777";
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "gate-model-"));
  dirs.push(d);
  return d;
};
const logged = (sessionsDir: string, cwd: string, provider: string, modelId: string, level: string): void => {
  const logDir = sessionDirFor(sessionsDir, cwd);
  mkdirSync(logDir, { recursive: true });
  const entry = (e: object) => `${JSON.stringify(e)}\n`;
  writeFileSync(join(logDir, `2026-12-09T00-00-00-000Z_${ID}.jsonl`), entry({ type: "session", id: ID, cwd }) + entry({ type: "model_change", provider, modelId }) + entry({ type: "thinking_level_change", thinkingLevel: level, provider, modelId }));
};
const readsLogs = process.platform === "linux" || process.platform === "win32";

test.if(readsLogs)("the lane's running model is its chosen one, else its session log's last, else defaultModel, else omo's settings.json default, else the lead's; none tells: undefined", () => {
  const state = tmp();
  const cwd = tmp();
  const config = { agentCommand: ["omo", "{prompt}"], sessionsDir: join(state, "sessions"), defaultCwd: cwd, stateDir: state, leadPane: "w1:p1" };
  const lane = { model: "x/chosen:high", session: ID, cwd };
  expect(runningModel(config, null)).toBeUndefined();
  recordHerdrSession(state, "w1:p1", { session: "lead", cwd, model: "kimi-coding/k3.1-pro:max", at: new Date(0).toISOString() });
  expect(runningModel(config, { session: ID, cwd })).toBe("kimi-coding/k3.1-pro:max");
  writeFileSync(join(state, "settings.json"), JSON.stringify({ defaultProvider: "xai", defaultModel: "grok-4.7" }));
  expect(runningModel(config, { session: ID, cwd })).toBe("xai/grok-4.7");
  expect(runningModel({ ...config, defaultModel: "p/default" }, { session: ID, cwd })).toBe("p/default");
  logged(config.sessionsDir, cwd, "anthropic-subscription", "claude-opus-5-5", "medium");
  expect(runningModel({ ...config, defaultModel: "p/default" }, { session: ID, cwd })).toBe("anthropic-subscription/claude-opus-5-5:medium");
  expect(runningModel({ ...config, defaultModel: "p/default" }, lane)).toBe("x/chosen:high");
});

test("a review whose lane model is unknown is refused with REVIEW_REFUSED lane model unknown and writes no receipt; never a reviewer of a guessed family", async () => {
  const w = world();
  const base = deps(w);
  const d = { ...base, config: { ...base.config, defaultModel: undefined, leadPane: "" } };
  await expect(reviewPr(d, PR, { dir: DIR })).rejects.toThrow(/^REVIEW_REFUSED lane model unknown: acme\/app#7 .*launch the lane with --model or set defaultModel/);
  await expect(reviewPr(d, PR, { dir: DIR, model: "chatgpt-subscription/gpt-6.1-sol" })).rejects.toThrow(/^REVIEW_REFUSED lane model unknown/);
  expect(await readReceipt(d.config.stateDir, PR, A, "review")).toBeUndefined();
  mkdirSync(dirname(d.config.sessionsDir), { recursive: true });
  writeFileSync(join(dirname(d.config.sessionsDir), "settings.json"), JSON.stringify({ defaultProvider: "anthropic-subscription", defaultModel: "claude-opus-5-5" }));
  expect((await reviewPr(d, PR, { dir: DIR })).at(-1)).toMatch(/^REVIEW acme\/app#7 head=a+ verdict=CLEAR/);
  rmSync(join(dirname(d.config.sessionsDir), "settings.json"));
  const lines = await reviewPr(d, PR, { dir: DIR, lane: { key: "k", title: "k", thread: "none", brief: "/b", done: "file /x", openedAt: new Date(0).toISOString(), model: "anthropic-subscription/claude-opus-5-5", modelPinned: true } });
  expect(lines.at(-1)).toMatch(/^REVIEW acme\/app#7 head=a+ verdict=CLEAR/);
});
