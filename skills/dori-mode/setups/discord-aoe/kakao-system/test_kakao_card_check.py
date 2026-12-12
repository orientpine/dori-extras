"""kakao-card-check against a loopback Discord: the vault card bot's reads of owner cards and owner replies."""
from __future__ import annotations

import datetime as dt
import hashlib
import http.client
import importlib.util
import io
import json
import os
import sys
import tempfile
import threading
import time
import unittest
import unittest.mock
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, quote, urlsplit

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("kakao_card_check", HERE / "kakao-card-check.py")
assert spec and spec.loader
check = sys.modules["kakao_card_check"] = importlib.util.module_from_spec(spec)
spec.loader.exec_module(check)

CARD_LIB = HERE.parents[4] / "setups/vault-request/check-card-discord"
NOW = time.time()
OWNER, CARD_BOT, LEAD_BOT, GUILD = "205", "209", "204", "1"
CARD_CHANNEL, CONFIRM_CHANNEL, TOKEN = "2", "1555211347338199112", "synthetic.vault.reader.token"


class DiscordCheckFixture(unittest.TestCase):
    def setUp(self) -> None:
        self.root = root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        token = root / "discord.env"
        token.write_text(f"DISCORD_BOT_TOKEN={TOKEN}\n")
        token.chmod(0o600)
        self.ledger = root / "ledger"
        self.ledger.touch(mode=0o600)
        self.card = {"owner_id": OWNER, "card_bot_id": CARD_BOT, "allowed_channel_ids": [CARD_CHANNEL],
                     "token_env": str(token), "replay_ledger": str(self.ledger)}
        self.vault_config, kakao_config = root / "dori-vault.json", root / "dori-kakao.json"
        self.vault_config.write_text(json.dumps({"discord_card": self.card, "requests": {}}))
        kakao_config.write_text(json.dumps({"owner_reply": {"channel_id": CONFIRM_CHANNEL, "bot_id": LEAD_BOT}}))
        for path in (self.vault_config, kakao_config):
            path.chmod(0o644)
        self.patch(CARD_LIB=CARD_LIB, VAULT_CONFIG=self.vault_config, KAKAO_CONFIG=kakao_config, CONFIG_OWNER=os.getuid())
        self.messages: dict[tuple[str, str], dict] = {}
        self.reactions: dict[tuple[str, str, str], list[str]] = {}
        self.slow, self.stall = threading.Event(), False
        fixture = self

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self) -> None:
                if fixture.stall:
                    fixture.slow.wait(5)  # Discord not answering: only the deadline can end the check
                path, query = urlsplit(self.path).path.removeprefix("/api/v10"), parse_qs(urlsplit(self.path).query)
                parts = path.split("/")
                status, body = 404, {}
                if self.headers.get("Authorization") == f"Bot {TOKEN}":
                    if len(parts) == 3 and parts[1] == "channels":
                        status, body = 200, {"id": parts[2], "guild_id": GUILD}
                    elif len(parts) == 5 and (parts[2], parts[4]) in fixture.messages:
                        status, body = 200, fixture.messages[parts[2], parts[4]]
                    elif len(parts) == 7 and parts[5] == "reactions" and query.get("type") in (["0"], ["1"]):
                        users = fixture.reactions.get((parts[4], parts[6], query["type"][0]), [])
                        status, body = 200, [{"id": user} for user in users]
                data = json.dumps(body).encode()
                try:
                    self.send_response(status)
                    self.send_header("Content-Length", str(len(data)))
                    self.end_headers()
                    self.wfile.write(data)
                except (BrokenPipeError, ConnectionResetError):
                    return  # the check gave up on a stalled answer

            def log_message(self, *_args: object) -> None:
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.02})
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        self.addCleanup(self.slow.set)  # first: frees a stalled handler before the server closes
        port = server.server_port
        self.enterContext(unittest.mock.patch("http.client.HTTPSConnection",
                                              lambda host, timeout: http.client.HTTPConnection("127.0.0.1", port, timeout=timeout)))

    def patch(self, **values: object) -> None:
        for key, value in values.items():
            self.addCleanup(setattr, check, key, getattr(check, key))
            setattr(check, key, value)

    def run_check(self, *words: str) -> tuple[int, str]:
        out = io.BytesIO()
        rc = check.main(list(words), out, clock=lambda: NOW)
        return rc, out.getvalue().decode().strip()

    def spent(self) -> list[str]:
        return [row.split()[0] for row in self.ledger.read_text().splitlines()]

    @staticmethod
    def stamp(ago: float) -> str:
        return dt.datetime.fromtimestamp(NOW - ago, dt.timezone.utc).isoformat()


