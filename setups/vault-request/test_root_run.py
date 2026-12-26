"""root.run: its vault-request entry and the root executor's owner-card gate.

Each refusal the owner asked for is its own case: no owner press, a card for a different sha, a reused card, a file
swapped under the approved sha, and an expired press. The executor is driven whole with a fake gate state and no root
(require_root=False), as the wrapper's own tests drive it with fake config paths.
"""
import datetime as dt
import errno
import json
import os
import pwd
import runpy
import select
import signal
import subprocess
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
WRAPPER = runpy.run_path(str(HERE / "vault-request"))
EXEC = runpy.run_path(str(HERE / "root-run-exec"))
INST = runpy.run_path(str(HERE / "root-vault-root-run.py"))
SPEC = json.loads((HERE / "root-run-request.json").read_text())
Refused = EXEC["Refused"]

MSG = "1580551105988005970"
QID = "QG7"
OWNER = "1527000000000000001"
NOW = dt.datetime(2026, 12, 11, 12, 0, 0, tzinfo=dt.timezone.utc)
EXAMPLE_PATH = "/home/oriclaw/.dori-up/qa/e7-full-dig-demo/copy_frames.sh"
DRIVER = """
import datetime as dt, runpy, sys
from pathlib import Path
m = runpy.run_path(sys.argv[1])
tmp = Path(sys.argv[2])
cancellation = m["Cancellation"]()
cancellation.install()
rc, tail = m["execute"](sys.argv[3:6], gate_config=tmp / "gate-config.json", state_root=tmp / "ledger", stage_parent=tmp,
                        allowed_prefixes=(str(tmp) + "/",), now=dt.datetime.fromisoformat(sys.argv[6]),
                        require_root=False, cancellation=cancellation)
print(rc)
print(tail, end="")
"""


def _outlived(pids):
    alive = []
    for pid in pids.read_text().split() if pids.exists() else ():
        try:
            fd = os.pidfd_open(int(pid))
        except OSError as error:
            if error.errno in (errno.ESRCH, errno.EINVAL):  # EINVAL: reaped, but the pid still names its group
                continue
            raise
        try:
            if not select.select([fd], [], [], 10)[0]:
                signal.pidfd_send_signal(fd, signal.SIGKILL)
                alive.append(pid)
        finally:
            os.close(fd)
    return alive


class Harness:
    def __init__(self, tmp, *, script="#!/bin/bash\necho PASS 2 MISSING 0\n", msg=MSG, qid=QID, user=OWNER,
                 meaning="go", release_ask=True, ts=None, card_message=None, question=None,
                 card_path=None, card_sha=None):
        self.tmp = Path(tmp)
        self.script = self.tmp / "copy_frames.sh"
        self.script.write_text(script, encoding="utf-8")
        self.sha = EXEC["_digest"](self.script.read_bytes())
        self.path = str(self.script)
        self.state = self.tmp / "gate"
        self.state.mkdir(parents=True, exist_ok=True)
        row = {"ts": ts or NOW.isoformat(), "interaction": "1", "channel": "20", "message": msg, "qid": qid,
               "custom_id": f"q:{qid}:0", "answer": "go", "application": "30", "guild": "10",
               "user": user, "release_ask": release_ask, "index": 0, "meaning": meaning}
        (self.state / "card-receipts.jsonl").write_text(json.dumps(row) + "\n", encoding="utf-8")
        if question is None:
            question = (f"ROOT-RUN path={card_path or self.path} sha256={card_sha or self.sha} "
                        "데모 프레임을 복사합니다. 되돌리기: 대상 폴더 삭제")
        card = {"id": qid, "question": question, "options": ["run", "cancel"], "channel": "20",
                "messageId": card_message or msg, "meanings": ["go", "no"]}
        self.card = self.state / f"ask-{qid}.json"
        self.card.write_text(json.dumps(card), encoding="utf-8")
        self.config = self.tmp / "gate-config.json"
        self.config.write_text(json.dumps({"state": str(self.state), "owner_id": OWNER}), encoding="utf-8")

    def ask(self, question):
        data = json.loads(self.card.read_text(encoding="utf-8"))
        self.card.write_text(json.dumps({**data, "question": question}), encoding="utf-8")

    def execute(self, *, path=None, sha=None, msg=MSG, now=NOW):
        return EXEC["execute"]([path or self.path, sha or self.sha, msg], gate_config=self.config,
                               state_root=self.tmp / "ledger", stage_parent=self.tmp,
                               allowed_prefixes=(str(self.tmp) + "/",), now=now, require_root=False)


