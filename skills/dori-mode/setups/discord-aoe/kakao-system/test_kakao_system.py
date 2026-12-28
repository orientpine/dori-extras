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
SENT = b'{"success":true,"status_code":0,"chat_id":"100","log_id":"4005661671472533504","sent_at":1798449282}\n'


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
        self.answers: list[tuple[int, bytes]] = []

    def runner(self, argv, env, stdout):
        files = [Path(a).read_bytes() for a in argv if a.startswith(self.home)]
        self.calls.append((list(argv), env, files))
        if stdout is None:
            return 0
        rc, answer = self.answers.pop(0) if self.answers else (0, SENT)
        stdout.write(answer)
        return rc

    def upload(self, *names: str, options: tuple[str, ...] = ()) -> tuple[int, str, str]:
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = self.call("message", "upload-tar", *options, "100",
                             stdin=tar_of(*((name, name.encode(), tarfile.REGTYPE) for name in names)))
        return code, out.getvalue(), err.getvalue()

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
                                   lock="/x/kakao.lock", home=self.home, runner=lambda argv, env, stdout: rc)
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

    def test_files_without_as_multi_go_one_message_each(self):
        code, out, err = self.upload("b.png", "a.png", options=("--mime", "image/png"))
        self.assertEqual((code, out.encode(), err), (0, SENT * 2, ""))
        self.assertEqual([argv[12:-1] for argv, _, _ in self.calls],
                         [["message", "upload", "--mime", "image/png", "100"]] * 2)
        self.assertEqual([files for _, _, files in self.calls], [[b"b.png"], [b"a.png"]])

    def test_an_upload_that_did_not_arrive_fails_and_names_its_file(self):
        for rc, answer in ((0, b'{"success":true,"status_code":0,"log_id":"0","sent_at":0}'),
                           (0, b'{"success":true}'),
                           (0, b'{"success":false,"log_id":"0"}'), (1, b'{"success":false,"log_id":"0"}'),
                           (1, b'{"error":"SHIP rejected (status -203)"}'), (0, b"not json"), (0, b""), (124, b""), (1, SENT)):
            with self.subTest(rc=rc, answer=answer):
                self.calls.clear()
                self.answers = [(0, SENT), (rc, answer)]
                code, out, err = self.upload("1.png", "2.png", "3.png")
                self.assertEqual(code, rc or 1)
                self.assertEqual(out.encode(), SENT + answer)
                self.assertIn("KAKAO_UPLOAD_FAILED '2.png': ", err)
                self.assertIn("1 of 3 sent before it, 1 not tried", err)
                self.assertEqual(len(self.calls), 2)
                self.assertEqual(os.listdir(os.path.join(self.home, "state")), [])

    def test_only_as_multi_sends_an_album_and_it_needs_a_log_id_too(self):
        for options, calls in ((("--as", "multi"), 1), (("--account", "multi"), 2), (("--as", "multi", "--as", "photo"), 2)):
            self.calls.clear()
            self.assertEqual(self.upload("1.png", "2.png", options=options)[0], 0)
            self.assertEqual(len(self.calls), calls, options)
        self.answers = [(0, b'{"success":true,"log_id":"0"}')]
        code, _, err = self.upload("1.png", "2.png", options=("--as", "multi"))
        self.assertEqual(code, 1)
        self.assertIn("KAKAO_UPLOAD_FAILED '1.png', '2.png': ", err)

    def test_a_result_that_cannot_be_kept_is_a_failure(self):
        os.rmdir(os.path.join(self.home, "state"))
        err = io.StringIO()
        with contextlib.redirect_stderr(err):
            self.assertEqual(self.call("message", "send", "100", "hi"), 1)
        self.assertIn("KAKAO_SEND_FAILED its result could not be kept", err.getvalue())
        self.assertFalse(self.calls)

    def test_a_text_that_did_not_arrive_fails(self):
        for rc, answer in ((0, SENT), (0, b'{"success":false,"status_code":-203,"log_id":"0"}'),
                           (0, b'{"success":true,"log_id":"0"}'), (1, b""), (200, b"")):
            with self.subTest(rc=rc, answer=answer):
                self.answers = [(rc, answer)]
                out, err = io.StringIO(), io.StringIO()
                with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                    code = self.call("message", "send", "--", "100", "secret body")
                self.assertEqual(out.getvalue().encode(), answer)
                self.assertNotIn("secret body", err.getvalue())
                if answer == SENT:
                    self.assertEqual((code, err.getvalue()), (0, ""))
                else:
                    self.assertEqual(code, rc or 1)
                    self.assertIn("KAKAO_SEND_FAILED ", err.getvalue().splitlines()[-1])

    def test_a_file_over_the_limit_refuses_the_whole_upload(self):
        old = server.MAX_FILE_BYTES
        server.MAX_FILE_BYTES = 5
        try:
            self.assertEqual(self.upload("a.png")[0], 0)
            self.calls.clear()
            code, _, err = self.upload("a.png", "too-big.zip")
        finally:
            server.MAX_FILE_BYTES = old
        self.assertEqual(code, 2)
        self.assertIn("KAKAO_REFUSED 'too-big.zip' is ", err)
        self.assertFalse(self.calls)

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
        client.write_tar(client.open_files([str(folder / "a.txt")]), out)
        out.seek(0)
        with tarfile.open(fileobj=out) as archive:
            self.assertEqual([(m.name, m.isreg()) for m in archive.getmembers()], [("a.txt", True)])
        with self.assertRaises(ValueError):
            client.open_files([str(folder / "a.txt"), str(folder / "a.txt")])
        with self.assertRaises((OSError, ValueError)):
            client.open_files([str(folder)])
        with self.assertRaises(OSError):
            client.open_files([str(folder / "missing")])

    def test_a_file_that_shrinks_after_it_was_opened_is_refused_by_the_server(self):
        # whole files of 9500 and 19456 bytes end on tarfile's 10240-byte record: the next header is only in its buffer
        for whole, size, cut in ((3000, 1, 1), (3000, 700, 1), (3000, 20480, 10240), (3000, 1 << 20, 1),
                                 (9500, 1, 1), (9500, 5000, 5000), (9500, 9727, 1), (19456, 300, 300)):
            with self.subTest(whole=whole, size=size, cut=cut):
                folder = Path(tempfile.mkdtemp())
                (folder / "whole").write_bytes(b"w" * whole)
                (folder / "shrunk").write_bytes(b"s" * size)
                members = client.open_files([str(folder / "whole"), str(folder / "shrunk")])
                os.truncate(folder / "shrunk", size - cut)
                out = io.BytesIO()
                with self.assertRaises(OSError):
                    client.write_tar(members, out)
                out.seek(0)
                with self.assertRaises(tarfile.ReadError):
                    server.unpack(out, tempfile.mkdtemp())

    def test_a_missing_file_or_a_server_that_refuses_ends_without_a_success(self):
        folder = Path(tempfile.mkdtemp())
        (folder / "a.bin").write_bytes(bytes(1 << 20))
        ran = folder / "ran"
        sudo = folder / "sudo"
        sudo.write_text(f"#!/bin/sh\ntouch {ran}\necho 'KAKAO_REFUSED too big' >&2\nexit 2\n")
        sudo.chmod(0o755)
        env = {**os.environ, "PATH": f"{folder}:{os.environ['PATH']}"}

        def upload(*files: str) -> subprocess.CompletedProcess:
            return subprocess.run([sys.executable, "-I", str(HERE / "kakao-client.py"), "message", "upload", "100",
                                   *(str(folder / file) for file in files)], env=env, capture_output=True, text=True)

        missing = upload("a.bin", "missing")
        self.assertEqual(missing.returncode, 2)
        self.assertFalse(ran.exists())
        refused = upload("a.bin")
        self.assertEqual((refused.returncode, refused.stderr), (2, "KAKAO_REFUSED too big\n"))


if __name__ == "__main__":
    unittest.main()
