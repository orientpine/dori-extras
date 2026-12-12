from __future__ import annotations

import contextlib
import importlib.util
import io
import os
import signal
import subprocess
import sys
import tarfile
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent


def load(name: str, file: str):
    spec = importlib.util.spec_from_file_location(name, HERE / file)
    assert spec and spec.loader
    module = sys.modules[name] = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


server = load("kakao_server", "kakao.py")
client = load("kakao_client", "kakao-client.py")


def tar_of(*members: tuple[str, bytes, bytes]) -> io.BytesIO:
    out = io.BytesIO()
    with tarfile.open(fileobj=out, mode="w") as archive:
        for name, data, kind in members:
            info = tarfile.TarInfo(name)
            info.type = kind
            if kind == tarfile.REGTYPE:
                info.size = len(data)
                archive.addfile(info, io.BytesIO(data))
            else:
                info.linkname = data.decode()
                archive.addfile(info)
    out.seek(0)
    return out


class ServerTests(unittest.TestCase):
    def setUp(self):
        self.home = tempfile.mkdtemp()
        os.mkdir(os.path.join(self.home, "state"))
        self.calls: list[tuple[list[str], dict, list[bytes]]] = []

    def runner(self, argv, env):
        files = [Path(a).read_bytes() for a in argv if a.startswith(self.home)]
        self.calls.append((list(argv), env, files))
        return 0

    def call(self, *args: str, stdin: io.BytesIO | None = None) -> int:
        return server.main(list(args), stdin or io.BytesIO(), cli="/x/agent-messenger", lock="/x/kakao.lock",
                           home=self.home, runner=self.runner, clock=lambda: 1000.5)

    def test_allowed_commands_pass_through_under_the_lock(self):
        for args in (["message", "send", "100", "hi"], ["chat", "list", "--all"], ["message", "list", "100", "-n", "5"],
                     ["member", "list", "100"], ["message", "mark-read", "100", "7"], ["whoami"]):
            self.assertEqual(self.call(*args), 0)
            wait, deadline = ("14", "1015") if args[:2] == ["message", "send"] else ("94", "1095")  # start 1000.5
            self.assertEqual(self.calls[-1][0], ["flock", "-w", wait, "-E", "200", "/x/kakao.lock", "sh", "-c",
                                                 server.DEADLINED, deadline, "/x/agent-messenger", "kakaotalk", *args])
            self.assertEqual(self.calls[-1][1]["HOME"], self.home)

    def test_every_budget_with_its_lock_wait_ends_before_the_vault_gives_up_on_the_call(self):
        vault = load("kakao_vault_limits", "kakao-vault.py")
        self.assertLess(server.TOTALS[("message", "send")] + 1, vault.KAKAO_TIMEOUT)
        self.assertLess(server.TOTALS[("message", "upload")] + 1, vault.UPLOAD_TIMEOUT)
        self.assertLess(server.DEFAULT_TOTAL + 1, vault.READ_TIMEOUT)

    def test_a_budget_spent_before_the_lock_runs_nothing(self):
        clock = iter([1000.0, 1016.0])
        with contextlib.redirect_stderr(io.StringIO()):
            code = server.main(["message", "send", "100", "hi"], io.BytesIO(), cli="/x/agent-messenger",
                               lock="/x/kakao.lock", home=self.home, runner=self.runner, clock=lambda: next(clock))
        self.assertEqual(code, 124)
        self.assertFalse(self.calls)

    def test_the_wrapper_runs_nothing_once_its_deadline_passed(self):
        ran = os.path.join(self.home, "ran")
        up = int(float(Path("/proc/uptime").read_text().split()[0]))
        code = subprocess.run(["sh", "-c", server.DEADLINED, str(up), "touch", ran]).returncode
        self.assertEqual(code, 200)
        self.assertFalse(os.path.exists(ran))

    def test_a_busy_lock_or_a_timeout_is_named(self):
        for rc, word in ((200, "KAKAO_LOCK_BUSY"), (124, "KAKAO_TIMEOUT"), (137, "KAKAO_TIMEOUT")):
            err = io.StringIO()
            with contextlib.redirect_stderr(err):
                code = server.main(["message", "list", "100"], io.BytesIO(), cli="/x/agent-messenger",
                                   lock="/x/kakao.lock", home=self.home, runner=lambda argv, env: rc)
            self.assertEqual(code, rc)
            self.assertTrue(err.getvalue().startswith(word), err.getvalue())

    def test_a_command_past_its_limit_ends_with_its_children_and_frees_the_lock(self):
        lock = os.path.join(self.home, "state", "kakao.lock")
        cli = os.path.join(self.home, "agent-messenger")
        Path(cli).write_text("#!/bin/sh\n(trap '' TERM; sleep 30) &\nwait\n")
        os.chmod(cli, 0o755)
        old = server.DEFAULT_TOTAL
        server.DEFAULT_TOTAL = 10
        try:
            with contextlib.redirect_stderr(io.StringIO()):
                code = server.main(["message", "list", "100"], io.BytesIO(), cli=cli, lock=lock, home=self.home)
        finally:
            server.DEFAULT_TOTAL = old
        self.assertEqual(code, 124)
        self.assertEqual(subprocess.run(["flock", "-w", "5", lock, "true"]).returncode, 0)

    def test_a_lock_held_past_the_budget_runs_nothing(self):
        lock = os.path.join(self.home, "state", "kakao.lock")
        ran = os.path.join(self.home, "ran")
        cli = os.path.join(self.home, "agent-messenger")
        Path(cli).write_text(f"#!/bin/sh\ntouch {ran}\n")
        os.chmod(cli, 0o755)
        holder = subprocess.Popen(["flock", lock, "sh", "-c", "echo held; exec sleep 30"], stdout=subprocess.PIPE, text=True,
                                  start_new_session=True)
        old = server.DEFAULT_TOTAL
        try:
            self.assertEqual(holder.stdout.readline().strip(), "held")
            server.DEFAULT_TOTAL = 8
            with contextlib.redirect_stderr(io.StringIO()):
                code = server.main(["message", "list", "100"], io.BytesIO(), cli=cli, lock=lock, home=self.home)
        finally:
            server.DEFAULT_TOTAL = old
            with contextlib.suppress(ProcessLookupError):
                os.killpg(holder.pid, signal.SIGKILL)
            holder.wait()
            holder.stdout.close()
        self.assertEqual(code, 200)
        self.assertFalse(os.path.exists(ran))

    def test_login_logout_and_path_uploads_are_refused(self):
        for args in (["auth", "login"], ["auth", "status"], ["auth", "logout"], ["message", "upload", "100", "/etc/passwd"],
                     ["whoami", "--account", "x"], []):
            self.assertEqual(self.call(*args), 2, args)
        self.assertFalse(self.calls)

    def test_upload_tar_extracts_plain_files_in_order_and_cleans_up(self):
        code = self.call("message", "upload-tar", "--as", "multi", "100",
                         stdin=tar_of(("b.png", b"B", tarfile.REGTYPE), ("a.jpg", b"A", tarfile.REGTYPE)))
        self.assertEqual(code, 0)
        argv, _, files = self.calls[0]
        self.assertEqual(argv[:16], ["flock", "-w", "574", "-E", "200", "/x/kakao.lock", "sh", "-c", server.DEADLINED, "1575",
                                     "/x/agent-messenger", "kakaotalk", "message", "upload", "--as", "multi"])
        self.assertEqual(argv[16], "100")
        self.assertEqual([os.path.basename(a) for a in argv[17:]], ["b.png", "a.jpg"])
        self.assertEqual(files, [b"B", b"A"])
        self.assertEqual(os.listdir(os.path.join(self.home, "state")), [])

    def test_upload_tar_refuses_links_paths_and_bad_options(self):
        secret = os.path.join(self.home, "secret")
        Path(secret).write_text("token")
        for members in ([("x", secret.encode(), tarfile.SYMTYPE)], [("x", secret.encode(), tarfile.LNKTYPE)],
                        [("../x", b"A", tarfile.REGTYPE)], [("d/x", b"A", tarfile.REGTYPE)],
                        [("-x", b"A", tarfile.REGTYPE)], [("ok", b"A", tarfile.REGTYPE), ("ok", b"B", tarfile.REGTYPE)]):
            self.assertEqual(self.call("message", "upload-tar", "100", stdin=tar_of(*members)), 2, members)
        self.assertEqual(self.call("message", "upload-tar", "--file", "/etc/passwd", "100",
                                   stdin=tar_of(("ok", b"A", tarfile.REGTYPE))), 2)
        self.assertEqual(self.call("message", "upload-tar", stdin=tar_of(("ok", b"A", tarfile.REGTYPE))), 2)
        self.assertFalse(self.calls)
        self.assertEqual(os.listdir(os.path.join(self.home, "state")), [])


class ClientTests(unittest.TestCase):
    def test_split_upload_keeps_options_and_files(self):
        self.assertEqual(client.split_upload(["--as", "multi", "100", "a.png", "--mime=image/png", "b.png"]),
                         (["--as", "multi", "--mime", "image/png"], "100", ["a.png", "b.png"]))
        with self.assertRaises(ValueError):
            client.split_upload(["100"])

    def test_write_tar_reads_regular_files_as_the_caller(self):
        folder = Path(tempfile.mkdtemp())
        (folder / "a.txt").write_bytes(b"alpha")
        out = io.BytesIO()
        client.write_tar([str(folder / "a.txt")], out)
        out.seek(0)
        with tarfile.open(fileobj=out) as archive:
            self.assertEqual([(m.name, m.isreg()) for m in archive.getmembers()], [("a.txt", True)])
        with self.assertRaises(ValueError):
            client.write_tar([str(folder / "a.txt"), str(folder / "a.txt")], io.BytesIO())
        with self.assertRaises((OSError, ValueError)):
            client.write_tar([str(folder)], io.BytesIO())
        with self.assertRaises(OSError):
            client.write_tar([str(folder / "missing")], io.BytesIO())


if __name__ == "__main__":
    unittest.main()