class OwnerCardTests(DiscordCheckFixture):
    def card_message(self, message: str, line: str, *, bot: str = CARD_BOT, approve: bool = True) -> str:
        self.messages[CARD_CHANNEL, message] = {"id": message, "channel_id": CARD_CHANNEL, "author": {"id": bot, "bot": True},
                                                "timestamp": self.stamp(60), "edited_timestamp": None,
                                                "content": f"카톡 답장 보낼까?\n{line}"}
        if approve:
            self.reactions[message, quote("✅"), "0"] = [OWNER]
        return f"https://discord.com/channels/{GUILD}/{CARD_CHANNEL}/{message}"

    def line(self, name: str, args: list[str]) -> str:
        canonical = json.dumps(args, ensure_ascii=False, separators=(",", ":")).encode()
        return f"vault: dori-kakao {name} {hashlib.sha256(canonical).hexdigest()}"

    def test_an_approved_card_for_this_exact_request_is_spent_once(self) -> None:
        args = ["family", "a" * 64]
        link = self.card_message("31", self.line("kakao.reply", args))
        self.assertEqual(self.run_check("card", "kakao.reply", link, *args), (0, ""))
        self.assertEqual(self.spent(), ["31"])
        self.assertEqual(self.run_check("card", "kakao.reply", link, *args), (2, "card"))

    def test_a_card_must_be_the_vault_bots_approved_and_for_these_args(self) -> None:
        args = ["family", "a" * 64]
        cases = [
            ("other args", self.card_message("41", self.line("kakao.reply", ["other", "a" * 64]))),
            ("another account's line", self.card_message("42", self.line("kakao.reply", args).replace("dori-kakao", "dori-vault"))),
            ("posted by the lead's bot", self.card_message("43", self.line("kakao.reply", args), bot=LEAD_BOT)),
            ("not approved", self.card_message("44", self.line("kakao.reply", args), approve=False)),
            ("a channel outside the policy", f"https://discord.com/channels/{GUILD}/9/45"),
        ]
        self.reactions["46", quote("⛔"), "0"] = [OWNER]
        cases.append(("approved, then ⛔", self.card_message("46", self.line("kakao.reply", args))))
        for label, link in cases:
            with self.subTest(label):
                self.assertEqual(self.run_check("card", "kakao.reply", link, *args), (2, "card"))
        self.assertEqual(self.run_check("card", "kakao.other", cases[0][1], *args), (2, "card"))
        self.assertEqual(self.spent(), [])

    def test_a_send_file_card_binds_its_display_name(self) -> None:
        args = ["family", "a" * 64 + ".png", "저녁 사진.png"]
        link = self.card_message("61", self.line("kakao.send-file", args))
        self.assertEqual(self.run_check("card", "kakao.send-file", link, "family", "a" * 64 + ".png", "다른 이름.png"), (2, "card"))
        self.assertEqual(self.run_check("card", "kakao.send-file", link, "family", "a" * 64 + ".png", "../x.png"), (2, "card"))
        self.assertEqual(self.run_check("card", "kakao.send-file", link, *args), (0, ""))
        self.assertEqual(self.spent(), ["61"])

    def test_no_card_channel_refuses_every_card_and_still_reads_owner_replies(self) -> None:
        args = ["family", "a" * 64]
        link = self.card_message("51", self.line("kakao.reply", args))
        self.vault_config.write_text(json.dumps({"discord_card": {**self.card, "allowed_channel_ids": []}, "requests": {}}))
        self.assertEqual(self.run_check("card", "kakao.reply", link, *args), (2, "card"))
        reply = OwnerReplyTests.confirm(self, "spouse", "e" * 64)  # type: ignore[arg-type]
        self.assertEqual(self.run_check("reply", reply, "spouse", "e" * 64), (0, ""))

    def test_no_vault_card_bot_refuses_every_check(self) -> None:
        self.vault_config.write_text(json.dumps({"requests": {}}))
        self.assertEqual(self.run_check("card", "kakao.reply", "x", "family"), (2, "no-vault-card-bot"))
        self.assertEqual(self.run_check("reply", "302", "spouse", "a" * 64), (2, "no-vault-card-bot"))


