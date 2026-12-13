"""kakao-vault with fakes only: a recording kakao, a stand-in kakao-card-check and an abstract proof socket."""
from __future__ import annotations

import hashlib
import importlib.util
import io
import json
import os
import pwd
import socket
import sys
import tempfile
import threading
import unittest
import unittest.mock
from pathlib import Path

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("kakao_vault", HERE / "kakao-vault.py")
assert spec and spec.loader
vault = sys.modules["kakao_vault"] = importlib.util.module_from_spec(spec)
spec.loader.exec_module(vault)

NOW = 1_796_000_000.0
FAMILY, SPOUSE, OTHER, ASKED = "918273645", "564738291", "102938475", "675849302"
MARKER = "MARKER-본문-7f3a"
LINK = "https://discord.com/channels/1/2/3"
KAKAO = """import hashlib, json, sys, tarfile
from pathlib import Path
log, args = sys.argv[1], sys.argv[2:]
entry = {"argv": args}
if args[:2] == ["message", "upload-tar"]:
    with tarfile.open(fileobj=sys.stdin.buffer, mode="r|") as archive:
        entry["files"] = [[m.name, hashlib.sha256(archive.extractfile(m).read()).hexdigest()] for m in archive]
with open(log, "a") as f:
    f.write(json.dumps(entry) + "\\n")
if args[:2] == ["message", "list"]:
    print("fake list of", args[2])
if args[:2] == ["chat", "list"] and Path(log + ".rooms").exists():
    print(Path(log + ".rooms").read_text())
sys.exit(1 if Path(log + ".fail").exists() else 0)
"""
# kakao-card-check as kakao-vault sees it: argv in, ok (exit 0) or one refusal code out.
CHECKER = """import json, sys
from pathlib import Path
out = Path(sys.argv[1])
out.write_text(json.dumps(sys.argv[2:]))
answer = Path(str(out) + ".answer")
text = answer.read_text() if answer.exists() else "card"
if text != "ok":
    print(text)
sys.exit(0 if text == "ok" else 2)
"""


class Watcher:
    """The watcher's proof socket: answers {chat, log, text} with the row it holds."""

    def __init__(self, name: str) -> None:
        self.rows: dict[str, dict] = {}
        self.server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.server.bind("\0" + name)
        self.server.listen(8)
        self.thread = threading.Thread(target=self.serve)
        self.thread.start()

    def serve(self) -> None:
        while True:
            try:
                conn, _ = self.server.accept()
            except OSError:
                return
            with conn:
                data = b""
                while not data.endswith(b"\n"):
                    chunk = conn.recv(4096)
                    if not chunk:
                        break
                    data += chunk
                if not data:
                    continue  # a client that refused this peer hangs up without asking
                request = json.loads(data)
                conn.sendall(json.dumps(self.rows.get(f"{request['chat']}/{request['log']}", {"found": False})).encode() + b"\n")

    def close(self) -> None:
        self.server.shutdown(socket.SHUT_RDWR)
        self.server.close()
        self.thread.join(timeout=5)


def shown(name: str) -> str:
    """The name a sent file arrives under: any valid name with the outbox file's extension."""
    return f"저녁 사진 (1).{name.rsplit('.', 1)[1]}"


