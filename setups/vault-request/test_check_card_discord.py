"""Exercise the checker subprocess against a loopback Discord API."""

from concurrent.futures import ThreadPoolExecutor
import datetime as dt
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import pwd
import signal
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from urllib.parse import parse_qs, quote, urlsplit

import test_vault_request

CHECKER = Path(__file__).with_name("check-card-discord").resolve()
TOKEN = "synthetic.bot.token"
GUILD, CHANNEL, MESSAGE, BOT, OWNER = "201", "202", "203", "204", "205"
MESSAGE_PATH = f"/api/v10/channels/{CHANNEL}/messages/{MESSAGE}"
BOOTSTRAP = """
import http.client, os, runpy, sys
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

script, config, port = sys.argv[1:]
main = runpy.run_path(script)["main"]
directory = Path(config)
main.__globals__["CONFIG_DIR"] = directory
real_lstat, real_fstat = Path.lstat, os.fstat
root_files = {(p.stat().st_dev, p.stat().st_ino) for p in directory.iterdir()}

def lstat(path):
    info = real_lstat(path)
    return own_as_root(info) if path == directory else info

def fstat(fd):
    info = real_fstat(fd)
    return own_as_root(info) if (info.st_dev, info.st_ino) in root_files else info

def own_as_root(info):
    return SimpleNamespace(st_uid=0, st_mode=info.st_mode, st_nlink=info.st_nlink)

def connect(host, timeout):
    if host != "discord.com":
        raise ValueError("unexpected API host")
    return http.client.HTTPConnection("127.0.0.1", int(port), timeout=timeout)

with patch("http.client.HTTPSConnection", connect), patch.object(Path, "lstat", lstat), patch("os.fstat", fstat):
    raise SystemExit(main([]))
"""