class FakeGate(BaseHTTPRequestHandler):
    def do_POST(self):
        self.server.seen.append((self.path, json.loads(self.rfile.read(int(self.headers["Content-Length"])))))
        self.send_response(self.server.status)
        self.end_headers()

    def log_message(self, *args):
        pass


class ResultOnTheCard(unittest.TestCase):
    def run_with_gate(self, script, status=200):
        with tempfile.TemporaryDirectory() as tmp, HTTPServer(("127.0.0.1", 0), FakeGate) as server:
            server.seen, server.status = [], status
            threading.Thread(target=server.serve_forever, daemon=True).start()
            try:
                h = Harness(tmp, script=script)
                conf = json.loads(h.config.read_text(encoding="utf-8"))
                h.config.write_text(json.dumps({**conf, "listen": {"discord": server.server_port}}), encoding="utf-8")
                return h.execute(), server.seen
            finally:
                server.shutdown()

    def test_the_gate_is_told_how_the_run_ended_without_its_output(self):
        for code, outcome in ((0, "done"), (1, "failed"), (124, "failed"), (143, "failed")):
            (rc, tail), seen = self.run_with_gate(f"#!/bin/bash\necho private-output\nexit {code}\n")
            [(path, body)] = seen
            self.assertEqual((rc, path, body["qid"], body["outcome"]), (code, "/_gate/ask-result", QID, outcome))
            self.assertIn("private-output", tail)
            self.assertNotIn("private-output", body["line"])

    def test_a_gate_that_refuses_the_result_does_not_change_the_runs_own(self):
        (rc, _), seen = self.run_with_gate("#!/bin/bash\nexit 7\n", status=502)
        self.assertEqual((rc, len(seen)), (7, 1))