class VaultFixture(unittest.TestCase):
    def setUp(self) -> None:
        self.root = root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        for name in ("drafts", "outbox", "state"):
            (root / name).mkdir()
        self.sent = root / "sent.jsonl"
        self.card = root / "card.json"
        (root / "kakao.py").write_text(KAKAO)
        (root / "checker.py").write_text(CHECKER)
        self.triggers = root / "kakao-replay.log"
        self.log = root / "reply.jsonl"
        for path in (self.triggers, self.log):
            path.touch(mode=0o600)
        socket_name = f"kakao-vault-test-{os.getpid()}-{id(self)}"
        self.patch(ROOMS=root / "reply-rooms.json", DRAFTS=root / "drafts", OUTBOX=root / "outbox",
                   SCRATCH=root / "state", TRIGGERS=self.triggers, LOG=self.log, PROOF_SOCKET=socket_name,
                   CONFIG_OWNER=os.getuid(), WATCHER_UID=None,
                   KAKAO=[sys.executable, "-I", str(root / "kakao.py"), str(self.sent)],
                   DISCORD_CHECK=[sys.executable, "-I", str(root / "checker.py"), str(self.card)])
        # D-K1: a former family room is a standing room now; the spouse rule is a confirm room or author.
        self.allow({"family": {"chat": FAMILY, "class": "standing"}, "spouse": {"chat": SPOUSE, "class": "confirm"},
                    "other": {"chat": OTHER, "class": "standing"}}, ["77"], [ASKED])
        self.watcher = Watcher(socket_name)
        self.addCleanup(self.watcher.close)

    def patch(self, **values: object) -> None:
        for key, value in values.items():
            self.addCleanup(setattr, vault, key, getattr(vault, key))
            setattr(vault, key, value)

    def allow(self, rooms: dict, authors: list[str] | None = None, asked: list[str] | None = None) -> None:
        path = self.root / "reply-rooms.json"
        path.write_text(json.dumps({"rooms": rooms, "confirm_authors": authors or [], "ask_rooms": asked or []}))
        path.chmod(0o640)

    def checker_words(self) -> list[str]:
        """kakao-card-check's words after the caller's absolute deadline, which is kakao-vault's start + 7.5 s at most."""
        words = json.loads(self.card.read_bytes())
        self.assertEqual(words[0], "--until")
        self.assertLessEqual(float(words[1]), vault.START + vault.CHECK_TIMEOUT - vault.SPEND_MARGIN + 0.001)
        return words[2:]

    def approve_cards(self, answer: str = "ok") -> None:
        Path(str(self.card) + ".answer").write_text(answer)

    def draft(self, text: str | bytes) -> str:
        data = text.encode() if isinstance(text, str) else text
        sha = hashlib.sha256(data).hexdigest()
        (self.root / "drafts" / f"{sha}.txt").write_bytes(data)
        return sha

    def file(self, data: bytes, ext: str = "jpg") -> str:
        name = f"{hashlib.sha256(data).hexdigest()}.{ext}"
        (self.root / "outbox" / name).write_bytes(data)
        return name

    def name_call(self, chat: str, log: str, *, age: float = 60, mention: bool | None = True, author: str = "55") -> str:
        row = {"found": True, "chat": chat, "log": log, "author_id": author, "author_kind": "member",
               "sent_at": NOW - age, "quoted": False}
        if mention is not None:
            row["mentions_self"] = mention
        self.watcher.rows[f"{chat}/{log}"] = row
        return f"kakao:{chat}/{log}"

    def call(self, *words: str, stdin: bytes = b"", now: float = NOW) -> tuple[int, str]:
        out, err = io.BytesIO(), io.BytesIO()
        rc = vault.main(list(words), io.BytesIO(stdin), out, err, clock=lambda: now)
        return rc, (out.getvalue() + err.getvalue()).decode().strip()

    def check(self, name: str, args: list[str], proof: str) -> tuple[int, str]:
        request = {"account": pwd.getpwuid(os.geteuid()).pw_name, "caller_uid": 1001, "name": name,
                   "args": args, "proof": proof}
        return self.call("--check", stdin=json.dumps(request).encode())

    def reply(self, alias: str, text: str, proof: str) -> tuple[int, str]:
        """The wrapper's order: the checker approves, then the helper runs."""
        sha = self.draft(text)
        rc, line = self.check("kakao.reply", [alias, sha], proof)
        return (rc, line) if rc else self.call("--send", alias, sha)

    def sends(self) -> list[dict]:
        return [json.loads(line) for line in self.sent.read_text().splitlines()] if self.sent.exists() else []


