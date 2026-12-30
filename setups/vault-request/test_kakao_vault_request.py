"""kakao.* vault requests: parity with okdori's line, the root installer, and the wrapper -> kakao-vault -> Discord
card chain, all with fakes (loopback Discord, a recording kakao, temporary roots)."""

import hashlib
import importlib.util
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tarfile
import tempfile
import threading
import unittest
import unittest.mock

import test_check_card_discord
import test_vault_request

HERE = Path(__file__).resolve().parent
KAKAO_SYSTEM = HERE.parents[1] / "skills/dori-mode/setups/discord-aoe/kakao-system"
spec = importlib.util.spec_from_file_location("root_vault_kakao_reply", HERE / "root-vault-kakao-reply.py")
assert spec and spec.loader
installer = sys.modules["root_vault_kakao_reply"] = importlib.util.module_from_spec(spec)
spec.loader.exec_module(installer)

FAMILY = "918273645"
SENDER = """import json, sys
with open(sys.argv[1], "a") as f:
    f.write(json.dumps(sys.argv[2:]) + "\\n")
if sys.argv[2:4] == ["message", "list"]:
    print("fake list of", sys.argv[4])
"""
BOOT = """
import json, runpy, sys
from pathlib import Path
script, settings, *words = sys.argv[1:]
main = runpy.run_path(script, run_name="kakao_vault")["main"]
values = json.loads(Path(settings).read_text())
main.__globals__.update({k: Path(v) if isinstance(v, str) and v.startswith("/") else v for k, v in values.items()})
raise SystemExit(main(words, sys.stdin.buffer, sys.stdout.buffer, sys.stderr.buffer))
"""

# kakao-card-check as sudo -u dori-vault would run it, reading the loopback Discord of test_check_card_discord.
CHECK_BOOT = """
import http.client, json, runpy, sys
from pathlib import Path
from unittest.mock import patch
script, settings, port, *words = sys.argv[1:]
main = runpy.run_path(script, run_name="kakao_card_check")["main"]
values = json.loads(Path(settings).read_text())
main.__globals__.update({k: Path(v) if isinstance(v, str) and v.startswith("/") else v for k, v in values.items()})
connect = lambda host, timeout: http.client.HTTPConnection("127.0.0.1", int(port), timeout=timeout)
with patch("http.client.HTTPSConnection", connect):
    raise SystemExit(main(words, sys.stdout.buffer))
"""


class ParityTests(unittest.TestCase):
    def test_every_kakao_subcommand_okdori_reaches_is_one_vault_request(self) -> None:
        allowed = installer.kakao_commands((KAKAO_SYSTEM / "kakao.py").read_bytes())
        self.assertEqual(allowed, set(installer.PARITY) | installer.USAGE_ONLY)
        self.assertEqual(set(installer.REQUESTS), set(installer.PARITY.values())
                         | {"kakao.read-asked", "kakao.members-asked", "kakao.mark-read-asked"})
        helper_flag = {"kakao.read": "--read", "kakao.reply": "--send", "kakao.send-file": "--send-file",
                       "kakao.leave": "--leave", "kakao.members": "--members", "kakao.mark-read": "--mark-read",
                       "kakao.rooms": "--rooms"}
        for command, name in installer.PARITY.items():
            with self.subTest(name=name):
                argv = installer.REQUESTS[name]["argv"]
                if argv[0] == installer.KAKAO_BIN:
                    self.assertEqual(tuple(argv[1:1 + len(command)]), command)
                else:
                    self.assertEqual(argv[:2], [installer.VAULT_BIN, helper_flag[name]])

    def test_sends_need_a_card_and_reads_do_not(self) -> None:
        kinds = {name: entry["kind"] for name, entry in installer.REQUESTS.items()}
        self.assertEqual({name for name, kind in kinds.items() if kind == "write-outside"},
                         {"kakao.reply", "kakao.send-file", "kakao.leave", "kakao.read-asked", "kakao.members-asked",
                          "kakao.mark-read-asked"})

    def test_a_subcommand_added_to_kakao_shows_as_a_parity_gap(self) -> None:
        source = (KAKAO_SYSTEM / "kakao.py").read_bytes().replace(b'("member", "list")}', b'("member", "list"), ("message", "delete")}')
        self.assertIn(("message", "delete"), installer.kakao_commands(source) - set(installer.PARITY))


APPROVAL = "1580300000000000001"