class ExecutorGate(unittest.TestCase):
    def test_happy_path_runs_the_approved_script_then_the_card_is_spent(self):
        with tempfile.TemporaryDirectory() as tmp:
            h = Harness(tmp)
            rc, tail = h.execute()
            self.assertEqual(rc, 0)
            self.assertIn("PASS 2 MISSING 0", tail)
            with self.assertRaises(Refused):
                h.execute()

    def test_no_owner_press_is_refused(self):
        with tempfile.TemporaryDirectory() as tmp:
            h = Harness(tmp)
            (h.state / "card-receipts.jsonl").write_text("", encoding="utf-8")
            with self.assertRaises(Refused):
                h.execute()

    def test_a_card_for_a_different_sha_is_refused(self):
        with tempfile.TemporaryDirectory() as tmp:
            h = Harness(tmp, card_sha="c" * 64)
            with self.assertRaises(Refused):
                h.execute()

    def test_a_card_for_a_different_path_is_refused(self):
        with tempfile.TemporaryDirectory() as tmp:
            h = Harness(tmp, card_path="/home/oriclaw/.dori-up/qa/other/evil.sh")
            with self.assertRaises(Refused):
                h.execute()

    def test_a_file_swapped_under_the_approved_sha_is_refused(self):
        with tempfile.TemporaryDirectory() as tmp:
            h = Harness(tmp)
            approved = h.sha
            h.script.write_text("#!/bin/bash\necho SWAPPED\n", encoding="utf-8")
            with self.assertRaises(Refused):
                h.execute(sha=approved)

    def test_an_expired_press_is_refused(self):
        with tempfile.TemporaryDirectory() as tmp:
            h = Harness(tmp, ts=(NOW - dt.timedelta(minutes=31)).isoformat())
            with self.assertRaises(Refused):
                h.execute()

    def test_a_press_that_was_not_go_is_refused(self):
        with tempfile.TemporaryDirectory() as tmp:
            h = Harness(tmp, meaning="later")
            with self.assertRaises(Refused):
                h.execute()

    def test_a_press_by_someone_other_than_the_owner_is_refused(self):
        with tempfile.TemporaryDirectory() as tmp:
            h = Harness(tmp, user="1527000000000000999")
            with self.assertRaises(Refused):
                h.execute()

    def test_a_card_with_no_root_run_line_is_refused(self):
        with tempfile.TemporaryDirectory() as tmp:
            h = Harness(tmp, question="릴리스 내도 될까요? go 를 누르면 배포")
            with self.assertRaises(Refused):
                h.execute()

    def test_a_card_whose_message_does_not_match_the_press_is_refused(self):
        with tempfile.TemporaryDirectory() as tmp:
            h = Harness(tmp, card_message="1580551105988009999")
            with self.assertRaises(Refused):
                h.execute()

    def test_a_future_dated_press_is_refused(self):
        with tempfile.TemporaryDirectory() as tmp:
            h = Harness(tmp, ts=(NOW + dt.timedelta(minutes=5)).isoformat())
            with self.assertRaises(Refused):
                h.execute()

    def test_a_press_with_no_timezone_is_refused(self):
        with tempfile.TemporaryDirectory() as tmp:
            h = Harness(tmp, ts=NOW.replace(tzinfo=None).isoformat())
            with self.assertRaises(Refused):
                h.execute()

    def test_a_press_in_another_timezone_within_the_window_runs(self):
        with tempfile.TemporaryDirectory() as tmp:
            h = Harness(tmp, ts="2026-12-11T20:50:00+09:00")
            rc, tail = h.execute()
            self.assertEqual(rc, 0)

    def test_a_row_that_is_not_release_ask_is_refused(self):
        with tempfile.TemporaryDirectory() as tmp:
            h = Harness(tmp, release_ask=False)
            with self.assertRaises(Refused):
                h.execute()

    def test_two_presses_for_one_card_are_refused(self):
        with tempfile.TemporaryDirectory() as tmp:
            h = Harness(tmp)
            receipts = h.state / "card-receipts.jsonl"
            receipts.write_text(receipts.read_text() * 2, encoding="utf-8")
            with self.assertRaises(Refused):
                h.execute()

    def test_a_plain_explanation_before_the_root_run_part_runs(self):
        with tempfile.TemporaryDirectory() as tmp:
            h = Harness(tmp)
            h.ask(f"공돌 계정을 정리하는 단계야. 하면 바뀌는 건 없고, 안 하면 다음 단계가 미뤄져. ROOT-RUN path={h.path} sha256={h.sha}")
            self.assertEqual(h.execute()[0], 0)

    def test_a_card_without_exactly_one_well_formed_root_run_part_is_refused(self):
        with tempfile.TemporaryDirectory() as tmp:
            h = Harness(tmp)
            part = f"ROOT-RUN path={h.path} sha256={h.sha}"
            other = f"ROOT-RUN path=/home/oriclaw/.dori-up/qa/other/evil.sh sha256={'c' * 64}"
            for question in (f"{part} {other}", f"{other} {part}", f"설명{part}", f"{part}x", f"설명 {part}\n다음 줄"):
                h.ask(question)
                with self.assertRaises(Refused, msg=question):
                    h.execute()
            h.ask(part)
            self.assertEqual(h.execute()[0], 0)

    def test_a_nonzero_exit_still_spends_the_card(self):
        with tempfile.TemporaryDirectory() as tmp:
            h = Harness(tmp, script="#!/bin/bash\nexit 7\n")
            rc, tail = h.execute()
            self.assertEqual(rc, 7)
            with self.assertRaises(Refused):
                h.execute()

    def test_the_claim_is_synced_to_disk_before_the_script_runs(self):
        with tempfile.TemporaryDirectory() as tmp:
            ran = Path(tmp) / "ran"
            h = Harness(tmp, script=f"#!/bin/bash\necho ran > {ran}\n")
            synced, real_fsync = [], os.fsync

            def fsync(fd):
                synced.append((os.readlink(f"/proc/self/fd/{fd}"), ran.exists()))
                real_fsync(fd)

            with mock.patch.object(os, "fsync", fsync):
                rc, _ = h.execute()
            ledger = (h.tmp / "ledger").resolve()
            self.assertEqual((rc, ran.exists()), (0, True))
            self.assertEqual(synced, [(str(ledger / "consumed" / MSG), False), (str(ledger / "consumed"), False),
                                      (str(ledger), False)])

    def test_a_claim_that_cannot_be_synced_refuses_and_the_script_never_starts(self):
        with tempfile.TemporaryDirectory() as tmp:
            ran = Path(tmp) / "ran"
            h = Harness(tmp, script=f"#!/bin/bash\necho ran > {ran}\n")

            def fsync(fd):
                raise OSError(errno.EIO, "fsync failed")

            with mock.patch.object(os, "fsync", fsync), self.assertRaises(Refused):
                h.execute()
            self.assertEqual((ran.exists(), list(Path(tmp).glob("root-run.*"))), (False, []))
            with self.assertRaises(Refused):
                h.execute()
            self.assertFalse(ran.exists())

    def test_a_symlink_at_the_approved_path_is_refused(self):
        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp) / "real.sh"
            target.write_text("#!/bin/bash\necho hi\n", encoding="utf-8")
            link = Path(tmp) / "link.sh"
            link.symlink_to(target)
            with self.assertRaises(Refused):
                EXEC["staged_copy"](str(link), EXEC["_digest"](target.read_bytes()), stage_parent=Path(tmp))

    def test_a_background_child_left_by_a_finished_script_is_killed(self):
        with tempfile.TemporaryDirectory() as tmp:
            pids = Path(tmp) / "pids"
            h = Harness(tmp, script=f"#!/bin/bash\nsleep 300 >/dev/null 2>&1 &\necho $! > {pids}\necho done\n")
            try:
                rc, tail = h.execute()
            finally:
                survivors = _outlived(pids)
            self.assertEqual((rc, tail, survivors), (0, "done\n", []))

    def test_a_background_child_holding_the_output_is_killed_when_the_script_exits(self):
        with tempfile.TemporaryDirectory() as tmp:
            pids = Path(tmp) / "pids"
            h = Harness(tmp, script=f"#!/bin/bash\nsleep 300 &\necho $! > {pids}\necho done\n")
            try:
                with mock.patch.dict(EXEC["run_script"].__globals__, {"RUN_TIMEOUT": 10}):
                    rc, tail = h.execute()
            finally:
                survivors = _outlived(pids)
            self.assertEqual((rc, tail, survivors), (0, "done\n", []))

    def test_a_cancel_signal_kills_the_script_group_removes_its_stage_and_spends_the_card(self):
        with tempfile.TemporaryDirectory() as tmp:
            pids = Path(tmp) / "pids"
            h = Harness(tmp, script=f"#!/bin/bash\nsleep 300 >/dev/null 2>&1 &\necho $$ $! > {pids}\n"
                                    "kill -TERM $PPID\nexec sleep 300\n")
            try:
                run = subprocess.run([sys.executable, "-I", "-c", DRIVER, str(HERE / "root-run-exec"), tmp, h.path,
                                      h.sha, MSG, NOW.isoformat()], capture_output=True, text=True, timeout=60)
            finally:
                survivors = _outlived(pids)
            self.assertEqual((run.stdout.splitlines()[:1], survivors), ([str(128 + signal.SIGTERM)], []), run.stderr)
            self.assertIn("cancelled by SIGTERM", run.stdout)
            self.assertEqual(list(Path(tmp).glob("root-run.*")), [])
            with self.assertRaises(Refused):
                h.execute()

    def test_a_cancel_before_the_run_refuses_and_leaves_the_card_unspent(self):
        with tempfile.TemporaryDirectory() as tmp:
            h = Harness(tmp)
            cancellation = EXEC["Cancellation"]()
            cancellation.receive(signal.SIGTERM, None)
            with self.assertRaises(Refused):
                EXEC["execute"]([h.path, h.sha, MSG], gate_config=h.config, state_root=h.tmp / "ledger",
                                stage_parent=h.tmp, allowed_prefixes=(str(h.tmp) + "/",), now=NOW,
                                require_root=False, cancellation=cancellation)
            self.assertEqual(list(Path(tmp).glob("root-run.*")), [])
            self.assertEqual(h.execute()[0], 0)

    def test_only_an_allowed_absolute_path_runs(self):
        allow = EXEC["ALLOWED_PREFIXES"]
        self.assertTrue(EXEC["_valid_path"](EXAMPLE_PATH, allow))
        for bad in ("/etc/passwd", "relative/x.sh", "/home/oriclaw/.dori-up/qa/../../etc/x",
                    "/home/oriclaw/.dori-up/qa/", "/tmp/x.sh"):
            self.assertFalse(EXEC["_valid_path"](bad, allow), bad)

    def test_a_real_call_without_root_is_refused(self):
        if os.geteuid() == 0:
            self.skipTest("this asserts the root guard, which only triggers off root")
        with tempfile.TemporaryDirectory() as tmp:
            h = Harness(tmp)
            with self.assertRaises(Refused):
                EXEC["execute"]([h.path, h.sha, MSG], gate_config=h.config, state_root=h.tmp / "l",
                                stage_parent=h.tmp, allowed_prefixes=(str(h.tmp) + "/",), now=NOW)


