from __future__ import annotations

import contextlib
import importlib.util
import io
import json
import os
import socket
import subprocess
import sys
import tarfile
import tempfile
import threading
import unittest
import unittest.mock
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
        self.calls: list[tuple[list[str], float, list[bytes]]] = []

    def asked(self, words, budget):
        self.calls.append((list(words), budget, [Path(a).read_bytes() for a in words if a.startswith(self.home)]))
        return server.Answer(0, SENT.decode(), "")

    def call(self, *args: str, stdin: io.BytesIO | None = None, clock=lambda: 1000.0) -> int:
        with contextlib.redirect_stdout(io.StringIO()):
            return server.main(list(args), stdin or io.BytesIO(), home=self.home, asked=self.asked, clock=clock)

    def test_allowed_commands_are_asked_of_the_watcher_with_their_budget(self):
        for args in (["message", "send", "100", "hi"], ["chat", "list", "--all"], ["message", "list", "100", "-n", "5"],
                     ["member", "list", "100"], ["message", "mark-read", "100", "7"], ["whoami"]):
            self.assertEqual(self.call(*args), 0)
            self.assertEqual(self.calls[-1][:2], (args, 20 if args[:2] == ["message", "send"] else 100))

    def test_every_budget_ends_before_the_vault_gives_up_on_the_call(self):
        vault = load("kakao_vault_limits", "kakao-vault.py")
        self.assertLess(server.BUDGETS[("message", "send")] + 1, vault.KAKAO_TIMEOUT)
        self.assertLess(server.BUDGETS[("message", "upload")] + 1, vault.UPLOAD_TIMEOUT)
        self.assertLess(server.DEFAULT_BUDGET + 1, vault.READ_TIMEOUT)

    def test_unpacking_counts_against_the_upload_s_budget(self):
        tar = lambda: tar_of(("a", b"A", tarfile.REGTYPE))
        self.assertEqual(self.call("message", "upload-tar", "100", stdin=tar(), clock=iter([0.0, 80.0]).__next__), 0)
        self.assertEqual(self.calls[-1][1], 500)
        self.assertEqual(self.call("message", "upload-tar", "100", stdin=tar(), clock=iter([0.0, 580.0]).__next__), 2)
        self.assertEqual(len(self.calls), 1)

    def wire(self, answer) -> tuple[server.Answer, dict]:
        """ask() against a socket whose server answers with `answer` (bytes, or None: it never answers)."""
        path = os.path.join(self.home, "w.sock")
        seen: dict = {}
        with socket.socket(socket.AF_UNIX) as listener:
            listener.bind(path)
            listener.listen()

            def serve():
                peer, _ = listener.accept()
                with peer:
                    seen.update(json.loads(peer.makefile().readline()))
                    if answer is None:
                        peer.recv(1)  # until the caller gives up
                    else:
                        peer.sendall(answer)
            thread = threading.Thread(target=serve)
            thread.start()
            got = server.ask(["message", "send", "100", "secret body"], 0.3 if answer is None else 20, path)
            thread.join()
        return got, seen

    def test_the_socket_carries_one_request_and_a_long_answer(self):
        out = "x" * 300_000
        got, seen = self.wire(json.dumps({"code": 4, "out": out, "err": "e\n"}).encode() + b"\n")
        self.assertEqual((got, seen), (server.Answer(4, out, "e\n"), {"args": ["message", "send", "100", "secret body"], "budget": 20}))

    def test_no_watcher_a_silent_one_and_one_that_dies_are_named_and_never_a_success(self):
        got = server.ask(["message", "send", "100", "secret body"], 1, os.path.join(self.home, "none.sock"))
        self.assertEqual((got.code, got.err[:9]), (3, "KAKAO_OFF"))
        with unittest.mock.patch.object(socket.socket, "connect", side_effect=PermissionError):  # another account asks
            got = server.ask(["message", "send", "100", "secret body"], 1, os.path.join(self.home, "none.sock"))
        self.assertEqual((got.code, got.err.split()[0], "nothing was done" in got.err), (1, "KAKAO_FAIL", True))
        for answer, code, word in ((None, 124, "KAKAO_TIMEOUT"), (b"", 1, "KAKAO_FAIL"), (b'{"code":0', 1, "KAKAO_FAIL")):
            got, _ = self.wire(answer)
            self.assertEqual((got.code, got.err.split()[0]), (code, word))
            self.assertNotIn("secret body", got.err)
            os.unlink(os.path.join(self.home, "w.sock"))

    def test_login_logout_and_path_uploads_are_refused(self):
        for args in (["auth", "login"], ["auth", "status"], ["auth", "logout"], ["message", "upload", "100", "/etc/passwd"],
                     ["whoami", "--account", "x"], []):
            self.assertEqual(self.call(*args), 2, args)
        self.assertFalse(self.calls)

    def test_upload_tar_extracts_plain_files_in_order_and_cleans_up(self):
        code = self.call("message", "upload-tar", "--as", "multi", "100",
                         stdin=tar_of(("b.png", b"B", tarfile.REGTYPE), ("a.jpg", b"A", tarfile.REGTYPE)))
        words, _, files = self.calls[0]
        self.assertEqual((code, words[:5]), (0, ["message", "upload", "--as", "multi", "100"]))
        self.assertEqual([os.path.basename(a) for a in words[5:]], ["b.png", "a.jpg"])
        self.assertEqual(files, [b"B", b"A"])
        self.assertEqual(os.listdir(os.path.join(self.home, "state")), [])

    def test_a_file_over_the_limit_refuses_the_whole_upload(self):
        err = io.StringIO()
        with unittest.mock.patch.object(server, "MAX_FILE_BYTES", 5), contextlib.redirect_stderr(err):
            for names in (["a.png"], ["a.png", "too-big.zip"]):
                code = self.call("message", "upload-tar", "100", stdin=tar_of(*((n, n.encode(), tarfile.REGTYPE) for n in names)))
        self.assertEqual((code, len(self.calls)), (2, 1))
        self.assertIn("KAKAO_REFUSED 'too-big.zip' is ", err.getvalue())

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
