import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { leadDownTick, wakeCheck } from "../src/lead-down.ts";
import { writeFrozen } from "../src/frozen.ts";
import { depsFor, fakeClock, newWorld, withState } from "./fakes.ts";

const PANE = "aoe_Dori_2f5789f9";
const ID = "2f5789f93ea54d8b";
const NOW = Date.parse("2026-12-08T12:00:00Z");
const MIN = 60_000;
const ENV = { DORI_LEAD_AOE_ID: ID };

const fixture = (stateDir: string, leadReviveMin = 2) => {
  const base = depsFor(newWorld(), fakeClock(NOW), stateDir, { leadPane: PANE, leadReviveMin });
  const host = { up: false, failStart: false, starts: 0 };
  const tick = (minutes: number, source = wakeCheck) => source({
    ...base,
    clock: fakeClock(NOW + minutes * MIN),
    run: async ([tool, ...args]) => {
      if (tool === "tmux") return { code: args[0] === "has-session" && !host.up ? 1 : 0, out: "0 0", err: "" };
      if (tool === "systemd-run") {
        host.starts++;
        return { code: host.failStart ? 1 : 0, out: "", err: host.failStart ? "user bus down" : "" };
      }
      throw new Error(`unexpected command: ${tool}`);
    },
  }, ENV);
  return { host, tick };
};

test("an already live lead reports WAKE_OK without a start", async () => {
  const state = withState();
  try {
    const { host, tick } = fixture(state.dir);
    host.up = true;
    expect(await tick(0)).toEqual(["WAKE_OK"]);
    expect(host.starts).toBe(0);
  } finally {
    state.done();
  }
});

test("one start is claimed after the unattended recovery window even for overlapping checks", async () => {
  const state = withState();
  try {
    const { host, tick } = fixture(state.dir);
    expect(await tick(0)).toEqual([]);
    expect(await tick(31)).toEqual([]);
    const lines = (await Promise.all([tick(32), tick(32)])).flat();
    expect(lines).toEqual([expect.stringContaining(`WAKE_STARTED ${PANE}`)]);
    expect(await tick(33)).toEqual([]);
    expect(host.starts).toBe(1);
  } finally {
    state.done();
  }
});

test("three failed starts give up once, until a live observation opens a new outage", async () => {
  const state = withState();
  try {
    const { host, tick } = fixture(state.dir);
    host.failStart = true;
    expect(await tick(0)).toEqual([]);
    for (const minute of [32, 42, 52]) expect(await tick(minute)).toEqual([expect.stringContaining("WAKE_WARN")]);
    expect(await tick(53)).toEqual([]);
    expect(await tick(62)).toEqual([expect.stringContaining("WAKE_GAVE_UP")]);
    expect(await tick(72)).toEqual([]);
    expect(host.starts).toBe(3);
    host.up = true;
    expect(await tick(73)).toEqual(["WAKE_OK"]);
    host.up = false;
    host.failStart = false;
    expect(await tick(74)).toEqual([]);
    expect(await tick(106)).toEqual([expect.stringContaining("WAKE_STARTED")]);
    expect(host.starts).toBe(4);
  } finally {
    state.done();
  }
});

test("wake waits for watch's configured window and late start, then watch yields until recovery", async () => {
  const state = withState();
  try {
    const { host, tick } = fixture(state.dir, 5);
    await tick(0, leadDownTick);
    expect(await tick(34)).toEqual([]);
    expect(await tick(34, leadDownTick)).toEqual([expect.stringContaining("LEAD_REVIVE_STARTED")]);
    expect(await tick(43)).toEqual([]);
    expect(await tick(44)).toEqual([expect.stringContaining("WAKE_STARTED")]);
    expect(await tick(54, leadDownTick)).toEqual([]);
    expect(host.starts).toBe(2);
    host.up = true;
    expect(await tick(55)).toEqual(["WAKE_OK"]);
    expect(await tick(56, leadDownTick)).toEqual([expect.stringContaining("LEAD_UP")]);
    host.up = false;
    expect(await tick(57, leadDownTick)).toEqual([expect.stringContaining("LEAD_DOWN")]);
    expect(await tick(62, leadDownTick)).toEqual([expect.stringContaining("LEAD_REVIVE_STARTED")]);
  } finally {
    state.done();
  }
});

test("watch first seeing the outage after wake takes over does not delay its next retry", async () => {
  const state = withState();
  try {
    const { host, tick } = fixture(state.dir);
    expect(await tick(0)).toEqual([]);
    expect(await tick(32)).toEqual([expect.stringContaining("WAKE_STARTED")]);
    expect(await tick(33, leadDownTick)).toEqual([expect.stringContaining("LEAD_DOWN")]);
    expect(await tick(41)).toEqual([]);
    expect(await tick(42)).toEqual([expect.stringContaining(`WAKE_STARTED ${PANE} down since ${new Date(NOW).toISOString()}`)]);
    expect(host.starts).toBe(2);
  } finally {
    state.done();
  }
});