class DiscordCardTests(unittest.TestCase):
    def setUp(self) -> None:
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.account = pwd.getpwuid(os.geteuid()).pw_name
        self.name = "mail.publish"
        self.args = ["report-1"]
        self.line = self.card_line(b'["report-1"]')
        self.config_dir = self.root / "config"
        self.config_dir.mkdir(mode=0o755)
        self.token_env = self.root / "discord.env"
        self.token_env.touch(mode=0o600)
        self.token_env.write_text(f'# synthetic\nexport DISCORD_BOT_TOKEN="{TOKEN}"\n')
        self.ledger = self.root / "ledger"
        self.ledger.touch(mode=0o600)
        self.config_file = self.config_dir / f"{self.account}.json"
        self.config = {"discord_card": {
            "owner_id": OWNER, "card_bot_id": BOT, "allowed_channel_ids": [CHANNEL],
            "token_env": str(self.token_env), "replay_ledger": str(self.ledger),
        }}
        self.config_file.touch(mode=0o600)
        self.config_file.write_text(json.dumps(self.config))
        self.proof = f"https://discord.com/channels/{GUILD}/{CHANNEL}/{MESSAGE}"
        self.card = {"id": MESSAGE, "channel_id": CHANNEL, "content": f"Publish report-1\n{self.line}\n✅ 실행 · ⛔ 취소",
                     "author": {"id": BOT, "bot": True}, "edited_timestamp": None,
                     "timestamp": dt.datetime.now(dt.timezone.utc).isoformat()}
        self.votes = {("✅", 0): [{"id": OWNER}]}
        self.status = 200
        self.delay_body = False
        self.edited_after_vote = False
        self.requests = []
        fixture = self

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self) -> None:
                fixture.requests.append(self.path)
                status, body = fixture.response(self.path)
                if self.headers.get("Authorization") != f"Bot {TOKEN}":
                    status, body = 401, {}
                data = json.dumps(body).encode()
                self.send_response(status)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                if fixture.delay_body:
                    # A trickle keeps resetting the socket timeout, but not the wall clock.
                    try:
                        for byte in data:
                            self.wfile.write(bytes([byte]))
                            time.sleep(0.2)
                    except (BrokenPipeError, ConnectionResetError):
                        return
                else:
                    self.wfile.write(data)

            def log_message(self, *_args: object) -> None:
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = server.server_port
        self.addCleanup(server.server_close)
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.02})
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(server.shutdown)

    def card_line(self, canonical: bytes) -> str:
        return f"vault: {self.account} {self.name} " + hashlib.sha256(canonical).hexdigest()

    def response(self, target: str) -> tuple[int, object]:
        path, query = urlsplit(target).path, parse_qs(urlsplit(target).query)
        if path == f"/api/v10/channels/{CHANNEL}":
            return self.status, {"id": CHANNEL, "guild_id": GUILD}
        if path == MESSAGE_PATH:
            card = self.card
            if self.edited_after_vote and any("/reactions/" in p for p in self.requests):
                card = {**card, "edited_timestamp": card["timestamp"]}
            return 200, card
        for emoji in ("✅", "⛔"):
            if path == f"{MESSAGE_PATH}/reactions/{quote(emoji)}" and query.get("limit") == ["100"]:
                voters = self.votes.get((emoji, int(query.get("type", [0])[0])), [])
                after = int(query.get("after", [0])[0])
                return 200, [voter for voter in voters if int(voter["id"]) > after][:100]
        return 404, {}

    def command(self) -> list[str]:
        return [sys.executable, "-IB", "-c", BOOTSTRAP, str(CHECKER), str(self.config_dir), str(self.port)]

    def invoke(self, **overrides: object) -> subprocess.CompletedProcess[bytes]:
        request = dict(account=self.account, caller_uid=1234, name=self.name, args=self.args, proof=self.proof)
        return subprocess.run(self.command(), input=json.dumps({**request, **overrides}).encode(),
                              capture_output=True, timeout=9)

    def denied(self, **overrides: object) -> None:
        result = self.invoke(**overrides)
        self.assertEqual((result.returncode, result.stdout, result.stderr), (2, b"", b""))
        self.assertEqual(self.ledger.read_bytes(), b"")

    def test_owner_approval_consumes_exact_operation(self) -> None:
        result = self.invoke()
        self.assertEqual((result.returncode, result.stdout, result.stderr), (0, b"", b""))
        self.assertEqual(self.ledger.read_text(), f"{MESSAGE} {hashlib.sha256(self.line.encode()).hexdigest()}\n")

    def test_line_helper_canonicalizes_order_spaces_and_unicode(self) -> None:
        result = subprocess.run([str(CHECKER), "--line", self.account, self.name, "두 글", 'x"y'],
                                capture_output=True, text=True, timeout=5, check=True)
        self.assertEqual(result.stdout, self.card_line('["두 글","x\\"y"]'.encode()) + "\n")

    def test_wrong_operation_hash_is_refused(self) -> None:
        self.denied(args=["report-2"])

    def test_owner_cancel_wins_even_on_second_page(self) -> None:
        self.votes[("⛔", 0)] = [{"id": str(i)} for i in range(1, 101)] + [{"id": OWNER}]
        self.denied()

    def test_owner_super_approval_alone_consumes_card(self) -> None:
        self.votes = {("✅", 1): [{"id": OWNER}]}
        result = self.invoke()
        self.assertEqual((result.returncode, result.stdout, result.stderr), (0, b"", b""))
        self.assertEqual(self.ledger.read_text(), f"{MESSAGE} {hashlib.sha256(self.line.encode()).hexdigest()}\n")

    def test_owner_normal_cancel_vetoes_super_approval(self) -> None:
        self.votes = {("✅", 1): [{"id": OWNER}], ("⛔", 0): [{"id": OWNER}]}
        self.denied()

    def test_owner_super_cancel_vetoes_normal_approval(self) -> None:
        self.votes[("⛔", 1)] = [{"id": OWNER}]
        self.denied()

    def test_other_users_and_bots_cannot_approve(self) -> None:
        self.votes[("✅", 0)] = [{"id": BOT}, {"id": OWNER, "bot": True}]
        self.denied()

    def test_expired_card_is_refused(self) -> None:
        self.card["timestamp"] = (dt.datetime.now(dt.timezone.utc) - dt.timedelta(hours=24, seconds=1)).isoformat()
        self.denied()

    def test_same_proof_cannot_be_replayed(self) -> None:
        self.assertEqual(self.invoke().returncode, 0)
        self.assertEqual(self.invoke().returncode, 2)
        self.assertEqual(len(self.ledger.read_text().splitlines()), 1)

    def test_concurrent_calls_cannot_both_consume(self) -> None:
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = [pool.submit(self.invoke) for _ in range(2)]
            self.assertEqual(sorted(result.result().returncode for result in results), [0, 2])

    def test_wrong_author_is_refused(self) -> None:
        self.card["author"] = {"id": "206", "bot": True}
        self.denied()

    def test_real_channel_outside_allowlist_is_refused(self) -> None:
        self.config["discord_card"]["allowed_channel_ids"] = ["206"]
        self.config_file.write_text(json.dumps(self.config))
        self.denied()
        self.assertEqual(self.requests, [])

    def test_bad_guild_and_noncanonical_links_are_refused(self) -> None:
        for proof in (self.proof.replace(GUILD, "299"), self.proof + "?foo", self.proof.replace("discord.com", "example.com")):
            with self.subTest(proof=proof):
                self.denied(proof=proof)

    def test_card_edit_during_vote_lookup_is_refused(self) -> None:
        self.edited_after_vote = True
        self.denied()

    def test_http_failure_and_redirect_are_refused(self) -> None:
        for status in (429, 503, 302):
            with self.subTest(status=status):
                self.status = status
                self.denied()

    def test_stalled_response_hits_wall_clock_deadline(self) -> None:
        self.delay_body = True
        result = self.invoke()
        self.assertEqual((result.returncode, result.stdout, result.stderr), (-signal.SIGALRM, b"", b""))
        self.assertEqual(self.ledger.read_bytes(), b"")

    def test_wrapper_runs_helper_once_for_approved_card(self) -> None:
        wrapper = test_vault_request.VaultRequestTests()
        self.addCleanup(wrapper.doCleanups)
        wrapper.setUp()
        wrapper.config.update(self.config, card_checker=self.command())
        refused = wrapper.invoke(self.name, "report-2", "--card", self.proof)
        wrapper.assert_refused(refused, "card")
        self.assertEqual(wrapper.invoke(self.name, *self.args, "--card", self.proof).returncode, 0)
        wrapper.marker.unlink()
        wrapper.assert_refused(wrapper.invoke(self.name, *self.args, "--card", self.proof), "card")