class RequestEntry(unittest.TestCase):
    def test_prepare_renders_the_executor_argv_and_refuses_bad_arguments(self):
        sha = "a" * 64
        argv = WRAPPER["prepare"](SPEC["root.run"], [EXAMPLE_PATH, sha, MSG]).argv
        self.assertEqual(argv, ["/usr/bin/sudo", "-n", "--", "/usr/local/libexec/dori-vault/root-run-exec",
                                EXAMPLE_PATH, sha, MSG])
        bad = ([EXAMPLE_PATH, sha], [EXAMPLE_PATH, sha, MSG, "x"], ["/etc/passwd", sha, MSG],
               ["relative/x.sh", sha, MSG], [EXAMPLE_PATH, "A" * 64, MSG], [EXAMPLE_PATH, sha[:63], MSG],
               [EXAMPLE_PATH, sha, "123"], [EXAMPLE_PATH, sha, "-" + MSG[1:]], ["-rf", sha, MSG])
        for words in bad:
            with self.assertRaises(WRAPPER["Refusal"]):
                WRAPPER["prepare"](SPEC["root.run"], words)


class GateStatePermissions(unittest.TestCase):
    @unittest.skipUnless(Path("/var/lib/dori-gate").exists(), "gate state only exists on the live host")
    def test_the_gate_state_the_executor_trusts_is_private_to_the_gate(self):
        info = Path("/var/lib/dori-gate").stat()
        self.assertEqual(info.st_mode & 0o077, 0)
        self.assertNotIn(pwd.getpwuid(info.st_uid).pw_name, ("oriclaw", "dori-vault"))