test("disabled automation and a frozen lead are never started", async () => {
  const state = withState();
  try {
    const disabled = fixture(state.dir, 0);
    expect(await disabled.tick(0)).toEqual([]);
    expect(await disabled.tick(60)).toEqual([]);
    expect(disabled.host.starts).toBe(0);
    const frozen = fixture(state.dir);
    await frozen.tick(0);
    writeFrozen(state.dir, { pane: PANE, aoeId: ID, at: new Date(NOW).toISOString(), agentPid: 1, pids: [1] });
    expect(await frozen.tick(60)).toEqual([]);
    expect(frozen.host.starts).toBe(0);
  } finally {
    state.done();
  }
});

test.skipIf(process.platform === "win32")("the real CLI delegates a fake account check and starts only the target's fake lead", async () => {
  const state = withState();
  try {
    const cli = join(import.meta.dir, "../src/cli.ts");
    const prefix = join(state.dir, "prefix");
    const config = join(state.dir, "config.json");
    const envFile = join(state.dir, "dori.env");
    const starts = join(state.dir, "starts");
    const fixtureFiles = [
      [prefix, `#!/bin/sh\n[ "$1" = fake-lead ] || exit 9\nshift\nexport DORI_CONFIG='${config}' DORI_ENV_FILE='${envFile}' DORI_STATE_DIR='${state.dir}'\nexec "$@"\n`],
      [join(state.dir, "tmux"), '#!/bin/sh\n[ "$1" = display-message ] && { echo "0 0"; exit 0; }\n[ "$FAKE_LEAD" = up ]\n'],
      [join(state.dir, "systemd-run"), `#!/bin/sh\nprintf '%s\\n' "$*" >>'${starts}'\n`],
    ] as const;
    for (const [file, content] of fixtureFiles) writeFileSync(file, content, { mode: 0o700 });
    await Bun.write(config, JSON.stringify({ leadPane: PANE, leadReviveMin: 2 }));
    await Bun.write(envFile, `DORI_LEAD_AOE_ID=${ID}\n`);
    const invoke = async (life: string) => {
      const child = Bun.spawn([process.execPath, cli, "wake-check", "--account", "fake-lead", "--via", `/bin/sh ${prefix} {account} ${process.execPath} ${cli}`], {
        cwd: state.dir,
        env: { PATH: state.dir, HOME: state.dir, FAKE_LEAD: life, DORI_CONFIG: join(state.dir, "caller.json"), DORI_ENV_FILE: join(state.dir, "caller.env"), DORI_STATE_DIR: join(state.dir, "caller") },
        stdout: "pipe", stderr: "pipe", stdin: "ignore",
      });
      const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      expect({ code, err }).toEqual({ code: 0, err: "" });
      return out.trim();
    };
    expect(await invoke("up")).toBe("WAKE_OK");
    expect(await Bun.file(starts).exists()).toBe(false);
    await Bun.write(join(state.dir, "lead-down.json"), JSON.stringify({ pane: PANE, since: new Date(NOW - 360 * MIN).toISOString(), revives: 3 }));
    expect(await invoke("down")).toStartWith(`WAKE_STARTED ${PANE}`);
    expect(await invoke("down")).toBe("");
    expect((await Bun.file(starts).text()).trim().split("\n")).toEqual([expect.stringContaining(`self-restart.sh --start ${ID} ${PANE}`)]);
  } finally {
    state.done();
  }
});

test.skipIf(process.platform !== "linux")("the same-account service PATH lets the direct CLI find a healthy herdr lead", async () => {
  const state = withState();
  try {
    const home = state.dir;
    const pane = "w1:p2";
    const bin = join(home, ".local/bin");
    const configDir = join(home, ".dori");
    mkdirSync(bin, { recursive: true });
    mkdirSync(configDir);
    writeFileSync(join(configDir, "config.json"), JSON.stringify({ leadPane: pane, runtime: "herdr", update: { repo: home } }));
    writeFileSync(join(bin, "herdr"), `#!/bin/sh
case "$*" in
  'pane get ${pane}') echo '{"result":{"pane":{"pane_id":"${pane}"}}}' ;;
  'pane process-info --pane ${pane}') echo '{"result":{"process_info":{"foreground_processes":[{"pid":42,"cmdline":"omo --model m"}]}}}' ;;
  *) exit 9 ;;
esac
`, { mode: 0o700 });

    const unit = await Bun.file(new URL("../../setups/wake-check/dori-wake-check.service", import.meta.url)).text();
    // Emulate the unit's PATH override and %h without starting systemd. Drop host directories so only fixture tools can run.
    const servicePath = /^Environment=PATH=(.+)$/m.exec(unit)?.[1] ?? "";
    const path = servicePath.replaceAll("%h", home).split(":").filter((dir) => dir.startsWith(`${home}/`)).join(":");
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "../src/cli.ts"), "wake-check"], {
      cwd: home,
      env: { HOME: home, PATH: path || join(home, "empty-path") },
      stdout: "pipe", stderr: "pipe", stdin: "ignore",
    });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect({ code, err, out: out.trim() }).toEqual({ code: 0, err: "", out: "WAKE_OK" });
  } finally {
    state.done();
  }
});