class InstallerTests(unittest.TestCase):
    def setUp(self) -> None:
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        uid, gid = os.getuid(), os.getgid()
        self.ids = installer.Ids(uid, gid, uid, gid, uid, gid, uid, gid)
        for path in ("etc/dori-kakao", "etc/sudoers.d", "etc/dori-vault", "opt/dori-kakao/bin", "usr/local/bin",
                     "usr/local/libexec/dori-vault",
                     "var/lib/dori-kakao/state", "var/log/dori-vault", "var/lib/dori-kakao-out",
                     "opt/dori-kakao/src/setups/discord-aoe"):
            (self.root / path).mkdir(parents=True)
        (self.root / installer.WATCH_SRC / "setups/discord-aoe/kakao-proof.ts").write_text("// old watcher\n")
        (self.root / installer.WATCH_SRC / installer.WATCH_FILE).write_text("// old watch loop\n")
        (self.root / installer.WATCH_LOG).write_text("KAKAO_PROOF_READY dori-kakao-proof\n")
        (self.root / installer.WRAPPER).write_bytes(b"old wrapper")
        (self.root / installer.WRAPPER).chmod(0o755)
        self.stage = self.root / "stage"
        self.stage.mkdir()
        (self.stage / "vault-request.before").write_bytes(b"old wrapper")
        (self.stage / "vault-request.before").chmod(0o644)
        new_tree = self.root / "new-tree"
        (new_tree / "setups/discord-aoe").mkdir(parents=True)
        (new_tree / "setups/discord-aoe/kakao-proof.ts").write_text("// new watcher\n")
        (new_tree / installer.WATCH_FILE).write_text("// new watch loop\n")
        for part in installer.WATCH_PARTS:
            (new_tree / part).write_text(f"// new {part.name}\n")
        self.says = "KAKAO_PROOF_READY dori-kakao-proof\n2026-12-30T00:00:00.000Z KAKAO_SESSION_UP held\n"
        with tarfile.open(self.stage / "dori-mode-src.tar", "w") as archive:
            archive.add(new_tree / "setups", arcname="setups")
        self.enterContext(unittest.mock.patch.dict(installer.PINS, {
            "vault-request.before": hashlib.sha256(b"old wrapper").hexdigest(),
            "vault-request": hashlib.sha256(b"new wrapper").hexdigest(),
            "kakao-card-check": hashlib.sha256(b"check").hexdigest()}))
        self.enterContext(unittest.mock.patch.object(installer, "WATCH_RELEASE_BEFORE", hashlib.sha256(b"// old watch loop\n").hexdigest()))
        self.enterContext(unittest.mock.patch.object(installer, "WATCH_T5Q", hashlib.sha256(b"// t5q watch loop\n").hexdigest()))
        self.rotate = False
        (self.stage / installer.TREE_FILE).write_text(installer.tree(new_tree) + "\n")
        (self.stage / installer.TREE_FILE).chmod(0o644)
        self.reports = True
        (self.root / "etc/dori-kakao/dori.env").write_text("DORI_KAKAO_SELF_ID=secret-self-4242\nDORI_KAKAO_MENTION=짱도리\n")
        (self.root / "etc/dori-kakao/config.json").write_text(json.dumps({"rooms": {"a": "secret-room-9191"}}))
        (self.root / installer.OKDORI_SUDO).write_text("okdori ALL=(dori-kakao) NOPASSWD: /opt/dori-kakao/bin/kakao\n")
        (self.root / installer.KAKAO).write_bytes((KAKAO_SYSTEM / "kakao.py").read_bytes())
        self.visudo: list[list[str]] = []
        self.lines: list[str] = []

    def run_fake(self, argv: list[str], as_kakao: bool = False) -> subprocess.CompletedProcess:
        """visudo, systemctl and the watcher's bun, as root runs them; a restart logs the proof socket coming up."""
        self.visudo.append(argv)
        if argv[:2] == ["/usr/bin/systemctl", "restart"]:
            log_path = self.root / installer.WATCH_LOG
            if self.rotate:  # logrotate during the restart: a new, shorter file
                log_path.rename(log_path.with_suffix(".log.1"))
            with open(log_path, "a") as log:
                one_login = (self.root / installer.WATCH_SRC / installer.WATCH_PARTS[0]).exists()
                log.write(self.says if one_login else "KAKAO_PROOF_READY dori-kakao-proof\n")
        if argv[0] == installer.BUN:
            self.assertTrue(as_kakao)
            return subprocess.CompletedProcess(argv, 0, json.dumps({"found": True, "mentions_self": self.reports}).encode(), b"")
        return subprocess.CompletedProcess(argv, 0, b"", b"")

    def proof_socket(self) -> None:
        """A stand-in for the watcher's socket under a test-only name (never the live dori-kakao-proof)."""
        name = f"kakao-installer-test-{os.getpid()}"
        self.enterContext(unittest.mock.patch.object(installer, "PROOF_SOCKET", name))
        server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        server.bind("\0" + name)
        server.listen(4)

        def serve() -> None:
            while True:
                try:
                    conn, _ = server.accept()
                except OSError:
                    return
                with conn:
                    conn.recv(4096)
                    conn.sendall(b'{"found": false}\n')

        thread = threading.Thread(target=serve)
        thread.start()
        self.addCleanup(thread.join, 5)
        self.addCleanup(server.close)
        self.addCleanup(server.shutdown, socket.SHUT_RDWR)

    def test_shape_shows_names_owner_mode_and_commands_never_values(self) -> None:
        installer.shape(self.root, self.lines.append)
        text = "\n".join(self.lines)
        self.assertIn("keys=DORI_KAKAO_SELF_ID,DORI_KAKAO_MENTION", text)
        self.assertIn("config.json file", text)
        self.assertIn("rule subject=okdori runas=dori-kakao commands=/opt/dori-kakao/bin/kakao(any args)", text)
        for value in ("secret-self-4242", "짱도리", "secret-room-9191"):
            self.assertNotIn(value, text)

    def test_parity_passes_for_okdoris_line_and_refuses_any_difference(self) -> None:
        installer.parity(self.root, self.lines.append)
        self.assertIn("PASS parity message send -> kakao.reply", self.lines)
        sudo = self.root / installer.OKDORI_SUDO
        for line, problem in (
                ("okdori ALL=(dori-kakao) NOPASSWD: /opt/dori-kakao/bin/kakao, /bin/sh\n", "sudo rules are"),
                ("okdori ALL=(dori-kakao) NOPASSWD: /opt/dori-kakao/bin/kakao message list\n", "fixed args")):
            with self.subTest(line=line):
                sudo.write_text(line)
                self.lines.clear()
                with self.assertRaises(installer.Stop):
                    installer.parity(self.root, self.lines.append)
                self.assertTrue(any(problem in l for l in self.lines if l.startswith("REFUSE parity")), self.lines)
        sudo.write_text("okdori ALL=(dori-kakao) NOPASSWD: /opt/dori-kakao/bin/kakao\n")
        kakao = self.root / installer.KAKAO
        kakao.write_bytes(kakao.read_bytes().replace(b'("member", "list")}', b'("member", "list"), ("message", "delete")}'))
        self.lines.clear()
        with self.assertRaises(installer.Stop):
            installer.parity(self.root, self.lines.append)
        self.assertIn("REFUSE parity: the line permits more than the vault requests: message delete", self.lines)

    def install(self, rooms: dict | None = None) -> None:
        installer.apply(self.root, self.ids, b"helper", b"check", b"new wrapper",
                        rooms or {"rooms": {}, "confirm_authors": [], "ask_rooms": []},
                        {"channel_id": installer.CONFIRM_CHANNEL, "bot_id": installer.ZZANG_BOT}, None, self.run_fake)

    def test_apply_writes_every_piece_and_no_discord_token_stays_in_dori_kakaos_reach(self) -> None:
        (self.root / installer.VAULT).mkdir(mode=0o700, parents=True)
        (self.root / installer.STALE_TOKEN).write_text("DISCORD_BOT_TOKEN=a-copy-from-an-earlier-round\n")
        self.install()
        self.assertFalse((self.root / installer.STALE_TOKEN).exists())
        modes = {path: oct((self.root / path).stat().st_mode & 0o7777) for path in (
            installer.HELPER, installer.DISCORD_CHECK, installer.ROOMS, installer.VAULT_CFG, installer.SUDO,
            installer.SUDO_CHECK, installer.VAULT, installer.LOGS / "reply.jsonl", *installer.SPOOLS)}
        self.assertEqual((modes[installer.SUDO], modes[installer.SUDO_CHECK]), ("0o440", "0o440"))
        self.assertEqual((modes[installer.DISCORD_CHECK], modes[installer.ROOMS]), ("0o755", "0o640"))
        self.assertEqual((self.root / installer.SUDO_CHECK).read_text(),
                         "dori-kakao ALL=(dori-vault) NOPASSWD: NOSETENV: /usr/local/libexec/dori-vault/kakao-card-check\n")
        self.assertEqual({modes[spool] for spool in installer.SPOOLS}, {"0o1730"})
        self.assertEqual((self.root / installer.SUDO).read_text(), installer.RULE)
        self.assertEqual(json.loads((self.root / installer.ROOMS).read_text())["rooms"], {})
        config = json.loads((self.root / installer.VAULT_CFG).read_text())
        self.assertEqual(config["requests"], installer.REQUESTS)
        self.assertEqual(config["card_checker"], [installer.VAULT_BIN, "--check"])
        self.assertEqual(config["owner_reply"], {"channel_id": "1555211347338199112", "bot_id": installer.ZZANG_BOT})
        self.assertEqual((config["redact_from"], "discord_card" in config), ([], False))
        self.assertEqual({n: e.get("timeout") for n, e in config["requests"].items() if "timeout" in e},
                         {"kakao.rooms": 120, "kakao.read": 120, "kakao.read-asked": 120, "kakao.send-file": 600})
        self.assertEqual((self.root / installer.WRAPPER).read_bytes(), b"new wrapper")
        self.assertTrue((self.root / installer.WRAPPER_MARK).exists())
        self.assertEqual([argv[1] for argv in self.visudo], ["-cqf", "-cqf", "-cq"])
        self.assertFalse(list((self.root / "etc/sudoers.d").glob(".*")))

    def test_a_refused_drop_in_leaves_nothing_enabling(self) -> None:
        def refuse(argv: list[str], as_kakao: bool = False) -> subprocess.CompletedProcess:
            return subprocess.CompletedProcess(argv, 1, b"", b"")
        with self.assertRaises(installer.Stop):
            installer.apply(self.root, self.ids, b"helper", b"check", b"new wrapper",
                            {"rooms": {}, "confirm_authors": [], "ask_rooms": []}, {}, None, refuse)
        for path in (installer.HELPER, installer.DISCORD_CHECK, installer.ROOMS, installer.VAULT_CFG, installer.SUDO,
                     installer.SUDO_CHECK, installer.WRAPPER_MARK):
            self.assertFalse((self.root / path).exists(), path)
        self.assertEqual((self.root / installer.WRAPPER).read_bytes(), b"old wrapper")
        self.assertFalse(list((self.root / "etc/sudoers.d").glob(".*")))

    def test_an_unknown_wrapper_is_never_replaced(self) -> None:
        (self.root / installer.WRAPPER).write_bytes(b"someone else's wrapper")
        with self.assertRaisesRegex(installer.Stop, "neither the pinned release"):
            self.install()
        self.assertEqual((self.root / installer.WRAPPER).read_bytes(), b"someone else's wrapper")

    def test_watcher_redeploy_swaps_the_tree_restarts_only_the_watcher_and_keeps_a_backup(self) -> None:
        self.proof_socket()
        installer.redeploy_watcher(self.root, self.ids, self.stage, self.run_fake, self.lines.append)
        self.assertEqual((self.root / installer.WATCH_SRC / "setups/discord-aoe/kakao-proof.ts").read_text(), "// new watcher\n")
        self.assertEqual((self.root / installer.WATCH_BACKUP / "setups/discord-aoe/kakao-proof.ts").read_text(), "// old watcher\n")
        systemctl = [argv for argv in self.visudo if argv[0] == "/usr/bin/systemctl"]
        self.assertEqual({argv[-1] for argv in systemctl}, {"dori-kakao-watch.service"})
        self.assertIn(["/usr/bin/systemctl", "restart", "dori-kakao-watch.service"], systemctl)
        self.assertTrue(self.lines[-1].startswith("PASS watcher on this tree"), self.lines)
        with self.assertRaisesRegex(installer.Stop, "not rolled back"):
            installer.redeploy_watcher(self.root, self.ids, self.stage, self.run_fake, self.lines.append)

    def test_a_watcher_that_does_not_report_name_calls_is_replaced_by_the_old_tree(self) -> None:
        self.proof_socket()
        self.reports = False
        with self.assertRaisesRegex(installer.Stop, "old tree restored and running"):
            installer.redeploy_watcher(self.root, self.ids, self.stage, self.run_fake, self.lines.append)
        self.assertEqual((self.root / installer.WATCH_SRC / "setups/discord-aoe/kakao-proof.ts").read_text(), "// old watcher\n")
        self.assertFalse((self.root / installer.WATCH_BACKUP).exists())
        restarts = [argv for argv in self.visudo if argv[:2] == ["/usr/bin/systemctl", "restart"]]
        self.assertEqual(len(restarts), 2)

    def test_the_watcher_tree_must_be_the_one_the_staged_digest_names(self) -> None:
        self.proof_socket()
        for text, refusal in (("0" * 64 + "\n", "is not the one dori-mode-src.tree names"), ("not a digest\n", "holds no tree digest")):
            with self.subTest(refusal):
                (self.stage / installer.TREE_FILE).write_text(text)
                (self.stage / installer.TREE_FILE).chmod(0o644)
                with self.assertRaisesRegex(installer.Stop, refusal):
                    installer.redeploy_watcher(self.root, self.ids, self.stage, self.run_fake, self.lines.append)
                self.assertEqual((self.root / installer.WATCH_SRC / "setups/discord-aoe/kakao-proof.ts").read_text(),
                                 "// old watcher\n")
                self.assertFalse([a for a in self.visudo if a[:2] == ["/usr/bin/systemctl", "restart"]])

    def test_rollback_removes_the_pieces_and_puts_back_wrapper_and_watcher(self) -> None:
        self.proof_socket()
        self.install()
        installer.redeploy_watcher(self.root, self.ids, self.stage, self.run_fake, self.lines.append)
        installer.rollback(self.root, self.ids, self.stage, self.run_fake, self.lines.append)
        for path in (installer.HELPER, installer.DISCORD_CHECK, installer.ROOMS, installer.VAULT_CFG, installer.SUDO,
                     installer.SUDO_CHECK, installer.WATCH_BACKUP, installer.WRAPPER_MARK, installer.STALE_TOKEN):
            self.assertFalse((self.root / path).exists(), path)
        for kept in (installer.VAULT / "discord-replay.log", installer.LOGS / "reply.jsonl", installer.OKDORI_SUDO):
            self.assertTrue((self.root / kept).exists(), kept)
        self.assertEqual((self.root / installer.WRAPPER).read_bytes(), b"old wrapper")
        self.assertEqual((self.root / installer.WATCH_SRC / "setups/discord-aoe/kakao-proof.ts").read_text(), "// old watcher\n")
        self.assertIn("PASS watcher back on the earlier tree", "\n".join(self.lines))

    def test_rollback_leaves_a_wrapper_this_install_did_not_swap(self) -> None:
        (self.root / installer.WRAPPER).write_bytes(b"new wrapper")
        self.install()
        self.assertFalse((self.root / installer.WRAPPER_MARK).exists())
        installer.rollback(self.root, self.ids, self.stage, self.run_fake, self.lines.append)
        self.assertEqual((self.root / installer.WRAPPER).read_bytes(), b"new wrapper")
        self.assertIn("left as it was: this install did not swap it", "\n".join(self.lines))

    def test_rooms_are_picked_by_number_and_shown_without_ids(self) -> None:
        # A room with no display name is recorded under its chat id: its number is listed, never the id.
        (self.root / installer.WATCH_ROOMS).write_text(json.dumps({"나와의 채팅": {"id": "4401"}, "가족방": {"id": "4402"},
                                                                     "새 방": {"id": "4403"}, "987654321012345": {"id": "987654321012345"}}))
        answers = iter(["y", "2", "family", "standing", "", "4", "", "77"])  # listed: (no name), 가족방, 나와의 채팅, 새 방
        rooms = installer.ask_rooms(self.root, lambda _prompt: next(answers), self.lines.append)
        self.assertEqual(rooms, {"rooms": {"owner-self": {"chat": "4401", "class": "standing"},
                                           "family": {"chat": "4402", "class": "standing"}},
                                 "confirm_authors": ["77"], "ask_rooms": ["4403"]})
        self.assertFalse(any(i in line for line in self.lines for i in ("4401", "4402", "4403", "987654321012345")))
        self.assertIn("  [1] (no name on record)", self.lines)

    def vault_env(self, owner: str = "111111111111111111", card: bool = True) -> None:
        """dori-vault.json as the vault holds it; the lead's env file has the owner id. No token file exists here."""
        env = self.root / installer.LANE_ENV
        env.parent.mkdir(parents=True, exist_ok=True)
        env.write_text(f"DORI_DISCORD_GUILD=1\nDORI_DISCORD_OWNER={owner}\n")
        env.chmod(0o600)
        section = {"discord_card": {"owner_id": "111111111111111111", "card_bot_id": "222222222222222222",
                                    "allowed_channel_ids": ["333333333333333333"],
                                    "token_env": "/var/lib/dori-vault/keys/card/discord.env",
                                    "replay_ledger": "/var/lib/dori-vault/keys/card/ledger"}} if card else {}
        (self.root / installer.LEAD_CFG).write_text(json.dumps({**section, "requests": {}}))
        (self.root / installer.LEAD_CFG).chmod(0o644)

    def gate_env(self, bot: str = installer.GATE_BOT) -> str:
        """The gate's config names its own bot and token file (root's); dori-vault.json has no card bot."""
        token = "gate-own-bot-token-" + "g" * 30
        source = self.root / "var/lib/dori-gate/owner-bot-token"
        source.parent.mkdir(parents=True, exist_ok=True)
        source.write_text(token + "\n")
        source.chmod(0o600)
        (self.root / "etc/dori-gate").mkdir(exist_ok=True)
        (self.root / installer.GATE_CFG).write_text(json.dumps({"owner_proof": {
            "bot_id": bot, "token_file": "/var/lib/dori-gate/owner-bot-token"}, "approval": {"channel_id": "1555211347338199112"}}))
        (self.root / installer.GATE_CFG).chmod(0o644)
        self.vault_env(card=False)
        (self.root / "var/lib/dori-vault").mkdir(mode=0o700, parents=True, exist_ok=True)
        return token

    def test_discord_settings_take_one_y_whatever_the_card_bot(self) -> None:
        self.vault_env()
        reply, plan = installer.discord_settings(self.root, self.ids, lambda _p: "", self.lines.append)
        self.assertEqual((reply, plan), ({"channel_id": installer.CONFIRM_CHANNEL, "bot_id": installer.ZZANG_BOT}, None))
        self.assertIn("own card bot 222222222222222222", "\n".join(self.lines))
        self.vault_env(owner="444444444444444444")
        with self.assertRaisesRegex(installer.Stop, "is not DORI_DISCORD_OWNER of the lead's env file; nothing installed"):
            installer.discord_settings(self.root, self.ids, lambda _p: self.fail("asked"), self.lines.append)
        token = self.gate_env()
        self.lines.clear()
        self.assertIsNone(installer.discord_settings(self.root, self.ids, lambda _p: "", self.lines.append)[1])
        self.assertIn("used only with the owner's approval (--gate-bot-approval", "\n".join(self.lines))
        self.lines.clear()
        prompts: list[str] = []
        _, plan = installer.discord_settings(self.root, self.ids, lambda p: prompts.append(p) or "", self.lines.append, APPROVAL)
        self.assertEqual(plan, {"token": token, "approval": APPROVAL, "card": {
            "owner_id": "111111111111111111", "card_bot_id": "1561048071851213013", "allowed_channel_ids": [],
            "token_env": "/var/lib/dori-vault/keys/card/discord.env", "replay_ledger": "/var/lib/dori-vault/keys/card/ledger"}})
        self.assertEqual(prompts, ["이대로? [Y/n] "])
        text = "\n".join(self.lines)
        self.assertIn("the gate's bot 1561048071851213013 as the vault's card bot", text)
        self.assertIn(f"owner's approval {APPROVAL}", text)
        self.assertIn("copied from /var/lib/dori-gate/owner-bot-token", text)
        self.assertNotIn(token, text)
        for gate in ("1555209184281100320", None):
            with self.subTest(gate=gate):
                if gate:
                    self.gate_env(gate)
                else:
                    (self.root / installer.GATE_CFG).unlink()
                self.lines.clear()
                self.assertIsNone(installer.discord_settings(self.root, self.ids, lambda _p: "", self.lines.append, APPROVAL)[1])
                self.assertIn("none usable from /etc/dori-gate/config.json", "\n".join(self.lines))
        with self.assertRaisesRegex(installer.Stop, "not confirmed"):
            installer.discord_settings(self.root, self.ids, lambda _p: "n", self.lines.append)

    def test_the_gate_bot_becomes_the_vault_card_bot_and_rollback_takes_it_back(self) -> None:
        token = self.gate_env()
        before = (self.root / installer.LEAD_CFG).read_bytes()
        _, plan = installer.discord_settings(self.root, self.ids, lambda _p: "", self.lines.append, APPROVAL)
        installer.apply(self.root, self.ids, b"helper", b"check", b"new wrapper",
                        {"rooms": {}, "confirm_authors": [], "ask_rooms": []},
                        {"channel_id": installer.CONFIRM_CHANNEL, "bot_id": installer.ZZANG_BOT}, plan, self.run_fake)
        copy = self.root / installer.VAULT_TOKEN
        self.assertEqual((copy.read_text(), oct(copy.stat().st_mode & 0o777)), (f"DISCORD_BOT_TOKEN={token}\n", "0o600"))
        config = json.loads((self.root / installer.LEAD_CFG).read_text())
        self.assertEqual((config["discord_card"], config["requests"]), (plan["card"], {}))
        self.assertNotIn(token, (self.root / installer.LEAD_CFG).read_text() + (self.root / installer.CARD_MARK).read_text())
        self.assertEqual(json.loads((self.root / installer.CARD_MARK).read_text())["owner_approval"], APPROVAL)
        self.assertFalse(any(token.encode() in p.read_bytes() for p in (self.root / "var/lib/dori-kakao").rglob("*") if p.is_file()))
        installer.rollback(self.root, self.ids, self.stage, self.run_fake, self.lines.append)
        self.assertEqual(json.loads((self.root / installer.LEAD_CFG).read_text()), json.loads(before))
        self.assertFalse(copy.exists() or (self.root / installer.CARD_MARK).exists())
        self.assertTrue((self.root / installer.VAULT_LEDGER).exists())

    def test_rollback_leaves_a_card_bot_changed_since_and_a_failed_apply_puts_the_config_back(self) -> None:
        self.gate_env()
        before = (self.root / installer.LEAD_CFG).read_bytes()
        _, plan = installer.discord_settings(self.root, self.ids, lambda _p: "", self.lines.append, APPROVAL)

        def refuse(argv: list[str], as_kakao: bool = False) -> subprocess.CompletedProcess:
            return subprocess.CompletedProcess(argv, 1, b"", b"")
        with self.assertRaises(installer.Stop):
            installer.apply(self.root, self.ids, b"helper", b"check", b"new wrapper",
                            {"rooms": {}, "confirm_authors": [], "ask_rooms": []}, {}, plan, refuse)
        self.assertEqual((self.root / installer.LEAD_CFG).read_bytes(), before)
        self.assertFalse((self.root / installer.VAULT_TOKEN).exists() or (self.root / installer.CARD_MARK).exists())
        installer.apply(self.root, self.ids, b"helper", b"check", b"new wrapper",
                        {"rooms": {}, "confirm_authors": [], "ask_rooms": []}, {}, plan, self.run_fake)
        config = json.loads((self.root / installer.LEAD_CFG).read_text())
        config["discord_card"]["allowed_channel_ids"] = ["333333333333333333"]
        (self.root / installer.LEAD_CFG).write_text(json.dumps(config))
        installer.rollback(self.root, self.ids, self.stage, self.run_fake, self.lines.append)
        self.assertIn("discord_card changed since this install; left as it is", "\n".join(self.lines))
        self.assertEqual(json.loads((self.root / installer.LEAD_CFG).read_text())["discord_card"]["allowed_channel_ids"],
                         ["333333333333333333"])

    def test_the_live_watcher_must_be_a_known_predecessor(self) -> None:
        live = self.root / installer.WATCH_SRC / installer.WATCH_FILE
        cases = [("// old watch loop\n", False, "the release before"), ("// new watch loop\n", False, "this tree's"),
                 ("// t5q watch loop\n", True, "t5q's new-room patch")]
        for text, newroom, label in cases:
            with self.subTest(label):
                live.write_text(text)
                for part in installer.WATCH_PARTS:  # only this tree has them
                    if label == "this tree's":
                        (live.parent / part.name).write_text(f"// new {part.name}\n")
                    else:
                        (live.parent / part.name).unlink(missing_ok=True)
                with unittest.mock.patch.object(installer, "NEWROOM_IN_TREE", newroom):
                    installer.live_watcher(self.root, self.stage, self.lines.append)
                self.assertIn(f"PASS live kakao-watch.ts is {label}", self.lines[-1])
        for text, newroom, refusal in (("// t5q watch loop\n", False, "does not include it yet"),
                                       ("// a newer live edit\n", True, "neither")):
            with self.subTest(refusal):
                live.write_text(text)
                with unittest.mock.patch.object(installer, "NEWROOM_IN_TREE", newroom), \
                        self.assertRaisesRegex(installer.Stop, refusal):
                    installer.live_watcher(self.root, self.stage, self.lines.append)

    def test_a_live_patch_in_any_of_the_watcher_s_files_is_not_dropped(self) -> None:
        live = self.root / installer.WATCH_SRC
        (live / installer.WATCH_FILE).write_text("// new watch loop\n")
        for part in installer.WATCH_PARTS:
            (live / part).write_text(f"// new {part.name}\n")
        installer.live_watcher(self.root, self.stage, self.lines.append)
        for part in installer.WATCH_PARTS:
            with self.subTest(part.name):
                (live / part).write_text("// a newer live edit\n")
                with self.assertRaisesRegex(installer.Stop, "neither"):
                    installer.live_watcher(self.root, self.stage, self.lines.append)
                (live / part).write_text(f"// new {part.name}\n")

    def test_a_watcher_that_waits_or_has_stopped_itself_is_up_and_one_that_says_nothing_of_its_login_is_not(self) -> None:
        self.proof_socket()
        for says, up in (("KAKAO_SESSION_WAIT next login in 2 min", True), ("KAKAO_AUTH_WAIT the login expired", True),
                         ("KAKAO_AUTH_EXPIRED after a refused login", True),
                         ("KAKAO_AUTH_REFRESHED the next login uses the new token\nKAKAO_SESSION_UP held", True), ("KAKAO_SESSION_UP held\n2026-12-30T00:00:01.000Z KAKAO_MSG R 5 7: what is KAKAO_AUTH_EXPIRED", True),
                         ("KAKAO_PROOF_READY dori-kakao-proof", False),
                         ("2026-12-30T00:00:01.000Z KAKAO_MSG R 5 7: KAKAO_SESSION_UP", False)):
            with self.subTest(says):
                self.says = says + "\n"
                clock = iter(range(0, 1000, 50))
                with unittest.mock.patch.object(installer.time, "monotonic", lambda: next(clock)), \
                        unittest.mock.patch.object(installer.time, "sleep"):
                    if up:
                        installer.redeploy_watcher(self.root, self.ids, self.stage, self.run_fake, self.lines.append)
                        self.assertEqual("NOTE the watcher runs but has stopped itself" in "\n".join(self.lines), says.startswith("KAKAO_AUTH_") and "REFRESHED" not in says)
                        installer.rollback(self.root, self.ids, self.stage, self.run_fake, self.lines.append)
                    else:
                        with self.assertRaisesRegex(installer.Stop, "old tree restored and running"):
                            installer.redeploy_watcher(self.root, self.ids, self.stage, self.run_fake, self.lines.append)
                self.lines.clear()

    def test_an_unknown_live_watcher_stops_the_install_before_anything_changes(self) -> None:
        self.vault_env()
        self.ready_to_install()
        (self.root / installer.WATCH_SRC / installer.WATCH_FILE).write_text("// a newer live edit\n")
        with self.assertRaisesRegex(installer.Stop, "a redeploy would drop a newer live patch; nothing changed"):
            installer.install(self.root, self.ids, self.stage, lambda _p: self.fail("asked"), self.lines.append, self.run_fake)
        for path in (installer.HELPER, installer.DISCORD_CHECK, installer.ROOMS, installer.VAULT_CFG, installer.SUDO,
                     installer.SUDO_CHECK, installer.WRAPPER_MARK):
            self.assertFalse((self.root / path).exists(), path)
        self.assertEqual(((self.root / installer.WRAPPER).read_bytes(), self.visudo), (b"old wrapper", []))

    def test_a_watch_log_rotated_during_the_restart_is_read_from_its_start(self) -> None:
        self.proof_socket()
        (self.root / installer.WATCH_LOG).write_text("KAKAO_MSG old line\n" * 50)
        self.rotate = True
        installer.redeploy_watcher(self.root, self.ids, self.stage, self.run_fake, self.lines.append)
        self.assertTrue(self.lines[-1].startswith("PASS watcher on this tree"), self.lines)

    def ready_to_install(self) -> None:
        (self.root / installer.WATCH_ROOMS).write_text(json.dumps({"나와의 채팅": {"id": "4401"}}, ensure_ascii=False))
        for path, source in ((installer.CARD_CHECKER, HERE / "check-card-discord"), (installer.KAKAO, KAKAO_SYSTEM / "kakao.py")):
            (self.root / path).parent.mkdir(parents=True, exist_ok=True)
            (self.root / path).write_bytes(source.read_bytes())
            (self.root / path).chmod(0o755)
        for name, data in (("kakao-vault", b"helper"), ("vault-request", b"new wrapper"), ("kakao-card-check", b"check")):
            (self.stage / name).write_bytes(data)
            (self.stage / name).chmod(0o644)
        self.enterContext(unittest.mock.patch.dict(installer.PINS, {"kakao-vault": hashlib.sha256(b"helper").hexdigest()}))
        # LIVE_PINS names the host's installed /opt build, which may lag this tree's kakao.py (the lock move of #61)
        self.enterContext(unittest.mock.patch.dict(installer.LIVE_PINS, {
            installer.KAKAO: hashlib.sha256((KAKAO_SYSTEM / "kakao.py").read_bytes()).hexdigest()}))

    def test_owner_self_is_the_self_chat_with_one_y(self) -> None:
        rooms = self.root / installer.WATCH_ROOMS
        for known, answers, expected in (
                ({"나와의 채팅": {"id": "4401"}, "가족방": {"id": "4402"}}, [""], "4401"),
                ({"홍길동": {"id": "4409", "type": "MemoChat"}, "가족방": {"id": "4402"}}, ["y"], "4409"),
                ({"나와의 채팅": {"id": "4401"}, "가족방": {"id": "4402"}}, ["n", "1"], "4402"),
                ({"가족방": {"id": "4402"}}, ["1"], "4402")):
            with self.subTest(answers=answers, known=list(known)):
                rooms.write_text(json.dumps(known, ensure_ascii=False))
                given = iter(answers)
                self.lines.clear()
                got = installer.owner_self(self.root, lambda _p: next(given), self.lines.append)
                self.assertEqual(got, {"owner-self": {"chat": expected, "class": "standing"}})
                self.assertIsNone(next(given, None))
                self.assertFalse(any(i in line for line in self.lines for i in ("4401", "4402", "4409")))

    def test_an_install_that_does_not_verify_rolls_itself_back(self) -> None:
        self.vault_env()
        self.ready_to_install()
        prompts: list[str] = []
        # The wrapper probe answers rc 0 and logs nothing: verify cannot pass.
        with self.assertRaisesRegex(installer.Stop, "rolled back"):
            installer.install(self.root, self.ids, self.stage, lambda p: prompts.append(p) or "", self.lines.append,
                              self.run_fake)
        self.assertEqual(prompts, ["이대로? [Y/n] "] * 2)
        self.assertIn("PASS installed", self.lines)
        self.assertTrue(any(l.startswith("REFUSE") and l.endswith("rolling back") for l in self.lines), self.lines)
        for path in (installer.HELPER, installer.DISCORD_CHECK, installer.ROOMS, installer.VAULT_CFG, installer.SUDO,
                     installer.SUDO_CHECK, installer.WATCH_BACKUP, installer.WRAPPER_MARK, installer.STALE_TOKEN):
            self.assertFalse((self.root / path).exists(), path)
        self.assertEqual((self.root / installer.WRAPPER).read_bytes(), b"old wrapper")
        self.assertEqual((self.root / installer.WATCH_SRC / "setups/discord-aoe/kakao-proof.ts").read_text(), "// old watcher\n")

    def test_alias_is_the_romanized_room_name(self) -> None:
        taken: set[str] = set()
        self.assertEqual(installer.alias_for("가족방", "1", taken), "gajokbang")
        self.assertEqual(installer.alias_for("밥친구2", "2", taken), "bapchingu2")
        self.assertEqual(installer.alias_for("Team Room!", "3", taken), "team-room")
        suffix = hashlib.sha256(b"4").hexdigest()[:4]
        self.assertEqual(installer.alias_for("가족방", "4", {"gajokbang"}), f"gajokbang-{suffix}")
        self.assertEqual(installer.alias_for("", "4", taken), f"room-{suffix}")
        self.assertEqual(installer.alias_for("owner self", "4", taken), f"owner-self-{suffix}")

    def rooms_stage(self, answered: list[dict], mode: int = 0o600) -> None:
        defaults = self.stage / installer.ROOM_DEFAULTS
        defaults.write_text(json.dumps({"answered": answered}, ensure_ascii=False))
        defaults.chmod(mode)

    def test_rooms_defaults_are_proposed_for_one_y(self) -> None:
        self.install({"rooms": {"owner-self": {"chat": "4401", "class": "standing"}}, "confirm_authors": [], "ask_rooms": []})
        (self.root / installer.WATCH_ROOMS).write_text(json.dumps({
            "나와의 채팅": {"id": "4401", "type": "MemoChat"}, "밥친구2": {"id": "4403", "type": "MultiChat"},
            "김아무개": {"id": "4406", "type": "DirectChat"}, "익명": {"id": "4407", "type": "OD"}, "새 방": {"id": "4408"},
            "4411": {"id": "4411", "type": "MultiChat"}},  # the watcher names a room without a display name by its id
            ensure_ascii=False))
        self.rooms_stage([{"chat": "4403", "name": None}, {"chat": "4406", "name": None},
                          {"chat": "4409", "name": "신민규 방"}, {"chat": "4410", "name": None}, {"chat": "4401", "name": None},
                          {"chat": "4411", "name": "4411"}])
        allow = installer.propose_rooms(self.root, self.ids, self.stage, lambda _p: "", self.lines.append)
        suffix = hashlib.sha256(b"4410").hexdigest()[:4]
        hashed = hashlib.sha256(b"4411").hexdigest()[:4]
        self.assertEqual(allow, {"rooms": {
            "owner-self": {"chat": "4401", "class": "standing"}, "bapchingu2": {"chat": "4403", "class": "standing"},
            "gimamugae": {"chat": "4406", "class": "standing"}, "sinmingyu-bang": {"chat": "4409", "class": "standing"},
            f"room-{suffix}": {"chat": "4410", "class": "standing"}, f"room-{hashed}": {"chat": "4411", "class": "standing"}},
            "confirm_authors": [], "ask_rooms": ["4406", "4407"]})
        text = "\n".join(self.lines)
        self.assertIn("  adds 2 owner-ask-only rooms (1:1 by KakaoTalk's own type): 김아무개, 익명", text)
        self.assertIn("(no name on record)", text)
        self.assertIn("1 rooms have no type on record yet", text)
        self.assertIn("spouse-confirm authors: none on record", text)
        self.assertFalse(any(i in text for i in ("4401", "4403", "4406", "4407", "4409", "4410", "4411")))

    def test_aliases_are_always_valid_free_and_never_the_probes(self) -> None:
        pattern = installer.ALIAS["pattern"]
        h = lambda chat, n: hashlib.sha256(chat.encode()).hexdigest()[:n]
        self.assertEqual(installer.alias_for("zz-probe", "7", set()), f"room-{h('7', 4)}")
        self.assertEqual(installer.alias_for("zz-probe 방", "7", set()), f"room-{h('7', 4)}")
        self.assertEqual(installer.alias_for("1반", "8", set()), f"room-{h('8', 4)}")
        self.assertEqual(installer.alias_for("2026 여행", "8", set()), f"room-{h('8', 4)}")
        taken = {"gajokbang", f"gajokbang-{h('9', 4)}", f"gajokbang-{h('9', 5)}"}
        self.assertEqual(installer.alias_for("가족방", "9", taken), f"gajokbang-{h('9', 6)}")
        for name in ("zz-probe", "1반", "가족방", "", "-", "a" * 40, "owner self", "ZZ-PROBE"):
            alias = installer.alias_for(name, "10", taken)
            self.assertRegex(alias, f"^(?:{pattern})$")
            self.assertTrue(alias[:1].isalpha() and not alias.startswith("zz-probe") and alias not in taken, alias)

    def test_proposal_keeps_a_real_name_over_the_watchers_id_name(self) -> None:
        self.install({"rooms": {}, "confirm_authors": [], "ask_rooms": []})
        (self.root / installer.WATCH_ROOMS).write_text(json.dumps({"4412": {"id": "4412", "type": "MultiChat"}}))
        self.rooms_stage([{"chat": "4412", "name": "등산 모임"}])
        allow = installer.propose_rooms(self.root, self.ids, self.stage, lambda _p: "", self.lines.append)
        self.assertEqual(list(allow["rooms"]), ["deungsan-moim"])
        self.assertTrue(any("deungsan-moim" in l and "등산 모임" in l for l in self.lines), self.lines)

    def test_malformed_defaults_stop_with_one_message(self) -> None:
        self.install()
        for text in ("{not json", json.dumps(["4403"]), json.dumps({"rooms": []}),
                     json.dumps({"answered": [{"chat": "4403", "name": 7}]}), json.dumps({"answered": [{"chat": 4403}]})):
            with self.subTest(text=text):
                defaults = self.stage / installer.ROOM_DEFAULTS
                defaults.write_text(text)
                defaults.chmod(0o600)
                with self.assertRaisesRegex(installer.Stop, "kakao-rooms-defaults.json is malformed"):
                    installer.propose_rooms(self.root, self.ids, self.stage, lambda _p: "", self.lines.append)

    def test_rooms_command_takes_y_n_or_no_defaults_and_checks_the_list_first(self) -> None:
        first = {"rooms": {"owner-self": {"chat": "4401", "class": "standing"}}, "confirm_authors": [], "ask_rooms": []}
        self.install(first)
        (self.root / installer.WATCH_ROOMS).write_text(json.dumps({"나와의 채팅": {"id": "4401", "type": "MemoChat"},
                                                                     "밥친구2": {"id": "4403"}}, ensure_ascii=False))
        self.rooms_stage([{"chat": "4403", "name": None}])
        installer.rooms_command(self.root, self.ids, self.stage, lambda _p: "", self.lines.append)
        self.assertEqual(set(json.loads((self.root / installer.ROOMS).read_text())["rooms"]), {"owner-self", "bapchingu2"})
        # n: room by room (here owner-self kept, nothing else, no authors).
        answers = iter(["n", "y", "", "", ""])
        installer.rooms_command(self.root, self.ids, self.stage, lambda _p: next(answers), self.lines.append)
        self.assertEqual(json.loads((self.root / installer.ROOMS).read_text())["rooms"], first["rooms"])
        (self.stage / installer.ROOM_DEFAULTS).unlink()
        answers = iter(["y", "", "", ""])
        installer.rooms_command(self.root, self.ids, self.stage, lambda _p: next(answers), self.lines.append)
        self.assertEqual(self.lines[-1], "PASS allow-list replaced: 1 rooms, 0 owner-ask-only, 0 spouse-confirm authors")
        (self.root / installer.ROOMS).unlink()
        with self.assertRaises(installer.Stop):
            installer.rooms_command(self.root, self.ids, self.stage, lambda _p: self.fail("asked before the check"),
                                    self.lines.append)

    def test_proposal_merges_and_keeps_every_installed_room_and_ask_room(self) -> None:
        installed = {"rooms": {"owner-self": {"chat": "4401", "class": "standing"},
                               "hyeongsu": {"chat": "4406", "class": "confirm"},   # answered by OkDori too
                               "hand-picked": {"chat": "4409", "class": "standing"}},
                     "confirm_authors": ["77"], "ask_rooms": ["4410"]}
        self.install(installed)
        (self.root / installer.WATCH_ROOMS).write_text(json.dumps({
            "나와의 채팅": {"id": "4401", "type": "MemoChat"}, "형수님": {"id": "4406", "type": "DirectChat"},
            "밥친구2": {"id": "4403", "type": "MultiChat"}, "골라 넣은 방": {"id": "4409"}, "물어볼 때만": {"id": "4410"}},
            ensure_ascii=False))
        self.rooms_stage([{"chat": "4406", "name": "형수님"}, {"chat": "4403", "name": None}])
        allow = installer.propose_rooms(self.root, self.ids, self.stage, lambda _p: self.fail("asked"), self.lines.append)
        self.assertEqual({a: r for a, r in allow["rooms"].items() if a in installed["rooms"]}, installed["rooms"])
        self.assertEqual(set(allow["rooms"]) - set(installed["rooms"]), {"bapchingu2"})
        self.assertEqual((allow["ask_rooms"][:1], allow["confirm_authors"]), (["4410"], ["77"]))
        self.assertIn("4406", allow["ask_rooms"])  # a 1:1 room may be both listed and read only on ask
        text = "\n".join(self.lines)
        self.assertIn("keeps the 3 installed rooms and 1 ask-only rooms unchanged; dropped or changed: none", text)
        self.assertIn("  adds 1 rooms:", text)
        self.assertNotIn("+ hyeongsu", text)

    def test_a_proposal_that_drops_or_changes_an_installed_room_is_refused(self) -> None:
        installed = {"owner-self": {"chat": "4401", "class": "standing"}, "hyeongsu": {"chat": "4406", "class": "confirm"}}
        self.assertEqual(installer.rooms_changed(installed, ["4410"], {**installed, "bap": {"chat": "4403", "class": "standing"}},
                                                 ["4410", "4406"]), [])
        self.assertEqual(installer.rooms_changed(installed, ["4410"], {"owner-self": installed["owner-self"],
                                                                       "hyeongsu": {"chat": "4406", "class": "standing"}}, []),
                         ["hyeongsu changed", "ask-only 1 dropped"])
        self.assertEqual(installer.rooms_changed(installed, [], {"owner-self": installed["owner-self"]}, []), ["hyeongsu dropped"])
        self.install({"rooms": installed, "confirm_authors": [], "ask_rooms": []})
        (self.root / installer.WATCH_ROOMS).write_text(json.dumps({"나와의 채팅": {"id": "4401", "type": "MemoChat"}},
                                                                  ensure_ascii=False))
        self.rooms_stage([])
        with unittest.mock.patch.object(installer, "rooms_changed", lambda *_a: ["hyeongsu changed"]), \
                self.assertRaisesRegex(installer.Stop, r"would drop or change installed entries \(hyeongsu changed\)"):
            installer.rooms_command(self.root, self.ids, self.stage, lambda _p: self.fail("asked"), self.lines.append)
        self.assertEqual(json.loads((self.root / installer.ROOMS).read_text())["rooms"], installed)

    def test_no_owner_self_is_said_and_picked(self) -> None:
        self.install({"rooms": {}, "confirm_authors": [], "ask_rooms": []})
        (self.root / installer.WATCH_ROOMS).write_text(json.dumps({"가족방": {"id": "4402"}, "밥친구2": {"id": "4403"}},
                                                                  ensure_ascii=False))
        self.rooms_stage([])
        prompts: list[str] = []
        allow = installer.propose_rooms(self.root, self.ids, self.stage, lambda p: prompts.append(p) or "1", self.lines.append)
        self.assertEqual(allow["rooms"]["owner-self"], {"chat": "4402", "class": "standing"})
        self.assertIn("owner-self: no single self chat (나와의 채팅) found", "\n".join(self.lines))
        self.assertEqual(len(prompts), 1)
        self.lines.clear()
        allow = installer.propose_rooms(self.root, self.ids, self.stage, lambda _p: "", self.lines.append)
        self.assertNotIn("owner-self", allow["rooms"])
        self.assertIn("owner-self: none, so --test-send has no target", "\n".join(self.lines))

    def test_install_clears_a_stale_rooms_backup_so_rooms_rollback_restores_the_installed_list(self) -> None:
        (self.root / installer.ROOMS_BACKUP).write_text('{"rooms": {"old": {"chat": "1", "class": "standing"}}}\n')
        installed = {"rooms": {"owner-self": {"chat": "4401", "class": "standing"}}, "confirm_authors": [], "ask_rooms": []}
        self.install(installed)
        self.assertFalse((self.root / installer.ROOMS_BACKUP).exists())
        installer.write_rooms(self.root, self.ids, {"rooms": {}, "confirm_authors": [], "ask_rooms": []})
        installer.rooms_rollback(self.root, self.ids, self.lines.append)
        self.assertEqual(json.loads((self.root / installer.ROOMS).read_text()), installed)

    def test_full_rollback_removes_the_rooms_backup(self) -> None:
        self.install()
        installer.write_rooms(self.root, self.ids, {"rooms": {}, "confirm_authors": [], "ask_rooms": ["4406"]})
        self.assertTrue((self.root / installer.ROOMS_BACKUP).exists())
        installer.rollback(self.root, self.ids, self.stage, self.run_fake, self.lines.append)
        self.assertFalse((self.root / installer.ROOMS_BACKUP).exists())
        self.assertIn(f"PASS /{installer.ROOMS_BACKUP} removed", self.lines)

    def test_rooms_defaults_must_be_root_only(self) -> None:
        self.install()
        self.rooms_stage([{"chat": "4403", "name": None}], mode=0o644)
        with self.assertRaisesRegex(installer.Stop, "not root-only"):
            installer.propose_rooms(self.root, self.ids, self.stage, lambda _p: "", self.lines.append)

    def test_rooms_change_keeps_the_first_list_and_rollback_restores_it(self) -> None:
        first = {"rooms": {"owner-self": {"chat": "4401", "class": "standing"}}, "confirm_authors": [], "ask_rooms": []}
        self.install(first)
        for chat in ("4403", "4404"):
            installer.write_rooms(self.root, self.ids, {**first, "rooms": {**first["rooms"], "x": {"chat": chat, "class": "standing"}}})
        self.assertEqual(json.loads((self.root / installer.ROOMS).read_text())["rooms"]["x"]["chat"], "4404")
        self.assertEqual(oct((self.root / installer.ROOMS_BACKUP).stat().st_mode & 0o777), "0o640")
        installer.rooms_rollback(self.root, self.ids, self.lines.append)
        self.assertEqual(json.loads((self.root / installer.ROOMS).read_text()), first)
        self.assertFalse((self.root / installer.ROOMS_BACKUP).exists())
        installer.rooms_rollback(self.root, self.ids, self.lines.append)
        self.assertEqual(self.lines[-1], "PASS allow-list: no --rooms change to undo")

    def test_test_send_spends_the_owner_basis_once(self) -> None:
        self.vault_env()
        vault_ledger = self.root / "var/lib/dori-vault/keys/card/ledger"
        vault_ledger.parent.mkdir(parents=True, exist_ok=True)
        vault_ledger.write_text("1580000000000000009 " + "a" * 64 + "\n")
        vault_ledger.chmod(0o600)
        self.install({"rooms": {"owner-self": {"chat": "4401", "class": "standing"}}, "confirm_authors": [], "ask_rooms": []})
        sent: list[list[str]] = []

        def helper(argv: list[str], as_kakao: bool = False) -> subprocess.CompletedProcess:
            self.assertTrue(as_kakao)
            sent.append(argv)
            return subprocess.CompletedProcess(argv, 0, b"", b"")

        basis = "1580206354134601759"
        installer.test_send(self.root, self.ids, basis, helper, self.lines.append)
        digest = hashlib.sha256(installer.TEST_TEXT.encode()).hexdigest()
        self.assertEqual(sent, [[str(self.root / installer.HELPER), "--send", "owner-self", digest]])
        self.assertEqual((self.root / installer.SPOOLS[0] / f"{digest}.txt").read_text(), installer.TEST_TEXT)
        self.assertEqual(self.lines[-1], f"PASS test send rc 0 alias owner-self chars {len(installer.TEST_TEXT)} "
                                         f"(basis {basis} now used)")
        with self.assertRaisesRegex(installer.Stop, "already used"):
            installer.test_send(self.root, self.ids, basis, helper, self.lines.append)
        self.assertEqual(len(sent), 1)
        self.assertNotIn(installer.TEST_TEXT, "\n".join(self.lines))
        # Spent where kakao-card-check spends cards and replies, in its row format; the old dori-kakao file is untouched.
        rows = vault_ledger.read_text().splitlines()
        self.assertEqual((len(rows), rows[-1].split()[0]), (2, basis))
        self.assertRegex(rows[-1], r"^[0-9]+ [0-9a-f]{64}$")
        self.assertEqual((self.root / installer.VAULT / "discord-replay.log").read_text(), "")