def _scratch(temp, requests):
    root, stage = Path(temp) / "root", Path(temp) / "stage"
    for d in ("usr/local/libexec/dori-vault", "etc/dori-vault", "etc/sudoers.d", "var/lib"):
        (root / d).mkdir(parents=True)
    (root / "etc/dori-vault/dori-vault.json").write_text(json.dumps(requests), encoding="utf-8")
    stage.mkdir(mode=0o700)
    for n in INST["PINS"]:
        (stage / n).write_bytes((HERE / n).read_bytes())
    for f in [root, *root.rglob("*"), stage, *stage.iterdir()]:
        f.chmod(0o755 if f.is_dir() else 0o600)
    return root, stage


class Installer(unittest.TestCase):
    def test_scratch_install_registers_root_run_and_rollback_removes_it(self):
        with tempfile.TemporaryDirectory() as temp:
            existing = {"requests": {"keeper.sso": {"kind": "read"}}, "extra": 1}
            root, stage = _scratch(temp, existing)
            uid = os.geteuid()
            INST["apply"](root, stage, uid, visudo=lambda a: True)
            cfg = root / "etc/dori-vault/dori-vault.json"
            conf = json.loads(cfg.read_text())
            self.assertEqual(conf["requests"].pop("root.run"), SPEC["root.run"])
            self.assertEqual(conf, existing)
            lib = root / "usr/local/libexec/dori-vault/root-run-exec"
            self.assertEqual((lib.read_bytes(), lib.stat().st_mode & 0o777),
                             ((HERE / "root-run-exec").read_bytes(), 0o755))
            sud = root / "etc/sudoers.d/dori-vault-root-run"
            self.assertEqual((sud.read_text(), sud.stat().st_mode & 0o777), (INST["SUDO_LINE"], 0o440))
            self.assertEqual((root / "var/lib/dori-vault-root-run/consumed").stat().st_mode & 0o777, 0o700)
            with self.assertRaises(ValueError):
                INST["apply"](root, stage, uid, visudo=lambda a: True)
            INST["remove"](root, uid)
            self.assertEqual(json.loads(cfg.read_text()), existing)
            self.assertFalse(lib.exists() or sud.exists())

    def test_a_sudoers_policy_visudo_rejects_leaves_nothing_installed(self):
        with tempfile.TemporaryDirectory() as temp:
            root, stage = _scratch(temp, {"requests": {}})
            with self.assertRaises(ValueError):
                INST["apply"](root, stage, os.geteuid(), visudo=lambda a: False)
            self.assertFalse((root / "etc/sudoers.d/dori-vault-root-run").exists())
            self.assertFalse((root / "usr/local/libexec/dori-vault/root-run-exec").exists())
            self.assertEqual(json.loads((root / "etc/dori-vault/dori-vault.json").read_text()), {"requests": {}})

    def test_pins_match_the_files_and_the_sha256_list(self):
        listed = {n: h for h, n in (ln.split("  ") for ln in (HERE / "root-run.sha256").read_text().splitlines())}
        for name, pin in INST["PINS"].items():
            self.assertEqual((INST["digest"]((HERE / name).read_bytes()), listed[name]), (pin, pin), name)
        self.assertTrue(os.access(HERE / "root-run-exec", os.X_OK))


if __name__ == "__main__":
    unittest.main()
