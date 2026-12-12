import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// The egress gate's install.sh --rollback with stubs on PATH for id (root), nft, rm and a systemctl that, like systemd
// v255/v256, gives up on a whole disable call when one unit it names is missing (review 2 of #563).
const script = resolve(import.meta.dir, "../../setups/egress-gate/install.sh");
const GATE = ["dori-gate.service", "dori-gate-nft-early.service", "dori-gate-nft.service"];
const ANSWER = ["dori-gate-answer.socket", "dori-gate-answer@.service"];

const rollback = (units: readonly string[], stuck: readonly string[] = []) => {
  const dir = mkdtempSync(join(tmpdir(), "gate-rollback-"));
  const active = join(dir, "active");
  const sandboxScript = join(dir, "install.sh");
  writeFileSync(sandboxScript, readFileSync(script, "utf8").replaceAll("/etc/systemd/system", dir));
  for (const u of units) writeFileSync(join(dir, u), "");
  writeFileSync(active, [...GATE, ...units.filter((u) => u === ANSWER[0])].map((u) => `${u}\n`).join(""));
  const stub = (name: string, body: string) => {
    writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(dir, name), 0o755);
  };
  stub("id", "echo 0");
  stub("nft", "exit 0");
  stub("rm", `for f do case "$f" in "${dir}/"*) /bin/rm -f "$f";; esac; done`);
  stub("systemctl", [
    `known="${units.join(" ")}"; stuck="${stuck.join(" ")}"; active="${active}"`,
    'if [ "$1" = is-active ]; then grep -qx "$3" "$active"; exit $?; fi',
    'if [ "$1" = daemon-reload ]; then exit 0; fi',
    '[ "$1" = disable ] || exit 1; shift; if [ "$1" = --now ]; then shift; fi',
    'for u in "$@"; do case " $known " in *" $u "*) ;; *) echo "Unit $u does not exist" >&2; exit 1 ;; esac; done',
    'for u in "$@"; do case " $stuck " in *" $u "*) ;; *) grep -vx "$u" "$active" > "$active.n"; mv "$active.n" "$active" ;; esac; done',
  ].join("\n"));
  const r = Bun.spawnSync(["sh", sandboxScript, "--rollback"], { env: { PATH: `${dir}:/usr/bin:/bin` }, stdout: "pipe", stderr: "pipe" });
  const left = readFileSync(active, "utf8").split("\n").filter(Boolean);
  const answerFiles = ANSWER.filter((u) => existsSync(join(dir, u)));
  rmSync(dir, { recursive: true, force: true });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString(), left, answerFiles };
};

test("rollback on an install without the removed summary units still stops every gate service", () => {
  const r = rollback(GATE);
  expect(r).toMatchObject({ code: 0, left: [] });
  expect(r.out).toStartWith("GATE_ROLLBACK_OK");
});

test("rollback on an older install that still has the summary units stops them and the gate", () => {
  expect(rollback([...GATE, "dori-gate-summary.timer", "dori-gate-summary.service"])).toMatchObject({ code: 0, left: [] });
});

test("rollback stops the answer socket and removes both answer units", () => {
  expect(rollback([...GATE, ...ANSWER])).toMatchObject({ code: 0, left: [], answerFiles: [] });
});

test("a gate service that stays active fails the rollback instead of reporting it done", () => {
  const r = rollback(GATE, ["dori-gate.service"]);
  expect(r.code).toBe(1);
  expect(r.err).toContain("GATE_ROLLBACK_FAIL dori-gate.service still active");
  expect(r.out).not.toContain("GATE_ROLLBACK_OK");
});