class WrapperChainTests(unittest.TestCase):
    """vault-request -> kakao-vault --check -> kakao-card-check (loopback Discord) -> kakao-vault --send."""

    def setUp(self) -> None:
        self.discord = test_check_card_discord.DiscordCardTests()
        self.addCleanup(self.discord.doCleanups)
        self.discord.setUp()
        self.wrapper = test_vault_request.VaultRequestTests()
        self.addCleanup(self.wrapper.doCleanups)
        self.wrapper.setUp()
        root = self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        for name in ("drafts", "outbox", "state"):
            (root / name).mkdir()
        for name in ("kakao-replay.log", "reply.jsonl"):
            (root / name).touch(mode=0o600)
        (root / "reply-rooms.json").write_text(json.dumps({"rooms": {"family": {"chat": FAMILY, "class": "standing"}},
                                                           "confirm_authors": [], "ask_rooms": []}))
        (root / "reply-rooms.json").chmod(0o640)
        (root / "kakao.py").write_text(SENDER)
        self.sent = root / "sent.jsonl"
        kakao_config = root / "dori-kakao.json"
        kakao_config.write_text(json.dumps({"owner_reply": {"channel_id": "1", "bot_id": "2"}}))
        kakao_config.chmod(0o644)
        check_settings = root / "check.json"
        check_settings.write_text(json.dumps({
            "CARD_LIB": str(test_check_card_discord.CHECKER), "VAULT_CONFIG": str(self.discord.config_file),
            "KAKAO_CONFIG": str(kakao_config), "CONFIG_OWNER": os.getuid(), "ACCOUNT": self.discord.account}))
        settings = root / "settings.json"
        settings.write_text(json.dumps({
            "ROOMS": str(root / "reply-rooms.json"), "DRAFTS": str(root / "drafts"), "OUTBOX": str(root / "outbox"),
            "SCRATCH": str(root / "state"), "TRIGGERS": str(root / "kakao-replay.log"), "LOG": str(root / "reply.jsonl"),
            "PROOF_SOCKET": f"kakao-vault-chain-{os.getpid()}", "CONFIG_OWNER": os.getuid(),
            "KAKAO": [sys.executable, "-I", str(root / "kakao.py"), str(self.sent)],
            "DISCORD_CHECK": [sys.executable, "-IB", "-c", CHECK_BOOT, str(KAKAO_SYSTEM / "kakao-card-check.py"),
                              str(check_settings), str(self.discord.port)]}))
        vault = [sys.executable, "-IB", "-c", BOOT, str(KAKAO_SYSTEM / "kakao-vault.py"), str(settings)]
        requests = {name: {**entry, "argv": [*vault, *entry["argv"][1:]]} for name, entry in installer.REQUESTS.items()
                    if entry["argv"][0] == installer.VAULT_BIN}
        self.wrapper.config.update(self.discord.config, card_checker=[*vault, "--check"], requests=requests)
        self.discord.name = "kakao.reply"

    def card_for(self, *args: str) -> None:
        canonical = json.dumps(list(args), ensure_ascii=False, separators=(",", ":")).encode()
        self.discord.card["content"] = (f"짱돌이 가족방에 답장\n{self.discord.card_line(canonical)}\n✅ 실행 · ⛔ 취소")

    def draft(self, text: str) -> str:
        digest = hashlib.sha256(text.encode()).hexdigest()
        (self.root / "drafts" / f"{digest}.txt").write_text(text)
        return digest

    def sends(self) -> list[list[str]]:
        return [json.loads(line) for line in self.sent.read_text().splitlines()] if self.sent.exists() else []

    def test_one_approved_card_sends_once(self) -> None:
        digest = self.draft("가족방 답장")
        self.wrapper.assert_refused(self.wrapper.invoke("kakao.reply", "family", digest), "card")
        self.card_for("family", digest)
        result = self.wrapper.invoke("kakao.reply", "family", digest, "--card", self.discord.proof)
        self.assertEqual((result.returncode, result.stdout), (0, b"KAKAO_VAULT_DONE send family\n"))
        self.assertEqual(self.sends(), [["message", "send", "--", FAMILY, "가족방 답장"]])
        self.draft("가족방 답장")
        self.wrapper.assert_refused(self.wrapper.invoke("kakao.reply", "family", digest, "--card", self.discord.proof), "card")
        self.assertEqual(len(self.sends()), 1)

    def test_owner_cancel_or_another_body_sends_nothing(self) -> None:
        digest = self.draft("원래 글")
        self.card_for("family", digest)
        other = self.draft("다른 글")
        self.wrapper.assert_refused(self.wrapper.invoke("kakao.reply", "family", other, "--card", self.discord.proof), "card")
        self.discord.votes[("⛔", 0)] = [{"id": test_check_card_discord.OWNER}]
        self.wrapper.assert_refused(self.wrapper.invoke("kakao.reply", "family", digest, "--card", self.discord.proof), "card")
        self.assertEqual(self.sends(), [])

    def test_read_passes_kakao_output_through(self) -> None:
        result = self.wrapper.invoke("kakao.read", FAMILY, "20")
        self.assertEqual((result.returncode, result.stdout), (0, f"fake list of {FAMILY}\n".encode()))
        self.assertEqual(self.sends(), [["message", "list", FAMILY, "-n", "20"]])


if __name__ == "__main__":
    unittest.main()
