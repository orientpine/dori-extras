import { expect, onTestFinished, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check } from "../src/keeper/main.ts";
import type { Run } from "../src/keeper/runtime.ts";

const minute = 60_000;
const epoch = Date.UTC(2026, 0, 1);
const ok = (data?: object) => ({ code: 0, stdout: data ? JSON.stringify(data) : "", stderr: "" });
const fail = (code: number, stderr: string) => ({ code, stdout: "", stderr });

function fixture(backend: "herdr" | "hc" = "herdr") {
  const home = mkdtempSync(join(tmpdir(), "keeper-"));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const roles = join(home, "roles.json");
  const upstream = join(home, "upstream");
  const state = join(home, "state's files");
  const cli = join(upstream, "src", "cli.ts");
  const env: Record<string, string> = {
    DORI_HOME: home, DORI_UPSTREAM_CLI: cli, DORI_TOOLS_STATE: state, KEEPER_CWD: home,
    DORI_AGENT_CMD: "/bin/omo --local", DORI_HERDR_SESSION: "test-only",
  };
  const mark = join(state, "keeper.json");
  mkdirSync(join(upstream, "prompts"), { recursive: true });
  writeFileSync(join(upstream, "prompts", "lead.md"), "{{dori}} example {{qaBrief}}");
  const initial = backend === "hc" ? "hc:t1" : "w1:p1";
  writeFileSync(roles, JSON.stringify({ lead: initial, duty: "hc:t9" }));

  const actions = { opens: 0, roles: [] as string[], commands: [] as string[], probes: 0 };
  const lines: string[] = [];
  let condition = "gone";
  let roleCode = 0;
  let agents: number[] = [];
  let pid: number | undefined;
  let postCode = 0;
  const posts: string[] = [];
  const run: Run = async (argv) => {
    const [bin, ...args] = argv;
    if (bin === "bun" && args[0] === "/owner-post.ts" && args[2] === "--text-file" && args[3]) {
      if (postCode) return fail(postCode, "NOT_POSTED");
      posts.push(readFileSync(args[3], "utf8"));
      return ok();
    }
    if (bin === "bun" && args[0] === cli && args[1] === "role" && args[2] === "lead" && args[3]) {
      actions.roles.push(args[3]);
      if (roleCode) return fail(roleCode, "role unavailable");
      writeFileSync(roles, JSON.stringify({ ...JSON.parse(readFileSync(roles, "utf8")), lead: args[3] }));
      return ok();
    }
    if (bin === "herdr" && args[0] === "--session" && args[1] === "test-only") {
      const [kind, command, id] = args.slice(2);
      if (kind === "pane" && command === "get") {
        actions.probes++;
        if (condition === "error") return fail(1, "could not connect to runtime");
        if (condition === "gone" || (condition === "replacement" && id === "w1:p1")) {
          return fail(1, `pane ${id} not found`);
        }
        return ok({ result: { pane: { cwd: home, agent: condition === "shell" ? null : "omo" } } });
      }
      if (kind === "pane" && command === "process-info") {
        return ok({ result: { process_info: { foreground_processes: [{ name: "omo", argv: ["omo"] }] } } });
      }
      if (kind === "workspace" && command === "create" && args.includes("--no-focus")) {
        actions.opens++;
        return ok({ result: { root_pane: { pane_id: `w${actions.opens + 1}:p1` } } });
      }
      if (kind === "pane" && command === "run" && id === `w${actions.opens + 1}:p1`) {
        actions.commands.push(args[5]);
        return ok();
      }
    }
    if (bin === "hc" && args[0] === "--json") {
      const [, action, id] = args;
      if (action === "get") {
        actions.probes++;
        if (condition === "gone") return fail(3, '{"error":{"kind":"not_found"}}');
        return ok({
          state: "live", cwd: home, status: { state: "idle", app: "omo" },
          foreground: { name: condition === "shell" ? "bash" : "omo", pid },
        });
      }
      if (action === "run" && args.includes("dori.role=lead") && args.includes("--bg")) {
        actions.opens++;
        return ok({ address: `t${actions.opens + 1}` });
      }
      if (action === "send" && id === `t${actions.opens + 1}` && args[3] === "--") {
        actions.commands.push(args[4]);
        return ok();
      }
    }
    throw new Error(`unexpected fake command ${JSON.stringify(argv)}`);
  };
  return {
    home, cli, env, mark, roles, state, actions, lines,
    condition: (next: string) => { condition = next; },
    roleCode: (next: number) => { roleCode = next; },
    posts,
    pid: (next: number) => { pid = next; },
    postCode: (next: number) => { postCode = next; },
    agentsInCwd: (pids: number[]) => { agents = pids; },
    check: (minutes: number, dryRun = false) => check({
      env, run, now: () => epoch + minutes * minute, print: (line) => lines.push(line), dryRun, liveAgentsIn: () => agents,
    }),
  };
}