class OwnerReplyTests(DiscordCheckFixture):
    """The spouse rule's second basis: the owner's Discord reply to the lead bot's confirm message."""

    def confirm(self, alias: str, sha: str, *, reply: str = "ㅇㅋ", age: float = 60, author: str = OWNER,
                reply_to: bool = True, poster: str = LEAD_BOT, ids: tuple[str, str] = ("301", "302"), kind: int = 19,
                asked_age: float | None = None, edited: bool = False, content: str | None = None) -> str:
        confirm_id, reply_id = ids
        text = content if content is not None else f"{alias} 에 이렇게 보낼게: 형수님께 저녁 (7시) 답\n\n`{sha}`"
        self.messages[CONFIRM_CHANNEL, confirm_id] = {
            "id": confirm_id, "channel_id": CONFIRM_CHANNEL, "author": {"id": poster, "bot": True}, "content": text,
            "timestamp": self.stamp(age + 30 if asked_age is None else asked_age),
            "edited_timestamp": self.stamp(age - 10) if edited else None}
        message = {"id": reply_id, "channel_id": CONFIRM_CHANNEL, "type": kind if reply_to else 0, "author": {"id": author},
                   "content": reply, "timestamp": self.stamp(age), "edited_timestamp": None}
        if reply_to:
            message["message_reference"] = {"message_id": confirm_id, "channel_id": CONFIRM_CHANNEL}
        self.messages[CONFIRM_CHANNEL, reply_id] = message
        return reply_id

    def test_an_ok_reply_spends_the_reply_and_its_confirm(self) -> None:
        sha = "b" * 64
        reply = self.confirm("spouse", sha)
        self.assertEqual(self.run_check("reply", reply, "spouse", sha), (0, ""))
        self.assertEqual(sorted(self.spent()), ["301", "302"])
        self.assertEqual(self.run_check("reply", reply, "spouse", sha), (2, "owner-reply-used"))
        # A second ok to the same confirm: one confirm authorizes one send.
        second = self.confirm("spouse", sha, ids=("301", "303"))
        self.assertEqual(self.run_check("reply", second, "spouse", sha), (2, "owner-reply-used"))
        self.assertEqual(len(self.spent()), 2)

    def test_owner_reply_must_match_owner_reply_room_hash_time_and_be_ok(self) -> None:
        sha = "c" * 64
        other = hashlib.sha256(b"another body").hexdigest()
        cases = [
            ("wrong alias", dict(alias="family"), "owner-reply-mismatch"),
            ("wrong hash", dict(sha=other), "owner-reply-mismatch"),
            ("not the owner", dict(author="206"), "owner-reply"),
            ("not a reply", dict(reply_to=False), "owner-reply"),
            ("a forward of the confirm, not a reply", dict(kind=0), "owner-reply"),
            ("stale", dict(age=check.REPLY_AGE + 1), "owner-reply-stale"),
            ("negative words", dict(reply="아니 보내지 마"), "owner-reply-negative"),
            ("confirm by another poster", dict(poster="207"), "owner-reply-mismatch"),
            ("confirm by the vault card bot", dict(poster=CARD_BOT), "owner-reply-mismatch"),
            ("confirm edited after posting", dict(edited=True), "owner-reply-mismatch"),
            ("confirm posted after the reply", dict(asked_age=30), "owner-reply-stale"),
            ("confirm older than the window", dict(asked_age=check.REPLY_AGE + 1), "owner-reply-stale"),
            ("hash agrees in its first 16 hex only", dict(sha=sha[:16] + "0" * 48), "owner-reply-mismatch"),
            ("hash on the first line, not the last", dict(content=f"spouse 에 이렇게 보낼게: `{sha}`\n저녁 답"),
             "owner-reply-mismatch"),
            ("alias not on the first line", dict(content=f"확인\nspouse 에 이렇게 보낼게: 저녁 답\n`{sha}`"),
             "owner-reply-mismatch"),
            ("hash not inline code", dict(content=f"spouse 에 이렇게 보낼게: 저녁 답\n{sha}"), "owner-reply-mismatch"),
        ]
        for label, change, code in cases:
            with self.subTest(label):
                args = {"alias": "spouse", "sha": sha, **change}
                reply = self.confirm(args.pop("alias"), args.pop("sha"), **args)
                self.assertEqual(self.run_check("reply", reply, "spouse", sha), (2, code))
        self.reactions["301", quote("⛔"), "0"] = [OWNER]
        self.assertEqual(self.run_check("reply", self.confirm("spouse", sha), "spouse", sha), (2, "owner-reply-negative"))
        self.assertEqual(self.spent(), [])

    def test_a_slow_discord_hits_the_deadline_and_spends_nothing(self) -> None:
        # Time is the behaviour under test: one bound over every read of the check.
        self.patch(DEADLINE=1)
        reply = self.confirm("spouse", "d" * 64)
        self.stall = True
        started = time.monotonic()
        self.assertEqual(self.run_check("reply", reply, "spouse", "d" * 64), (2, "owner-reply-late"))
        # Ended by the deadline, not by Discord answering (the stalled answer comes after 5 s).
        self.assertLess(time.monotonic() - started, 3)
        self.assertEqual(self.spent(), [])

    def test_a_sent_files_confirm_names_the_file(self) -> None:
        sha = "f" * 64
        reply = self.confirm("spouse", sha, content=f"spouse 에 이렇게 보낼게: 사진\n파일: 다른 이름.png\n`{sha}`")
        self.assertEqual(self.run_check("reply", reply, "spouse", sha, "저녁 사진.png"), (2, "owner-reply-mismatch"))
        reply = self.confirm("spouse", sha, ids=("311", "312"), content=f"spouse 에 이렇게 보낼게: 사진\n파일: 저녁 사진.png\n`{sha}`")
        self.assertEqual(self.run_check("reply", reply, "spouse", sha, "저녁 사진.png"), (0, ""))

    def test_nothing_is_spent_at_or_after_the_callers_deadline(self) -> None:
        sha = "9" * 64
        reply = self.confirm("spouse", sha)
        self.assertEqual(self.run_check("--until", f"{time.time() - 1:.3f}", "reply", reply, "spouse", sha), (2, "late"))
        self.assertEqual(self.run_check("--until", "soon", "reply", reply, "spouse", sha), (2, "config"))
        self.assertEqual(self.spent(), [])
        self.assertEqual(self.run_check("--until", f"{time.time() + 30:.3f}", "reply", reply, "spouse", sha), (0, ""))

    def test_bad_words_are_refused_before_any_read(self) -> None:
        for words in (("reply", "x", "spouse", "e" * 64), ("reply", "302", "Bad", "e" * 64), ("reply", "302", "spouse", "e"),
                      ("other",), ()):
            with self.subTest(words=words):
                self.assertEqual(self.run_check(*words)[0], 2)
        self.assertEqual(self.spent(), [])


if __name__ == "__main__":
    unittest.main()