class KakaoVaultTests(VaultFixture):
    def test_empty_allow_list_refuses_every_send(self) -> None:
        self.allow({})
        self.approve_cards()
        sha, name = self.draft("hi"), self.file(b"photo")
        for request, args in (("kakao.reply", ["family", sha]), ("kakao.send-file", ["family", name, shown(name)]),
                              ("kakao.leave", ["family"])):
            with self.subTest(request=request):
                self.assertEqual(self.check(request, args, LINK), (2, "KAKAO_VAULT_REFUSED room-not-allowed"))
        for words in (("--send", "family", sha), ("--send-file", "family", name, shown(name)), ("--leave", "family")):
            self.assertEqual(self.call(*words), (2, "KAKAO_VAULT_REFUSED room-not-allowed"))
        self.assertEqual((self.sends(), self.card.exists()), ([], False))

    def test_name_call_in_a_former_family_room_sends_once(self) -> None:
        proof = self.name_call(FAMILY, "41")
        sha = self.draft("-n 밥 먹었어")
        self.assertEqual(self.check("kakao.reply", ["family", sha], proof), (0, ""))
        self.assertEqual(self.call("--send", "family", sha), (0, "KAKAO_VAULT_DONE send family"))
        # The body is an operand after `--`, even when it looks like an option.
        self.assertEqual(self.sends(), [{"argv": ["message", "send", "--", FAMILY, "-n 밥 먹었어"]}])
        self.assertFalse((self.root / "drafts" / f"{sha}.txt").exists())
        self.assertEqual(self.reply("family", "again", proof), (2, "KAKAO_VAULT_REFUSED trigger-used"))
        self.assertEqual((len(self.sends()), self.triggers.read_text()), (1, f"{FAMILY}/41\n"))

    def test_replies_have_no_count_limit(self) -> None:
        for i in range(40):
            self.assertEqual(self.reply("family", f"답 {i}", self.name_call(FAMILY, str(100 + i)))[0], 0, i)
        self.assertEqual(len(self.sends()), 40)

    def test_spouse_confirm_room_takes_only_an_owner_card(self) -> None:
        proof = self.name_call(SPOUSE, "42")
        self.assertEqual(self.reply("spouse", "네", proof), (2, "KAKAO_VAULT_REFUSED spouse-confirm-required"))
        self.assertEqual((self.sends(), self.card.exists(), self.triggers.read_text()), ([], False, ""))
        self.approve_cards()
        self.assertEqual(self.reply("spouse", "네", LINK)[0], 0)
        self.assertEqual(self.sends(), [{"argv": ["message", "send", "--", SPOUSE, "네"]}])

    def test_name_call_by_a_confirm_author_takes_only_an_owner_card(self) -> None:
        proof = self.name_call(FAMILY, "43", author="77")
        self.assertEqual(self.reply("family", "네", proof), (2, "KAKAO_VAULT_REFUSED spouse-confirm-required"))
        self.assertEqual((self.sends(), self.triggers.read_text()), ([], ""))

    def test_owner_card_gets_the_exact_request_and_its_refusal_stops_the_send(self) -> None:
        sha = self.draft("카드 답")
        self.assertEqual(self.check("kakao.reply", ["other", sha], LINK), (2, "KAKAO_VAULT_REFUSED card"))
        self.assertEqual(self.checker_words(), ["card", "kakao.reply", LINK, "other", sha])
        self.assertFalse((self.root / "drafts" / f"{sha}.txt").exists())  # a refused check removes the draft
        self.approve_cards()
        sha = self.draft("카드 답")
        self.assertEqual(self.check("kakao.reply", ["other", sha], LINK), (0, ""))
        self.assertTrue((self.root / "drafts" / f"{sha}.txt").exists())
        self.assertEqual(self.sends(), [])

    def test_bad_name_calls_are_refused_without_spending_anything(self) -> None:
        cases = [
            (self.name_call(FAMILY, "51", age=vault.TRIGGER_AGE + 1), "trigger-stale"),
            (self.name_call(FAMILY, "52", mention=False), "trigger-not-mention"),
            (self.name_call(FAMILY, "53", mention=None), "trigger-not-mention"),  # a watcher from before the field
            (f"kakao:{FAMILY}/54", "trigger-not-found"),
            (self.name_call(OTHER, "55"), "trigger-not-found"),  # a name-call in another room
            ("kakao:x/1", "trigger-not-found"),
        ]
        for proof, code in cases:
            with self.subTest(code=code, proof=proof):
                self.assertEqual(self.reply("family", "hi", proof), (2, f"KAKAO_VAULT_REFUSED {code}"))
        self.patch(WATCHER_UID=os.geteuid() + 1)
        self.assertEqual(self.reply("family", "hi", self.name_call(FAMILY, "56")), (2, "KAKAO_VAULT_REFUSED watcher"))
        self.patch(WATCHER_UID=None, PROOF_SOCKET="kakao-vault-test-nobody")
        self.assertEqual(self.reply("family", "hi", self.name_call(FAMILY, "57")), (2, "KAKAO_VAULT_REFUSED watcher"))
        self.assertEqual((self.sends(), self.triggers.read_text(), self.card.exists()), ([], "", False))

    def test_drafts_must_be_the_named_plain_text(self) -> None:
        proof = self.name_call(FAMILY, "61")

        def checked(sha: str) -> tuple[int, str]:
            return self.check("kakao.reply", ["family", sha], proof)

        self.assertEqual(checked("0" * 64), (2, "KAKAO_VAULT_REFUSED draft-missing"))
        sha = self.draft("원래 글")
        (self.root / "drafts" / f"{sha}.txt").write_text("바꾼 글")
        self.assertEqual(checked(sha), (2, "KAKAO_VAULT_REFUSED draft-hash"))
        self.assertFalse((self.root / "drafts" / f"{sha}.txt").exists())  # a refused check removes the draft
        target = self.root / "elsewhere.txt"
        target.write_text("링크")
        link_sha = hashlib.sha256(target.read_bytes()).hexdigest()
        (self.root / "drafts" / f"{link_sha}.txt").symlink_to(target)
        self.assertEqual(checked(link_sha), (2, "KAKAO_VAULT_REFUSED draft-hash"))
        self.assertTrue(target.exists())  # only the link is removed, never what it points to
        self.assertEqual(checked(self.draft("가" * 2001)), (2, "KAKAO_VAULT_REFUSED draft-size"))
        self.assertEqual(checked(self.draft(" \n")), (2, "KAKAO_VAULT_REFUSED draft-size"))
        self.assertEqual(checked(self.draft(b"\xff\xfe")), (2, "KAKAO_VAULT_REFUSED draft-encoding"))
        (self.root / "drafts" / f"{sha}.txt").write_text("바꾼 글")
        self.assertEqual(self.call("--send", "family", sha), (2, "KAKAO_VAULT_REFUSED draft-hash"))
        self.assertFalse((self.root / "drafts" / f"{sha}.txt").exists())  # a refused draft is removed too
        self.assertEqual((self.sends(), self.triggers.read_text()), ([], ""))

    def test_send_file_uploads_the_hashed_copy_once(self) -> None:
        data = b"\x89PNG fake photo bytes"
        name = self.file(data, "png")
        proof = self.name_call(FAMILY, "62")
        self.assertEqual(self.check("kakao.send-file", ["family", name, shown(name)], proof), (0, ""))
        self.assertEqual(self.call("--send-file", "family", name, shown(name)), (0, "KAKAO_VAULT_DONE send-file family"))
        self.assertEqual(self.sends(), [{"argv": ["message", "upload-tar", FAMILY],
                                         "files": [[shown(name), hashlib.sha256(data).hexdigest()]]}])
        self.assertEqual(list((self.root / "outbox").iterdir()), [])
        self.assertEqual(list((self.root / "state").iterdir()), [])
        again = self.file(b"another photo")
        self.assertEqual(self.check("kakao.send-file", ["family", again, shown(again)], proof), (2, "KAKAO_VAULT_REFUSED trigger-used"))
        self.assertEqual(list((self.root / "outbox").iterdir()), [])  # a refused upload does not stay in the outbox

    def test_send_file_refuses_a_swapped_missing_or_linked_file(self) -> None:
        name = self.file(b"approved bytes")
        (self.root / "outbox" / name).write_bytes(b"swapped after approval")
        self.assertEqual(self.call("--send-file", "family", name, shown(name)), (2, "KAKAO_VAULT_REFUSED file-hash"))
        self.assertEqual(self.call("--send-file", "family", "0" * 64 + ".jpg", "사진.jpg"), (2, "KAKAO_VAULT_REFUSED file-missing"))
        target = self.root / "secret.jpg"
        target.write_bytes(b"not in the outbox")
        linked = hashlib.sha256(target.read_bytes()).hexdigest() + ".jpg"
        (self.root / "outbox" / linked).symlink_to(target)
        self.assertEqual(self.call("--send-file", "family", linked, shown(linked)), (2, "KAKAO_VAULT_REFUSED file-hash"))
        self.assertEqual(self.call("--send-file", "family", self.file(b""), "빈 사진.jpg"), (2, "KAKAO_VAULT_REFUSED file-size"))
        self.assertEqual(self.sends(), [])

    def test_leave_takes_only_an_owner_card(self) -> None:
        self.assertEqual(self.check("kakao.leave", ["family"], self.name_call(FAMILY, "63")),
                         (2, "KAKAO_VAULT_REFUSED owner-card-required"))
        self.approve_cards()
        self.assertEqual(self.check("kakao.leave", ["family"], LINK), (0, ""))
        self.assertEqual(self.call("--leave", "family"), (0, "KAKAO_VAULT_DONE leave family"))
        self.assertEqual(self.sends(), [{"argv": ["chat", "leave", FAMILY]}])

    def test_reads_keep_the_owners_ask_rooms_for_an_owner_card(self) -> None:
        self.assertEqual(self.call("--read", FAMILY, "20"), (0, f"fake list of {FAMILY}"))
        self.assertEqual(self.call("--read", ASKED, "20"), (2, "KAKAO_VAULT_REFUSED owner-ask-required"))
        self.assertEqual(self.check("kakao.read-asked", [ASKED, "20"], self.name_call(ASKED, "64")),
                         (2, "KAKAO_VAULT_REFUSED owner-card-required"))
        self.approve_cards()
        self.assertEqual(self.check("kakao.read-asked", [ASKED, "20"], LINK), (0, ""))
        self.assertEqual(self.call("--read-asked", ASKED, "20"), (0, f"fake list of {ASKED}"))
        self.assertEqual([entry["argv"] for entry in self.sends()],
                         [["message", "list", FAMILY, "-n", "20"], ["message", "list", ASKED, "-n", "20"]])

    def test_members_and_read_marks_keep_the_owners_ask_rooms_for_an_owner_card(self) -> None:
        self.assertEqual(self.call("--members", FAMILY)[0], 0)
        self.assertEqual(self.call("--mark-read", FAMILY, "7")[0], 0)
        for words in (("--members", ASKED), ("--mark-read", ASKED, "7")):
            with self.subTest(words=words):
                self.assertEqual(self.call(*words), (2, "KAKAO_VAULT_REFUSED owner-ask-required"))
        for name, args in (("kakao.members-asked", [ASKED]), ("kakao.mark-read-asked", [ASKED, "7"])):
            with self.subTest(name=name):
                self.assertEqual(self.check(name, args, LINK), (2, "KAKAO_VAULT_REFUSED card"))
        self.approve_cards()
        self.assertEqual(self.check("kakao.members-asked", [ASKED], LINK), (0, ""))
        self.assertEqual(self.call("--members-asked", ASKED)[0], 0)
        self.assertEqual(self.call("--mark-read-asked", ASKED, "7")[0], 0)
        self.assertEqual([entry["argv"] for entry in self.sends()],
                         [["member", "list", FAMILY], ["message", "mark-read", FAMILY, "7"],
                          ["member", "list", ASKED], ["message", "mark-read", ASKED, "7"]])

    def test_failed_kakao_call_is_reported(self) -> None:
        Path(str(self.sent) + ".fail").touch()
        self.assertEqual(self.call("--send", "family", self.draft("x")), (1, "KAKAO_VAULT_FAILED send family"))
        self.assertEqual(json.loads(self.log.read_text().splitlines()[-1])["result"], "failed")

    def test_log_holds_no_body_chat_id_or_link(self) -> None:
        self.approve_cards()
        self.reply("family", MARKER, self.name_call(FAMILY, "81"))
        self.reply("spouse", MARKER + " 2", LINK)
        self.reply("spouse", MARKER + " 3", self.name_call(SPOUSE, "82"))
        name = self.file(MARKER.encode())
        self.check("kakao.send-file", ["other", name, shown(name)], LINK)
        self.call("--send-file", "other", name, shown(name))
        self.call("--read", FAMILY, "5")
        text = self.log.read_text()
        self.assertEqual(len(self.sends()), 4)
        for secret in (MARKER, FAMILY, SPOUSE, OTHER, LINK, "kakao:"):
            self.assertNotIn(secret, text)
        rows = [json.loads(line) for line in text.splitlines()]
        self.assertLessEqual({key for row in rows for key in row},
                             {"time", "step", "alias", "sha", "chars", "bytes", "evidence", "result"})

    def test_unwritable_audit_log_refuses_before_anything(self) -> None:
        self.log.chmod(0o644)
        self.assertEqual(self.reply("family", "x", self.name_call(FAMILY, "91")), (2, "KAKAO_VAULT_REFUSED audit"))
        self.assertEqual((self.sends(), self.triggers.read_text()), ([], ""))

    def test_allow_list_must_be_root_owned_and_well_formed(self) -> None:
        sha = self.draft("x")
        for bad in ({"rooms": {"family": {"chat": FAMILY, "class": "family"}}, "confirm_authors": [], "ask_rooms": []},
                    {"rooms": {}}, {"rooms": {"Bad Alias": {"chat": "1", "class": "standing"}},
                                    "confirm_authors": [], "ask_rooms": []}):
            with self.subTest(bad=bad):
                (self.root / "reply-rooms.json").write_text(json.dumps(bad))
                self.assertEqual(self.call("--send", "family", sha), (2, "KAKAO_VAULT_REFUSED config"))
        self.allow({"family": {"chat": FAMILY, "class": "standing"}})
        self.patch(CONFIG_OWNER=os.getuid() + 1)
        self.assertEqual(self.call("--send", "family", self.draft("y")), (2, "KAKAO_VAULT_REFUSED config"))
        self.assertEqual(self.sends(), [])


