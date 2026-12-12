"""Exercise the wrapper in isolated Python with synthetic local helpers."""

import json
import os
from pathlib import Path
import pwd
import select
import signal
import socket
import subprocess
import sys
import tempfile
import unittest
import unittest.mock

WRAPPER = Path(__file__).with_name("vault-request").resolve()
SECRET = "synthetic-credential.with-dots"
TOKEN = "ghp_" + "A" * 30
BOOTSTRAP = """
import os, runpy, stat, sys
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

script, root, account, owner, *args = sys.argv[1:]
root = Path(root)
wrapper = runpy.run_path(script)["main"]
wrapper.__globals__.update(CONFIG_DIR=root / "config", AUDIT_DIR=root / "audit")
wrapper.__globals__["CHECKER_TIMEOUT"] = 2
if "TEST_CAPTURE_TIMEOUT" in os.environ:
    wrapper.__globals__["CAPTURE_TIMEOUT"] = int(os.environ["TEST_CAPTURE_TIMEOUT"])
config_inodes = {(p.stat().st_dev, p.stat().st_ino)
                 for p in (root / "config", root / "config" / (account + ".json"))}
real_fstat = os.fstat
actual_uid = os.getuid()

def fstat(fd):
    info = real_fstat(fd)
    if (info.st_dev, info.st_ino) in config_inodes:
        return SimpleNamespace(st_mode=info.st_mode,
                               st_uid=0 if stat.S_ISDIR(info.st_mode) else int(owner))
    if actual_uid == 0:
        return SimpleNamespace(st_mode=info.st_mode, st_uid=12345, st_nlink=info.st_nlink)
    return info

with patch("os.fstat", fstat), patch("os.geteuid", return_value=actual_uid or 12345), \\
     patch("pwd.getpwuid", return_value=SimpleNamespace(pw_name=account, pw_dir=str(root))):
    raise SystemExit(wrapper(args))
"""