test("a live agent already in the lead's directory blocks a second lead on the same memory", async () => {
  const f = fixture("hc");
  f.agentsInCwd([4242]);
  await f.check(0);
  await f.check(2);
  expect(f.lines.at(-1)).toMatch(/^KEEPER_REFUSED live agent in .* pid=4242:/);
  expect(f.actions.opens).toBe(0);
  expect(f.actions.roles).toEqual([]);
  f.agentsInCwd([]);
  await f.check(3);
  expect(f.actions.opens).toBe(1);
});

test("a live agent reports OK and clears the old outage", async () => {
  const f = fixture();
  await f.check(0);
  f.condition("agent");
  await f.check(2);
  expect(f.lines.at(-1)).toBe("KEEPER_OK");
  expect(f.actions.opens).toBe(0);
  expect(existsSync(f.mark)).toBe(false);
});

test("a shell is down, but checks inside the grace period neither open nor register", async () => {
  const f = fixture("hc");
  f.condition("shell"); // HC's stale idle status is not a running agent.
  await f.check(0);
  await f.check(1);
  expect(f.lines).toEqual(Array(2).fill("KEEPER_DOWN since 2026-01-01T00:00:00.000Z"));
  expect(f.actions.opens).toBe(0);
  expect(f.actions.roles).toEqual([]);
});

test.each([
  ["herdr", "w2:p1"],
  ["hc", "hc:t2"],
] as const)("an expired grace opens one %s lead with the rendered upstream prompt and registers it", async (backend, ref) => {
  const f = fixture(backend);
  await f.check(0);
  await f.check(2);
  expect(f.actions.opens).toBe(1);
  expect(f.actions.commands).toEqual([`/bin/omo --local --append-system-prompt '${f.state.replace("'", "'\\''")}/lead.md'`]);
  expect(readFileSync(join(f.state, "lead.md"), "utf8")).toBe(
    `DORI_HOME='${f.home}' bun '${f.cli}' example ${join(f.home, "upstream", "examples", "brief.md")}`,
  );
  expect(JSON.parse(readFileSync(f.roles, "utf8"))).toEqual({ lead: ref, duty: "hc:t9" });
  expect(f.lines.at(-1)).toBe(`KEEPER_STARTED ${ref}`);
});

test("the fork config's leadPane follows the lead the keeper starts and a lead registered by hand", async () => {
  const f = fixture("hc");
  // The configured path is a symlink to a private file: the link stays, the file keeps its 0600 mode.
  const forkDir = join(f.home, "fork");
  mkdirSync(forkDir);
  const fork = join(forkDir, "config.json");
  const link = join(f.home, "config-link.json");
  const forkText = (leadPane: string) => JSON.stringify({ stateDir: "~/.dori/state", leadPane, agentCommand: ["omo"] }, null, 2) + "\n";
  writeFileSync(fork, forkText("hc:t1"));
  chmodSync(fork, 0o600);
  symlinkSync(fork, link);
  f.env.KEEPER_FORK_CONFIG = link;
  await f.check(0);
  await f.check(2);
  expect(f.lines.slice(-2)).toEqual(["KEEPER_STARTED hc:t2", "KEEPER_LEADPANE hc:t1 -> hc:t2"]);
  expect(readFileSync(fork, "utf8")).toBe(forkText("hc:t2"));
  expect(statSync(fork).mode & 0o777).toBe(0o600);
  expect(lstatSync(link).isSymbolicLink()).toBe(true);
  expect(readdirSync(forkDir)).toEqual(["config.json"]);
  writeFileSync(f.roles, JSON.stringify({ lead: "hc:t7", duty: "hc:t9" }));
  f.condition("agent");
  await f.check(20);
  await f.check(30);
  expect(f.lines.slice(-3)).toEqual(["KEEPER_LEADPANE hc:t2 -> hc:t7", "KEEPER_OK", "KEEPER_OK"]);
  expect(readFileSync(fork, "utf8")).toBe(forkText("hc:t7"));
});