class FileNameAndRoomsTests(VaultFixture):
    def test_a_sent_file_needs_a_plain_name_with_its_own_extension(self) -> None:
        self.approve_cards()
        name = self.file(b"\x89PNG photo", "png")
        for display in ("../x.png", "-x.png", ".x.png", "x.jpg", "x", "a/b.png", "x" * 90 + ".png", "탭\t.png"):
            with self.subTest(display=display):
                self.file(b"\x89PNG photo", "png")
                self.assertEqual(self.check("kakao.send-file", ["family", name, display], LINK),
                                 (2, "KAKAO_VAULT_REFUSED file-name"))
                self.assertFalse((self.root / "outbox" / name).exists())  # a refused check removes the file
        self.file(b"\x89PNG photo", "png")
        self.assertEqual(self.call("--send-file", "family", name, "x.jpg"), (2, "KAKAO_VAULT_REFUSED file-name"))
        self.assertEqual(self.sends(), [])
        self.assertFalse(self.card.exists())

    def test_rooms_blank_the_last_message_of_an_ask_room(self) -> None:
        listed = [{"chat_id": FAMILY, "display_name": "가족", "last_message": {"message": "저녁 7시"}},
                  {"chat_id": int(ASKED), "display_name": "1:1", "last_message": {"message": MARKER}}]
        Path(str(self.sent) + ".rooms").write_text(json.dumps(listed, ensure_ascii=False))
        rc, out = self.call("--rooms")
        self.assertEqual(rc, 0)
        self.assertEqual(json.loads(out), [listed[0], {**listed[1], "last_message": None}])
        self.assertNotIn(MARKER, out)
        self.assertEqual(self.sends(), [{"argv": ["chat", "list", "--all"]}])

    def test_rooms_output_that_is_not_a_chat_list_is_refused(self) -> None:
        for text in ("not json", json.dumps({"chats": []}), json.dumps([1, 2])):
            with self.subTest(text=text):
                Path(str(self.sent) + ".rooms").write_text(text)
                self.assertEqual(self.call("--rooms"), (2, "KAKAO_VAULT_REFUSED rooms-format"))