class VaultRequestTests(unittest.TestCase):
    def setUp(self) -> None:
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        account = pwd.getpwuid(os.getuid()).pw_name
        self.account = account
        self.config_file = self.root / "config" / (account + ".json")
        self.config_file.parent.mkdir(mode=0o700)
        self.audit = self.root / "audit" / account / "requests.jsonl"
        self.audit.parent.mkdir(parents=True)
        self.audit.touch(mode=0o600)
        self.secret_file = self.root / "private.env"
        self.secret_file.write_text(f'# synthetic\nexport KEY="{SECRET}"\nSHORT=ghp_\n')
        self.marker = self.root / "marker"
        self.helper = self.root / "helper.py"
        self.helper.write_text(
            "import os, sys\nfrom pathlib import Path\n"
            f"Path({str(self.marker)!r}).touch()\n"
            "print(f'result for {sys.argv[1]}', flush=True)\n"
            f"os.write(1, {SECRET[:10].encode()!r})\n"
            f"os.write(2, {SECRET[10:].encode()!r} + b'\\n')\n"
            f"print({TOKEN!r}, file=sys.stderr)\n"
            "assert 'SUDO_UID' not in os.environ\n"
        )
        checker = self.root / "checker.py"
        checker.write_text(
            "import json, sys\n"
            f"print({SECRET!r}, file=sys.stderr)\n"
            "request = json.load(sys.stdin)\n"
            f"sys.exit(0 if request == {dict(account=account, caller_uid=1234, name='mail.publish', args=['report-1'], proof='approved')!r} else 1)\n"
        )
        entry = {
            "kind": "read",
            "argv": [sys.executable, "-I", str(self.helper), "{0}"],
            "args": [{"pattern": "[A-Za-z0-9_./ -]+", "max_length": 256}],
        }
        self.config = {
            "redact_from": [str(self.secret_file)],
            "card_checker": [sys.executable, "-I", str(checker)],
            "requests": {"mail.search": entry, "mail.publish": {**entry, "kind": "write-outside"}},
        }
        self.config_file.touch(mode=0o600)

    def launch(self, *args: str, owner: int = 0) -> subprocess.Popen[bytes]:
        self.config_file.write_text(json.dumps(self.config))
        return subprocess.Popen(
            [sys.executable, "-IB", "-c", BOOTSTRAP, str(WRAPPER), str(self.root),
             self.account, str(owner), *args],
            env={**os.environ, "SUDO_UID": "1234"}, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        )

    def invoke(self, *args: str, owner: int = 0) -> subprocess.CompletedProcess[bytes]:
        with self.launch(*args, owner=owner) as wrapper:
            out, err = wrapper.communicate(timeout=5)
            return subprocess.CompletedProcess(wrapper.args, wrapper.returncode, out, err)

    def ready_socket(self) -> tuple[socket.socket, str]:
        path = str(self.root / "ready.sock")
        receiver = self.enterContext(socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM))
        receiver.bind(path)
        receiver.settimeout(5)
        notify = (
            "import socket\n"
            "with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as ready:\n"
            f"    ready.sendto(str(pid).encode(), {path!r})\n"
        )
        return receiver, notify

    def assert_refused(self, result: subprocess.CompletedProcess[bytes], reason: str) -> None:
        self.assertEqual((result.returncode, result.stdout, result.stderr), (2, b"", reason.encode() + b"\n"))
        self.assertFalse(self.marker.exists())

    def test_allowed_request_runs_and_audits_without_arguments(self) -> None:
        result = self.invoke("mail.search", SECRET)
        self.assertEqual(result.returncode, 0)
        self.assertTrue(self.marker.is_file())
        lines = self.audit.read_text().splitlines()
        self.assertEqual(len(lines), 1)
        row = json.loads(lines[0])
        self.assertTrue(row.pop("time"))
        self.assertEqual(row, {"caller_uid": 1234, "name": "mail.search", "rc": 0})

    def test_unknown_request_refused_without_logging_input(self) -> None:
        self.assert_refused(self.invoke("not.allowed"), "unknown")
        row = json.loads(self.audit.read_text())
        self.assertEqual((row["name"], row["rc"]), ("-", 2))

    def test_metacharacters_option_like_oversized_and_extra_arguments_refused(self) -> None:
        for args in [("ok; echo no",), ("--help",), ("x" * 257,), ("ok", "extra")]:
            with self.subTest(args=args):
                self.assert_refused(self.invoke("mail.search", *args), "argument")

    def test_literal_secret_across_output_writes_and_token_are_redacted(self) -> None:
        result = self.invoke("mail.search", "status")
        self.assertEqual((result.returncode, result.stdout, result.stderr),
                         (0, b"result for status\n[REDACTED]\n[REDACTED]\n", b""))

    def test_direct_secret_operand_and_aliases_are_refused(self) -> None:
        link = self.root / "alias"
        link.symlink_to(self.secret_file)
        hardlink = self.root / "hardlink"
        hardlink.hardlink_to(self.secret_file)
        for path in (self.secret_file, link, hardlink):
            with self.subTest(path=path.name):
                self.assert_refused(self.invoke("mail.search", str(path)), "secret")

    def test_write_without_approved_card_does_not_execute(self) -> None:
        for args in [("report-1",), ("report-1", "--card", "rejected"),
                     ("other-report", "--card", "approved")]:
            with self.subTest(args=args):
                self.assert_refused(self.invoke("mail.publish", *args), "card")

    def test_checker_approval_runs_write_without_returning_or_logging_proof(self) -> None:
        result = self.invoke("mail.publish", "report-1", "--card", "approved")
        self.assertEqual((result.returncode, result.stdout, result.stderr),
                         (0, b"result for report-1\n[REDACTED]\n[REDACTED]\n", b""))
        self.assertTrue(self.marker.is_file())
        self.assertNotIn("approved", self.audit.read_text())

    def test_insecure_config_refused(self) -> None:
        self.assert_refused(self.invoke("mail.search", "status", owner=12345), "config")
        for mode in (0o620, 0o602):
            with self.subTest(mode=mode):
                self.config_file.chmod(mode)
                self.assert_refused(self.invoke("mail.search", "status"), "config")

    def test_unreadable_redaction_source_fails_closed(self) -> None:
        self.secret_file.unlink()
        self.assert_refused(self.invoke("mail.search", "status"), "config")

    def test_insecure_audit_file_prevents_execution(self) -> None:
        self.audit.chmod(0o622)
        self.assert_refused(self.invoke("mail.search", "status"), "audit")

    def test_interruption_stops_helper_group_before_delayed_write_and_audits(self) -> None:
        ready, notify = self.ready_socket()
        term_seen = self.root / "terminated"
        self.helper.write_text(
            "import os, signal, time\nfrom pathlib import Path\n"
            f"signal.signal(signal.SIGTERM, lambda *_: Path({str(term_seen)!r}).touch())\n"
            "pid = os.getpid()\n" + notify
            + f"time.sleep(2)\nPath({str(self.marker)!r}).touch()\n"
        )
        for sig in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
            self.audit.write_text("")
            term_seen.unlink(missing_ok=True)
            self.marker.unlink(missing_ok=True)
            with self.subTest(sig=sig.name), self.launch("mail.publish", "report-1", "--card", "approved") as wrapper:
                pgid = int(ready.recv(32))
                wrapper.send_signal(sig)
                out, err = wrapper.communicate(timeout=5)
                with self.assertRaises(ProcessLookupError, msg="helper group survived cancellation"):
                    os.killpg(pgid, 0)
                self.assertFalse(self.marker.exists(), "helper made its delayed write after cancellation")
                self.assertTrue(term_seen.exists(), "helper did not receive SIGTERM before SIGKILL")
                self.assertEqual((wrapper.returncode, out, err), (128 + sig, b"", b"interrupted\n"))
                record = json.loads(self.audit.read_text())
                self.assertEqual((record["name"], record["rc"], record["outcome"]),
                                 ("mail.publish", 128 + sig, "interrupted"))

    def test_per_request_bound_outlasts_the_default_capture_bound(self) -> None:
        # Time is the behaviour under test: a helper slower than the default bound, faster than its own.
        self.helper.write_text(f"import time\nfrom pathlib import Path\ntime.sleep(2.5)\nPath({str(self.marker)!r}).touch()\nprint('slow done')\n")
        with unittest.mock.patch.dict(os.environ, {"TEST_CAPTURE_TIMEOUT": "1"}):
            self.assert_refused(self.invoke("mail.search", "status"), "execution")
            self.config["requests"]["mail.search"]["timeout"] = 10
            result = self.invoke("mail.search", "status")
        self.assertEqual((result.returncode, result.stdout, result.stderr), (0, b"slow done\n", b""))
        self.assertTrue(self.marker.is_file())

    def test_bad_per_request_bound_is_a_config_refusal(self) -> None:
        for bound in (0, -1, 3601, "60", True, 1.5):
            with self.subTest(bound=bound):
                self.config["requests"]["mail.search"]["timeout"] = bound
                self.assert_refused(self.invoke("mail.search", "status"), "config")

    def test_checker_timeout_and_interrupt_leave_no_worker_running(self) -> None:
        ready, notify = self.ready_socket()
        checker = Path(self.config["card_checker"][-1])
        checker.write_text(
            "import subprocess, sys, time\n"
            "sys.stdin.buffer.read()\n"
            "pid = subprocess.Popen([sys.executable, '-I', '-c', 'import time; time.sleep(30)']).pid\n"
            + notify + "time.sleep(30)\n"
        )
        for sig in (None, signal.SIGTERM):
            with self.subTest(sig=sig), self.launch("mail.publish", "report-1", "--card", "approved") as wrapper:
                fd = os.pidfd_open(int(ready.recv(32)))
                try:
                    if sig is not None:
                        wrapper.send_signal(sig)
                    out, err = wrapper.communicate(timeout=15)
                    self.assertTrue(select.select([fd], [], [], 0.5)[0], "checker worker survived")
                    expected = (2, b"", b"card\n") if sig is None else (128 + sig, b"", b"interrupted\n")
                    self.assertEqual((wrapper.returncode, out, err), expected)
                    self.assertFalse(self.marker.exists())
                finally:
                    if not select.select([fd], [], [], 0)[0]:
                        signal.pidfd_send_signal(fd, signal.SIGKILL)
                    os.close(fd)