test("an outage's starts are spaced by the persisted retry interval", async () => {
  const f = fixture();
  f.env.KEEPER_RETRY_MIN = "3";
  await f.check(0);
  await f.check(2);
  await f.check(4);
  expect(f.actions.opens).toBe(1);
  await f.check(5);
  expect(f.actions.opens).toBe(2);
});

test("the retry limit prevents a fourth start and gives up only once", async () => {
  const f = fixture();
  for (const time of [0, 2, 12, 22, 32, 42]) await f.check(time);
  expect(f.actions.opens).toBe(3);
  expect(f.actions.roles).toEqual(["w2:p1", "w3:p1", "w4:p1"]);
  expect(f.lines.filter((line) => line === "KEEPER_GAVE_UP")).toHaveLength(1);
});

test.each(["flag", "shadow"])("%s dry-run prints an eligible plan without launch, registration or writes", async (mode) => {
  const f = fixture();
  f.env.KEEPER_GRACE_MIN = "0";
  if (mode === "shadow") f.env.DORI_TOOLS_SHADOW = join(f.home, "shadow.jsonl");
  await f.check(0, mode === "flag");
  expect(f.lines.at(-1)).toMatch(/^KEEPER_PLAN start lead on herdr .*then role lead <ref> \(eligible now\)$/);
  expect(f.actions.opens).toBe(0);
  expect(f.actions.roles).toEqual([]);
  expect(existsSync(f.state)).toBe(false);
});

test("a runtime lookup failure is not evidence of a lost lead", async () => {
  const f = fixture();
  f.env.KEEPER_GRACE_MIN = "0";
  f.condition("error");
  await expect(f.check(0)).rejects.toThrow("herdr pane get exited 1");
  expect(f.actions.opens).toBe(0);
  expect(existsSync(f.mark)).toBe(false);
});

test("a lost role write does not open a duplicate when the replacement is still alive", async () => {
  const f = fixture();
  f.env.KEEPER_GRACE_MIN = "0";
  f.roleCode(1);
  await expect(f.check(0)).rejects.toThrow("upstream role lead w2:p1 exited 1");
  f.roleCode(0);
  // The old ref remains gone, while the newly created pane has a running agent.
  f.condition("replacement");
  await f.check(10);
  expect(f.actions.opens).toBe(1);
  expect(JSON.parse(readFileSync(f.roles, "utf8")).lead).toBe("w2:p1");
  expect(f.lines.at(-1)).toBe("KEEPER_STARTED w2:p1");
});

// This test process stands in for the lead's omo: its holder file names the session it has open now.
function answering() {
  const f = fixture("hc");
  f.condition("agent");
  f.pid(process.pid);
  f.env.KEEPER_SESSIONS = join(f.home, "sessions");
  f.env.KEEPER_OWNER_POST = "/owner-post.ts";
  const project = join(f.home, "sessions", "--lead--");
  const ticks = readFileSync("/proc/self/stat", "utf8").split(")").at(-1)?.trim().split(" ")[19];
  const turn = (minutes: number, stopReason: string) => JSON.stringify({
    type: "message", timestamp: new Date(epoch + minutes * minute).toISOString(), message: { role: "assistant", stopReason },
  }) + "\n";
  return {
    ...f,
    /** The lead opens `session` and leaves the one it had; its turns are [minute, stopReason]. */
    open: (session: string, turns: readonly (readonly [number, string])[], start = ticks) => {
      rmSync(join(project, "session-holders"), { recursive: true, force: true });
      mkdirSync(join(project, "session-holders", session), { recursive: true });
      writeFileSync(join(project, "session-holders", session, `${process.pid}.json`), JSON.stringify({ exactStart: `linux:boot:${start}` }));
      writeFileSync(join(project, `2026-01-01T00-00-00-000Z_${session}.jsonl`), turns.map(([m, s]) => turn(m, s)).join(""));
    },
  };
}
const refused = (count: number, from = 1) => Array.from({ length: count }, (_, i) => [from + i, "error"] as const);