class OwnerReplyBasisTests(VaultFixture):
    """The owner reply as kakao-vault hands it to kakao-card-check: ids, alias and hash in, a code out."""

    def test_reply_and_send_file_pass_the_reply_id_alias_and_hash(self) -> None:
        self.approve_cards()
        sha = self.draft("형수님 저녁 7시 괜찮대요")
        self.assertEqual(self.check("kakao.reply", ["spouse", sha], "reply:302"), (0, ""))
        self.assertEqual(self.checker_words(), ["reply", "302", "spouse", sha])
        self.assertEqual(self.call("--send", "spouse", sha)[0], 0)
        name = self.file(b"\x89PNG photo")
        self.assertEqual(self.check("kakao.send-file", ["family", name, shown(name)], "reply:303"), (0, ""))
        self.assertEqual(self.checker_words(), ["reply", "303", "family", name[:64], shown(name)])
        self.assertEqual(json.loads(self.log.read_text().splitlines()[0])["evidence"], "owner-reply")

    def test_the_helpers_code_is_kept_and_anything_else_is_owner_reply(self) -> None:
        for answer, code in (("owner-reply-used", "owner-reply-used"), ("owner-reply-late", "owner-reply-late"),
                             ("no-vault-card-bot", "no-vault-card-bot"), ("Traceback token=abc", "owner-reply")):
            with self.subTest(answer=answer):
                self.approve_cards(answer)
                sha = self.draft(f"답 {answer}")
                self.assertEqual(self.check("kakao.reply", ["spouse", sha], "reply:302"), (2, f"KAKAO_VAULT_REFUSED {code}"))
                self.assertFalse((self.root / "drafts" / f"{sha}.txt").exists())
        self.assertNotIn("token", self.log.read_text())

    def test_owner_reply_is_not_a_basis_for_leave_or_reads(self) -> None:
        self.approve_cards()
        for name, args in (("kakao.leave", ["spouse"]), ("kakao.read-asked", [ASKED, "20"]), ("kakao.members-asked", [ASKED]),
                           ("kakao.mark-read-asked", [ASKED, "7"])):
            with self.subTest(name=name):
                self.assertEqual(self.check(name, args, "reply:302"), (2, "KAKAO_VAULT_REFUSED owner-card-required"))
        self.assertEqual(self.check("kakao.reply", ["spouse", self.draft("x")], "reply:abc"), (2, "KAKAO_VAULT_REFUSED owner-reply"))
        self.assertFalse(self.card.exists())


if __name__ == "__main__":
    unittest.main()