test("15 refused turns tell the owner once, still refused tells nothing more, a good answer tells once that it is over", async () => {
  const f = answering();
  f.open("old", [[0, "stop"], ...refused(15)]);
  await f.check(16);
  expect(f.lines).toEqual(["KEEPER_STALLED since 2026-01-01T00:01:00.000Z", "KEEPER_TOLD_OWNER stalled"]);
  expect(f.posts).toHaveLength(1);
  expect(f.posts[0]).toContain("1월 1일 오전 9:01");
  f.open("old", [[0, "stop"], ...refused(20)]);
  await f.check(26);
  expect(f.lines.at(-1)).toBe("KEEPER_STALLED since 2026-01-01T00:01:00.000Z");
  expect(f.posts).toHaveLength(1);
  // The lead moves to a new conversation, as on 2026-12-30: nothing is over until it has answered there.
  f.open("new", []);
  await f.check(36);
  expect(f.posts).toHaveLength(1);
  f.open("new", [[37, "toolUse"]]);
  await f.check(46);
  await f.check(56);
  expect(f.posts).toHaveLength(2);
  expect(f.lines.slice(-3)).toEqual(["KEEPER_OK", "KEEPER_TOLD_OWNER answering again", "KEEPER_OK"]);
});

test.each([
  ["2 errors", [[0, "stop"], ...refused(2)]],
  ["2 errors, then a good answer", [...refused(2), [3, "stop"]]],
  ["errors with a good answer between them", [...refused(2), [3, "stop"], ...refused(2, 4)]],
] as const)("%s: nothing is said", async (_, turns) => {
  const f = answering();
  f.open("s", turns);
  await f.check(10);
  expect(f.lines).toEqual(["KEEPER_OK"]);
  expect(f.posts).toEqual([]);
});

test("a failed owner post is tried again at the next check", async () => {
  const f = answering();
  f.open("s", refused(3));
  f.postCode(1);
  await expect(f.check(10)).rejects.toThrow("KEEPER_OWNER_POST exited 1");
  f.postCode(0);
  await f.check(20);
  await f.check(30);
  expect(f.posts).toHaveLength(1);
});

test("a dry run names the stall without a post or a write", async () => {
  const f = answering();
  f.open("s", refused(3));
  await f.check(10, true);
  expect(f.lines).toEqual(["KEEPER_STALLED since 2026-01-01T00:01:00.000Z"]);
  expect(f.posts).toEqual([]);
  expect(existsSync(f.state)).toBe(false);
});

test("a holder file of an earlier process with the same pid is not the lead's session", async () => {
  const f = answering();
  f.open("s", refused(3), "1");
  await f.check(10);
  expect(f.lines).toEqual([expect.stringMatching(/^KEEPER_SESSION_UNKNOWN /), "KEEPER_OK"]);
  expect(f.posts).toEqual([]);
});

test("an agent without an omo sessions directory is still OK", async () => {
  const f = answering();
  f.env.KEEPER_SESSIONS = join(f.home, "missing");
  await f.check(10);
  expect(f.lines).toEqual([expect.stringMatching(/^KEEPER_SESSION_UNKNOWN /), "KEEPER_OK"]);
});

test("an answer between two checks ends the episode, whatever failed after it", async () => {
  const f = answering();
  f.open("s", refused(3));
  await f.check(10);
  f.open("s", [...refused(3), [11, "stop"], ...refused(3, 12)]);
  await f.check(20);
  expect(f.lines.slice(-2)).toEqual(["KEEPER_STALLED since 2026-01-01T00:12:00.000Z", "KEEPER_TOLD_OWNER stalled"]);
  f.open("s", [[21, "stop"], ...refused(1, 22)]);
  await f.check(30);
  expect(f.lines.slice(-2)).toEqual(["KEEPER_OK", "KEEPER_TOLD_OWNER answering again"]);
  expect(f.posts).toHaveLength(3);
});

test("an episode ends without a post when the owner post is switched off meanwhile", async () => {
  const f = answering();
  f.open("s", refused(3));
  await f.check(10);
  delete f.env.KEEPER_OWNER_POST;
  f.open("s", [[11, "stop"]]);
  await f.check(20);
  expect(f.lines.at(-1)).toBe("KEEPER_OK");
  expect(existsSync(join(f.state, "lead-stall.json"))).toBe(false);
  expect(f.posts).toHaveLength(1);
});
