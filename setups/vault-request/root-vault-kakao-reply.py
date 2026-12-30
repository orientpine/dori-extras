#!/usr/bin/python3 -I
"""One owner root line: OkDori's KakaoTalk commands for the lead as fixed vault requests of dori-kakao.

  --install          1 shape: /etc/dori-kakao (names, owner, mode, key names) and /etc/sudoers.d/dori-kakao
                       (subject, runas, command paths, the subcommands that kakao allows); refuses unless that
                       command set is exactly PARITY
                     the live watcher's kakao-watch.ts must be the release before, this tree's, or t5q's new-room
                       patch when this tree carries it (#616): a redeploy never drops a newer live patch
                     2 install: vault-request with per-request bounds (from the pinned release only),
                       kakao-vault, kakao-card-check (owner card and owner reply reads as dori-vault, with the
                       vault's own card bot: no token leaves /var/lib/dori-vault), dori-kakao.json, state, the
                       oriclaw and dori-kakao drop-ins; any earlier token copy in dori-kakao's vault is removed.
                       With no card bot in dori-vault.json and --gate-bot-approval <the owner's message id>, the
                       gate's own bot (1561048071851213013) becomes it: root copies its token from the gate config's
                       owner_proof.token_file into dori-vault's keys and writes discord_card (no card channel yet);
                       without that approval cards and owner replies stay refused. A card bot whose owner is not
                       DORI_DISCORD_OWNER stops the install. root only presses Y; owner-self is the room KakaoTalk
                       calls 나와의 채팅
                     3 verify: owner, mode and sha256 of each file, visudo, and a refused probe through the wrapper
                     4 the KakaoTalk watcher on this tree (it reports name-calls): backup, swap, restart only
                       dori-kakao-watch, verify; the old tree is put back on any failure
  --rooms            replace the room allow-list (D-K1). With kakao-rooms-defaults.json in the stage it proposes
                     owner-self, the rooms OkDori answered in (standing) and its 1:1 rooms (owner-ask-only) for one Y;
                     n, or no defaults file, asks room by room. The list before the first change is kept for
  --rooms-rollback   which puts that list back
  --test-send ID     one fixed text to owner-self, on the owner's answer message ID (one use)
  --rollback         remove both drop-ins, both JSON files, kakao-vault, kakao-card-check, any token copy and the
                     gate bot's discord_card and token this install gave the vault; put
                     back the earlier vault-request (only if this install swapped it) and watcher tree; ledgers, logs
                     and spools stay
okdori's /etc/sudoers.d/dori-kakao line is only read here; a later step narrows it.
Every value root types stays off the screen except aliases, classes and counts; no chat id, token or body."""
from __future__ import annotations

import ast
import fcntl
import grp
import hashlib
import json
import os
import pwd
import re
import shutil
import socket
import stat
import struct
import subprocess
import sys
import tarfile
import tempfile
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Callable

ACCOUNT, ACCOUNT_UID, LEAD = "dori-kakao", 995, "oriclaw"
KAKAO_BIN = "/opt/dori-kakao/bin/kakao"
VAULT_BIN = "/opt/dori-kakao/bin/kakao-vault"
CHECK_BIN = "/usr/local/libexec/dori-vault/kakao-card-check"
VAULT_ACCOUNT = "dori-vault"
WRAPPER = Path("usr/local/bin/vault-request")
CARD_CHECKER = Path("usr/local/libexec/dori-vault/check-card-discord")
KAKAO = Path(KAKAO_BIN[1:])
HELPER = Path(VAULT_BIN[1:])
DISCORD_CHECK = Path(CHECK_BIN[1:])
ETC = Path("etc/dori-kakao")
ROOMS = ETC / "reply-rooms.json"
OKDORI_SUDO = Path("etc/sudoers.d/dori-kakao")
SUDO = Path("etc/sudoers.d/dori-kakao-oriclaw")
# kakao-vault reaches the vault card bot's reads only through this one helper, as dori-vault.
SUDO_CHECK = Path("etc/sudoers.d/dori-kakao-vault-check")
VAULT_CFG = Path("etc/dori-vault/dori-kakao.json")
LEAD_CFG = Path("etc/dori-vault/dori-vault.json")
VAULT = Path("var/lib/dori-kakao/vault")
WATCH_ROOMS = Path("var/lib/dori-kakao/state/kakao-rooms.json")
SPOOLS = (Path("var/lib/dori-kakao-drafts"), Path("var/lib/dori-kakao-outbox"))
LOGS = Path("var/log/dori-vault/dori-kakao")
RULE = f"{LEAD} ALL=({ACCOUNT}) NOPASSWD: NOSETENV: /usr/local/bin/vault-request\n"
CHECK_RULE = f"{ACCOUNT} ALL=(dori-vault) NOPASSWD: NOSETENV: {CHECK_BIN}\n"
# A token copy an earlier round put in dori-kakao's reach; this release keeps none there.
STALE_TOKEN = Path("var/lib/dori-kakao/vault/discord.env")
TEST_TEXT = "짱돌 카톡 답장 시험 1회"
PINS = {
    "kakao-vault": "7f123a7964611e7fa9965ccec9992854d1dabd2ab00a42dee0533af4cfb2166b",
    "kakao-card-check": "c050f691ff51fd7a820987efe70f09448e2d27576a7d14140f43a9ad26f06093",
    "vault-request": "5692d3364c1565cee677b6cef1654edbfd67eaa44f08048d78478bffc40171e3",
    # The wrapper the host runs now; the rollback puts exactly these bytes back.
    "vault-request.before": "2400a2c398905902d1dfcab1fb4e96ab68c1c3423594c0cf5d6d1c620fb7bd91",
}
# The watcher tree's digest (skills/dori-mode of the release, as tree() computes it) is a stage member the owner line
# checks by sha256 with the rest, not a constant here: a pin committed with this file would name the PR's own tree and
# go stale once a squash merge lands it on a main that moved.
TREE_FILE = "dori-mode-src.tree"
WATCH_SRC = Path("opt/dori-kakao/src")
WATCH_NEW = Path("opt/dori-kakao/src.new")
WATCH_BACKUP = Path("opt/dori-kakao/src.before-kakao-vault")
WATCH_UNIT = "dori-kakao-watch.service"
WATCH_LOG = Path("var/lib/dori-kakao-out/watch.log")
WATCH_FILE = Path("setups/discord-aoe/kakao-watch.ts")
# The rest of the watcher since it holds one login; a release before that has only WATCH_FILE.
WATCH_PARTS = (Path("setups/discord-aoe/kakao-core.ts"), Path("setups/discord-aoe/kakao-commands.ts"))
# The live kakao-watch.ts a redeploy may replace: the release before, or t5q's new-room patch (fork PR #616, 78d3e01d)
# only when this tree carries #616 (build.py sets NEWROOM_IN_TREE from git ancestry).
WATCH_RELEASE_BEFORE = "579954e195091313d329c8da2fa5718a380d14f16153d46711497ebe0225a55a"
WATCH_T5Q = "0a2c210a7fdf9cd00b5dabe884cbf41149d78710d15f2f84c760335f4a2e76f0"
NEWROOM_IN_TREE = True
BUN = "/opt/dori-kakao/bin/bun"
PROOF_SOCKET = "dori-kakao-proof"
CONFIRM_CHANNEL = "1555211347338199112"
# D-K4: cards and owner replies are read with the vault's own card bot (dori-vault.json); the confirm message an owner
# reply answers is posted by the lead's bot, ZzangDori.
ZZANG_BOT = "1555209184281100320"
LANE_ENV = Path(f"home/{LEAD}/.dori/dori.env")
OWNER_KEY = "DORI_DISCORD_OWNER"
WRAPPER_MARK = ETC / "vault-request.swapped-by-kakao"
# D-K4 (lead hc:t7m): with no card bot in dori-vault.json, the gate's own bot (owner_proof of the gate config) becomes
# the vault's card-check bot. Its token is copied as root into dori-vault's keys, never into dori-kakao's reach.
GATE_CFG = Path("etc/dori-gate/config.json")
GATE_BOT = "1561048071851213013"
VAULT_KEYS = Path("var/lib/dori-vault/keys")
VAULT_TOKEN = VAULT_KEYS / "card/discord.env"
VAULT_LEDGER = VAULT_KEYS / "card/ledger"
# What this install wrote as dori-vault.json's discord_card (no token): rollback removes only that.
CARD_MARK = ETC / "dori-vault-card.by-kakao"
SELF_CHAT_NAME, SELF_CHAT_TYPE = "나와의 채팅", "MemoChat"
# --rooms defaults (D-K1): the rooms OkDori answered in, from its records, in a root-only file of the rooms line's stage.
ROOM_DEFAULTS = "kakao-rooms-defaults.json"
ROOMS_BACKUP = ETC / "reply-rooms.json.before-kakao-rooms"
# KakaoTalk's 1:1 room types as the watcher records them: read only on the owner's ask (D-K5, OkDori okdori-1to1).
ONE_TO_ONE = frozenset({"DirectChat", "OD"})
# Revised Romanization of a Hangul syllable, final consonants as they sound at the end of a word.
INITIALS = ("g", "kk", "n", "d", "tt", "r", "m", "b", "pp", "s", "ss", "", "j", "jj", "ch", "k", "t", "p", "h")
MEDIALS = ("a", "ae", "ya", "yae", "eo", "e", "yeo", "ye", "o", "wa", "wae", "oe", "yo", "u", "wo", "we", "wi", "yu",
           "eu", "ui", "i")
FINALS = ("", "k", "k", "k", "n", "n", "n", "t", "l", "k", "m", "l", "l", "l", "p", "l", "m", "p", "p", "t", "t", "ng",
          "t", "t", "k", "t", "p", "t")
LIVE_PINS = {
    CARD_CHECKER: "db9e57699fa631deebc30fc6f3ecc27fe03670baaa6c40727da2d9b39f93c15a",
    KAKAO: "0f4abcf44cf84bac06a90932f989a672d9023af9b369d3e8f97b97e89fd11885",
}
# What okdori's sudo line reaches (kakao's own allow-list) -> the vault request that gives the lead the same.
PARITY = {
    ("chat", "list"): "kakao.rooms",
    ("chat", "leave"): "kakao.leave",
    ("message", "list"): "kakao.read",
    ("message", "send"): "kakao.reply",
    ("message", "mark-read"): "kakao.mark-read",
    ("message", "upload-tar"): "kakao.send-file",
    ("member", "list"): "kakao.members",
    ("whoami",): "kakao.whoami",
}
USAGE_ONLY = {("help",), ("--help",), ("-h",), ("--version",), ("-V",)}
CHAT = {"pattern": "[0-9]{1,20}", "max_length": 20}
ALIAS = {"pattern": "[a-z0-9][a-z0-9-]{0,31}", "max_length": 32}
# The name a sent file arrives under (kakao-vault checks it keeps the file's extension).
DISPLAY_NAME = {"pattern": "[0-9A-Za-z가-힣ㄱ-ㅎㅏ-ㅣ_()][0-9A-Za-z가-힣ㄱ-ㅎㅏ-ㅣ._() -]{0,78}\\.[a-z0-9]{1,8}", "max_length": 88}


def request(kind: str, argv: list[str], *args: dict, timeout: int | None = None) -> dict:
    entry = {"kind": kind, "argv": argv, "args": list(args)}
    return entry if timeout is None else {**entry, "timeout": timeout}


# Large chats and uploads outlast the wrapper's 30-second default (owner: OkDori's level, no needless limits).
REQUESTS = {
    "kakao.rooms": request("read", [VAULT_BIN, "--rooms"], timeout=120),
    "kakao.read": request("read", [VAULT_BIN, "--read", "{0}", "{1}"], CHAT, {"pattern": "[1-9][0-9]{0,2}", "max_length": 3},
                          timeout=120),
    "kakao.read-asked": request("write-outside", [VAULT_BIN, "--read-asked", "{0}", "{1}"], CHAT,
                                {"pattern": "[1-9][0-9]{0,2}", "max_length": 3}, timeout=120),
    # Every request that names a chat passes kakao-vault's ask_rooms gate (D-K5); its -asked twin takes an owner card.
    "kakao.members": request("read", [VAULT_BIN, "--members", "{0}"], CHAT),
    "kakao.members-asked": request("write-outside", [VAULT_BIN, "--members-asked", "{0}"], CHAT),
    "kakao.mark-read": request("read", [VAULT_BIN, "--mark-read", "{0}", "{1}"], CHAT, CHAT),
    "kakao.mark-read-asked": request("write-outside", [VAULT_BIN, "--mark-read-asked", "{0}", "{1}"], CHAT, CHAT),
    "kakao.whoami": request("read", [KAKAO_BIN, "whoami"]),
    "kakao.reply": request("write-outside", [VAULT_BIN, "--send", "{0}", "{1}"], ALIAS,
                           {"pattern": "[0-9a-f]{64}", "max_length": 64}),
    "kakao.send-file": request("write-outside", [VAULT_BIN, "--send-file", "{0}", "{1}", "{2}"], ALIAS,
                               {"pattern": "[0-9a-f]{64}\\.[a-z0-9]{1,8}", "max_length": 73}, DISPLAY_NAME, timeout=600),
    "kakao.leave": request("write-outside", [VAULT_BIN, "--leave", "{0}"], ALIAS),
}
SNOWFLAKE = re.compile(r"[1-9][0-9]{16,19}")
RULE_LINE = re.compile(r"(\S+)\s+\S+\s*=\s*(?:\(([^)]*)\)\s*)?((?:[A-Z_]+:\s*)*)(.*)")


class Stop(Exception):
    """A REFUSE line: nothing further is done."""


@dataclass(frozen=True)
class Ids:
    kakao_uid: int
    kakao_gid: int
    lead_uid: int
    lead_gid: int
    root_uid: int = 0
    root_gid: int = 0
    vault_uid: int = 0
    vault_gid: int = 0


def need(ok: bool, why: str) -> None:
    if not ok:
        raise Stop(why)


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def tree(path: Path) -> str:
    """sha256 of '<file sha256>  ./<relative path>' lines in byte order of the path (the MIS lines' tree())."""
    digest = hashlib.sha256()
    for p in sorted(path.rglob("*"), key=lambda p: os.fsencode(str(p))):
        st = p.lstat()
        if stat.S_ISDIR(st.st_mode):
            continue
        need(stat.S_ISREG(st.st_mode), f"/{p} is not a plain file")
        digest.update(f"{sha(p.read_bytes())}  ./{p.relative_to(path)}\n".encode())
    return digest.hexdigest()


def name_of(uid: int, gid: int) -> str:
    try:
        user = pwd.getpwuid(uid).pw_name
    except KeyError:
        user = str(uid)
    try:
        group = grp.getgrgid(gid).gr_name
    except KeyError:
        group = str(gid)
    return f"{user}:{group}"


def describe(path: Path) -> str:
    st = path.lstat()
    kind = ("dir" if stat.S_ISDIR(st.st_mode) else "file" if stat.S_ISREG(st.st_mode)
            else "symlink" if stat.S_ISLNK(st.st_mode) else "other")
    return f"{kind} {name_of(st.st_uid, st.st_gid)} {stat.S_IMODE(st.st_mode):04o}"


def key_names(path: Path) -> list[str]:
    """Names only: top-level JSON keys, or the KEY of each KEY=value line."""
    data = path.read_bytes()[:1 << 20]
    if path.name.endswith(".json"):
        try:
            parsed = json.loads(data)
        except ValueError:
            return ["<not json>"]
        return sorted(parsed) if isinstance(parsed, dict) else [f"<{type(parsed).__name__}>"]
    return [m[1] for m in re.finditer(r"(?m)^[ \t]*(?:export[ \t]+)?([A-Za-z_][A-Za-z0-9_]*)[ \t]*=", data.decode("utf-8", "replace"))]


def sudo_rules(text: str) -> list[tuple[str, str, list[str]]]:
    rules = []
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith("#") and not line.startswith("#include"):
            continue
        match = RULE_LINE.fullmatch(line)
        if not match or line.startswith(("Defaults", "#include", "@include")):
            rules.append((line.split()[0], "-", ["<not a user rule>"]))
            continue
        commands = [c.strip() for c in match[4].split(",") if c.strip()]
        rules.append((match[1], match[2] or "root", commands))
    return rules


def command_shape(command: str) -> str:
    path, _, args = command.partition(" ")
    return f"{path}(any args)" if not args else f"{path}(fixed args)"


def kakao_commands(source: bytes) -> set[tuple[str, ...]]:
    """The subcommands kakao.py lets through: ALLOWED pairs, ALONE words, and its upload-tar branch."""
    tree = ast.parse(source)
    names: dict[str, object] = {}
    for node in tree.body:
        if isinstance(node, ast.Assign) and len(node.targets) == 1 and isinstance(node.targets[0], ast.Name):
            try:
                names[node.targets[0].id] = ast.literal_eval(node.value)
            except ValueError:
                continue
    commands = {tuple(pair) for pair in names.get("ALLOWED", set())}
    commands |= {(word,) for word in names.get("ALONE", set())}
    if b'("message", "upload-tar")' in source:
        commands.add(("message", "upload-tar"))
    return commands


def shape(root: Path, say: Callable[[str], None]) -> None:
    etc = root / ETC
    say(f"SHAPE /{ETC} {describe(etc)}")
    for path in sorted(etc.iterdir()):
        line = f"  {path.name} {describe(path)}"
        if stat.S_ISREG(path.lstat().st_mode):
            line += " keys=" + (",".join(key_names(path)) or "-")
        say(line)
    for sudo in (OKDORI_SUDO, SUDO):
        path = root / sudo
        if not os.path.lexists(path):
            say(f"SHAPE /{sudo} absent")
            continue
        say(f"SHAPE /{sudo} {describe(path)}")
        for subject, runas, commands in sudo_rules(path.read_text()):
            say(f"  rule subject={subject} runas={runas} commands={','.join(command_shape(c) for c in commands)}")


def parity(root: Path, say: Callable[[str], None]) -> None:
    """okdori's line must reach exactly what PARITY gives the lead, through kakao's own allow-list."""
    rules = sudo_rules((root / OKDORI_SUDO).read_text())
    allowed = kakao_commands((root / KAKAO).read_bytes())
    say("PARITY kakao subcommands: " + ", ".join(" ".join(c) for c in sorted(allowed)))
    expected = [("okdori", ACCOUNT, [KAKAO_BIN])]
    problems = []
    if rules != expected:
        problems.append(f"sudo rules are {[(s, r, [command_shape(c) for c in cs]) for s, r, cs in rules]}, "
                        f"expected okdori runas {ACCOUNT} {KAKAO_BIN}(any args)")
    if extra := allowed - set(PARITY) - USAGE_ONLY:
        problems.append("the line permits more than the vault requests: " + ", ".join(" ".join(c) for c in sorted(extra)))
    if missing := set(PARITY) - allowed:
        problems.append("the vault requests give more than the line: " + ", ".join(" ".join(c) for c in sorted(missing)))
    for problem in problems:
        say("REFUSE parity: " + problem)
    need(not problems, "okdori's command set differs from the vault requests; nothing installed")
    for command, name in sorted(PARITY.items()):
        say(f"PASS parity {' '.join(command)} -> {name}")


def regular(path: Path, uid: int) -> bytes:
    st = path.lstat()
    need(stat.S_ISREG(st.st_mode) and st.st_uid == uid and not st.st_mode & 0o022 and st.st_nlink == 1,
         f"/{path} is not a plain file owned by {uid}")
    return path.read_bytes()


def put(path: Path, data: bytes, mode: int, uid: int, gid: int) -> None:
    fd, temp = tempfile.mkstemp(dir=path.parent, prefix=".")
    try:
        with os.fdopen(fd, "wb") as out:
            out.write(data)
            os.fchown(out.fileno(), uid, gid)
            os.fchmod(out.fileno(), mode)
            out.flush()
            os.fsync(out.fileno())
        os.replace(temp, path)
    finally:
        Path(temp).unlink(missing_ok=True)


def directory(path: Path, mode: int, uid: int, gid: int) -> None:
    if not os.path.lexists(path):
        path.mkdir(mode=mode)
        os.chown(path, uid, gid)
        path.chmod(mode)
    st = path.lstat()
    need(stat.S_ISDIR(st.st_mode) and (st.st_uid, st.st_gid, stat.S_IMODE(st.st_mode)) == (uid, gid, mode),
         f"/{path} exists with another owner or mode")


def keep_file(path: Path, uid: int, gid: int) -> None:
    """Ledgers and logs: created empty once, never reset."""
    if not os.path.lexists(path):
        put(path, b"", 0o600, uid, gid)
    st = path.lstat()
    need(stat.S_ISREG(st.st_mode) and st.st_uid == uid and stat.S_IMODE(st.st_mode) == 0o600,
         f"/{path} exists with another owner or mode")


def ask_ids(ask: Callable[[str], str], prompt: str) -> list[str]:
    answer = ask(prompt).strip()
    ids = [part.strip() for part in answer.split(",") if part.strip()]
    need(all(re.fullmatch(r"[0-9]{1,20}", i) for i in ids), "ids are digits only")
    return ids


def yes(ask: Callable[[str], str], prompt: str) -> bool:
    return ask(prompt).strip().lower() in ("", "y", "yes")


def known_rooms(root: Path) -> dict[str, dict]:
    """The watcher's room list (name -> id, type); root reads it, only names reach the screen."""
    try:
        known = json.loads((root / WATCH_ROOMS).read_bytes())
    except (OSError, ValueError):
        return {}
    if not isinstance(known, dict):
        return {}
    return {n: v for n, v in known.items() if isinstance(v, dict) and re.fullmatch(r"[0-9]{1,20}", str(v.get("id")))}


def label(name: str | None) -> str:
    """A room as the screen may show it: the watcher names a room without a display name by its chat id."""
    return name if name and not re.fullmatch(r"[0-9]+", name) else "(no name on record)"


def picker(known: dict[str, dict], ask: Callable[[str], str], say: Callable[[str], None]) -> Callable[[str], str | None]:
    names = sorted(known)
    say(f"rooms the watcher knows: {len(names)}")
    for i, name in enumerate(names, 1):
        say(f"  [{i}] {label(name)}")

    def pick(prompt: str) -> str | None:
        answer = ask(prompt).strip()
        if not answer:
            return None
        need(answer.isdigit() and 1 <= int(answer) <= len(names), "pick a listed number")
        return str(known[names[int(answer) - 1]]["id"])
    return pick


def owner_self(root: Path, ask: Callable[[str], str], say: Callable[[str], None]) -> dict:
    """D-K3: the owner's self chat, found by KakaoTalk's own name or memo-chat type; Y keeps it, n picks by number."""
    known = known_rooms(root)
    found = [n for n, v in known.items() if n == SELF_CHAT_NAME or v.get("type") == SELF_CHAT_TYPE]
    if len(found) == 1:
        say(f"owner-self = {label(found[0])} (standing)")
        if yes(ask, "이대로? [Y/n] "):
            return {"owner-self": {"chat": str(known[found[0]]["id"]), "class": "standing"}}
    chat = picker(known, ask, say)("number of the owner's own chat (나와의 채팅) for owner-self [Enter = none]: ")
    return {} if chat is None else {"owner-self": {"chat": chat, "class": "standing"}}


def ask_rooms(root: Path, ask: Callable[[str], str], say: Callable[[str], None]) -> dict:
    """--rooms (D-K1): owner-self, then further rooms by number; names are shown, ids never."""
    rooms = owner_self(root, ask, say)
    pick = picker(known_rooms(root), ask, say)
    while (chat := pick("another room number to allow [Enter = done]: ")) is not None:
        alias = ask("  alias (a-z 0-9 -): ").strip()
        need(re.fullmatch(ALIAS["pattern"], alias) is not None and alias not in rooms and not alias.startswith("zz-probe"),
             "alias must be new and match [a-z0-9][a-z0-9-]{0,31}")
        kind = ask("  class standing|confirm (confirm = spouse rule, owner card or owner reply): ").strip()
        need(kind in ("standing", "confirm"), "class is standing or confirm")
        rooms[alias] = {"chat": chat, "class": kind}
    asked = []
    while (chat := pick("room number read only on the owner's ask (D-K5) [Enter = done]: ")) is not None:
        asked.append(chat)
    authors = ask_ids(ask, "KakaoTalk user ids under the spouse-confirm rule, comma-separated [Enter = none]: ")
    listed = ", ".join(alias + "=" + entry["class"] for alias, entry in rooms.items()) or "none: every send refused"
    say(f"allow-list: {len(rooms)} rooms ({listed}), {len(asked)} ask-only rooms, {len(authors)} confirm authors")
    return {"rooms": rooms, "confirm_authors": authors, "ask_rooms": asked}


def alias_for(name: str, chat: str, taken: set[str]) -> str:
    """An alias the lead can work out from the room name alone: romanized Hangul, ascii kept, anything else '-'."""
    parts = []
    for ch in name:
        code = ord(ch) - 0xAC00
        if 0 <= code < 11172:
            parts.append(INITIALS[code // 588] + MEDIALS[code % 588 // 28] + FINALS[code % 28])
        else:
            parts.append(ch.lower() if ch.isascii() and ch.isalnum() else "-")
    alias = re.sub(r"-+", "-", "".join(parts)).strip("-")[:32].strip("-")

    def free(candidate: str) -> bool:
        return (re.fullmatch(ALIAS["pattern"], candidate) is not None and candidate[:1].isalpha()
                and not candidate.startswith("zz-probe") and candidate not in taken and candidate != "owner-self")

    if free(alias):
        return alias
    # A clash keeps the name and adds the chat id's hash, widened until free; a name that cannot lead an alias
    # (a digit first, the probe's reserved prefix) becomes "room".
    base = alias if alias[:1].isalpha() and not alias.startswith("zz-probe") else "room"
    digest = sha(chat.encode())
    for width in range(4, 28):
        candidate = f"{base[:31 - width].strip('-') or 'room'}-{digest[:width]}"
        if free(candidate):
            return candidate
    raise Stop(f"no free alias for a room ({len(taken)} taken)")


def rooms_changed(installed: dict, installed_asked: list, rooms: dict, asked: list) -> list[str]:
    """Installed rooms a proposal drops or changes (alias, chat or class) and ask-only rooms it drops."""
    return ([f"{alias} {'dropped' if alias not in rooms else 'changed'}" for alias, room in installed.items()
             if rooms.get(alias) != room] + [f"ask-only {i + 1} dropped" for i, c in enumerate(installed_asked)
                                             if c not in asked])


def propose_rooms(root: Path, ids: Ids, stage: Path, ask: Callable[[str], str], say: Callable[[str], None]) -> dict:
    """D-K1 prefilled, merged into the installed list: every installed room keeps its alias and class and every
    hand-picked ask-only room stays; only chats not listed yet are added (owner-self, the rooms OkDori answered in as
    standing, its 1:1 rooms as owner-ask-only). A proposal that would drop or change an installed entry is refused."""
    defaults = stage / ROOM_DEFAULTS
    need(defaults.lstat().st_mode & 0o077 == 0, f"{ROOM_DEFAULTS} is not root-only")
    try:
        data = json.loads(regular(defaults, ids.root_uid))
    except (ValueError, RecursionError):
        raise Stop(f"{ROOM_DEFAULTS} is malformed") from None
    answered = data.get("answered") if isinstance(data, dict) else None
    need(isinstance(answered, list) and all(
        isinstance(e, dict) and isinstance(e.get("chat"), str) and re.fullmatch(r"[0-9]{1,20}", e["chat"])
        and (e.get("name") is None or isinstance(e.get("name"), str)) for e in answered), f"{ROOM_DEFAULTS} is malformed")
    current = json.loads(regular(root / ROOMS, ids.root_uid))
    installed: dict[str, dict] = dict(current.get("rooms", {}))
    installed_asked: list[str] = list(current.get("ask_rooms", []))
    known = known_rooms(root)
    by_chat = {str(v["id"]): (n, v.get("type")) for n, v in known.items()}
    rooms: dict[str, dict] = {alias: dict(room) for alias, room in installed.items()}
    listed = lambda chat: any(room["chat"] == chat for room in rooms.values())
    if "owner-self" not in rooms:
        found = [n for n, v in known.items() if n == SELF_CHAT_NAME or v.get("type") == SELF_CHAT_TYPE]
        if len(found) == 1 and not listed(str(known[found[0]]["id"])):
            rooms["owner-self"] = {"chat": str(known[found[0]]["id"]), "class": "standing"}
        else:
            say("owner-self: no single self chat (나와의 채팅) found in the watcher's rooms; pick it (--test-send needs it)")
            chat = picker(known, ask, say)("number of the owner's own chat (나와의 채팅) for owner-self [Enter = none]: ")
            if chat is not None and not listed(chat):
                rooms["owner-self"] = {"chat": chat, "class": "standing"}
            else:
                say("owner-self: none, so --test-send has no target until --rooms adds it")
    for entry in answered:
        if listed(entry["chat"]):
            continue
        names = (by_chat.get(entry["chat"], (None, None))[0], entry.get("name"))
        name = next((n for n in names if label(n) == n), "")  # a room named by its id gets a hashed alias
        rooms[alias_for(name, entry["chat"], set(rooms))] = {"chat": entry["chat"], "class": "standing"}
    typed = sorted(c for c, (_, kind) in by_chat.items() if kind in ONE_TO_ONE)
    asked = installed_asked + [c for c in typed if c not in installed_asked]
    untyped = sum(1 for _, kind in by_chat.values() if not kind)
    # Nothing installed may go or loosen; the merge above keeps all of it, so this only guards a future change.
    changed = rooms_changed(installed, installed_asked, rooms, asked)
    need(not changed, f"the proposal would drop or change installed entries ({', '.join(changed)}); nothing changed")
    # A watcher name wins only when it is a name; one the watcher made from the chat id keeps the defaults' name.
    named = {**{e["chat"]: e.get("name") for e in answered}, **{c: n for c, (n, _) in by_chat.items() if label(n) == n}}
    added = {alias: room for alias, room in rooms.items() if alias not in installed}
    say(f"allow-list proposal: keeps the {len(installed)} installed rooms and {len(installed_asked)} ask-only rooms "
        f"unchanged; dropped or changed: none")
    say(f"  adds {len(added)} rooms" + (":" if added else ""))
    for alias, room in added.items():
        say(f"  + {alias:<22} {label(named.get(room['chat']))}  {room['class']}")
    new_asked = asked[len(installed_asked):]
    say(f"  adds {len(new_asked)} owner-ask-only rooms (1:1 by KakaoTalk's own type)"
        + (": " + ", ".join(label(named.get(c)) for c in new_asked) if new_asked else ""))
    if untyped:
        say(f"  {untyped} rooms have no type on record yet and are not owner-ask-only")
    authors = current.get("confirm_authors", [])
    if not authors:
        say("spouse-confirm authors: none on record (형수님's KakaoTalk id is not in OkDori's readable records); n adds one")
    return {"rooms": rooms, "confirm_authors": authors, "ask_rooms": asked}


def rooms_command(root: Path, ids: Ids, stage: Path, ask: Callable[[str], str], say: Callable[[str], None]) -> None:
    """--rooms: the installed list must be root's before any question; then the proposal for one Y, or room by room."""
    need(os.path.lexists(root / ROOMS), f"/{ROOMS} is missing: the kakao vault line comes first; nothing changed")
    regular(root / ROOMS, ids.root_uid)
    if (stage / ROOM_DEFAULTS).exists():
        allow = propose_rooms(root, ids, stage, ask, say)
        if not yes(ask, "이대로? [Y/n] "):
            allow = ask_rooms(root, ask, say)
    else:
        allow = ask_rooms(root, ask, say)
    write_rooms(root, ids, allow)
    say(f"PASS allow-list replaced: {len(allow['rooms'])} rooms, {len(allow['ask_rooms'])} owner-ask-only, "
        f"{len(allow['confirm_authors'])} spouse-confirm authors")


def write_rooms(root: Path, ids: Ids, allow: dict) -> None:
    before = regular(root / ROOMS, ids.root_uid)
    if not os.path.lexists(root / ROOMS_BACKUP):
        put(root / ROOMS_BACKUP, before, 0o640, ids.root_uid, ids.kakao_gid)
    put(root / ROOMS, json.dumps(allow, indent=2, ensure_ascii=False).encode() + b"\n", 0o640, ids.root_uid, ids.kakao_gid)


def rooms_rollback(root: Path, ids: Ids, say: Callable[[str], None]) -> None:
    backup = root / ROOMS_BACKUP
    if not os.path.lexists(backup):
        say("PASS allow-list: no --rooms change to undo")
        return
    put(root / ROOMS, regular(backup, ids.root_uid), 0o640, ids.root_uid, ids.kakao_gid)
    backup.unlink()
    say("PASS allow-list back to what it was before --rooms")


def env_values(text: str, key: str) -> list[str]:
    return [m[2] for m in re.finditer(rf"(?m)^[ \t]*(?:export[ \t]+)?{key}[ \t]*=[ \t]*([\"']?)([A-Za-z0-9_.,-]+)\1[ \t]*$", text)]


def vault_card(root: Path) -> dict | None:
    """The vault's card bot as dori-vault.json names it: ids only; its token is never read here."""
    try:
        card = json.loads((root / LEAD_CFG).read_bytes())["discord_card"]
        settings = {"owner_id": str(card["owner_id"]), "card_bot_id": str(card["card_bot_id"]),
                    "allowed_channel_ids": [str(c) for c in card["allowed_channel_ids"]]}
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        return None
    ok = all(SNOWFLAKE.fullmatch(i) for i in [settings["owner_id"], settings["card_bot_id"], *settings["allowed_channel_ids"]])
    return settings if ok else None


def gate_bot(root: Path, ids: Ids) -> tuple[str, str] | None:
    """The gate's own bot token, read as root from the file its config names, only when that bot is GATE_BOT."""
    try:
        proof = json.loads(regular(root / GATE_CFG, ids.root_uid))["owner_proof"]
        source = str(proof["token_file"])
        need(str(proof.get("bot_id")) == GATE_BOT and source.startswith("/"), "the gate's bot is another one")
        st = (root / source[1:]).lstat()
        need(stat.S_ISREG(st.st_mode) and st.st_nlink == 1 and not st.st_mode & 0o022, f"{source} is not a plain file")
        token = (root / source[1:]).read_text().strip()
        need(re.fullmatch(r"[A-Za-z0-9_.-]{20,200}", token) is not None, f"{source} holds no bot token")
        return source, token
    except (OSError, ValueError, KeyError, TypeError, AttributeError, Stop):
        return None


def lead_owners(root: Path, ids: Ids) -> list[str]:
    """Only DORI_DISCORD_OWNER of the lead's env file, to cross-check the owner id; nothing else of it is read."""
    try:
        text = regular(root / LANE_ENV, ids.lead_uid).decode("utf-8", "replace")
    except (OSError, Stop):
        return []
    return [o for v in env_values(text, OWNER_KEY) for o in v.split(",") if o]


def discord_settings(root: Path, ids: Ids, ask: Callable[[str], str], say: Callable[[str], None],
                     approval: str | None = None) -> tuple[dict, dict | None]:
    """D-K4: owner cards and owner replies are read as dori-vault with the vault's card bot; one Y accepts it.
    Returns the owner_reply settings and, when the vault has no card bot yet and the owner approved sharing the gate's
    bot (approval = his message id), that bot's card plan."""
    card, plan = vault_card(root), None
    if card:
        need(card["owner_id"] in lead_owners(root, ids),
             f"the vault card bot's owner {card['owner_id']} is not {OWNER_KEY} of the lead's env file; nothing installed")
        say(f"Discord checks: run as dori-vault ({CHECK_BIN}) with the vault's own card bot {card['card_bot_id']}: owner "
            f"{card['owner_id']} (dori-vault.json, same as {OWNER_KEY}), card channels "
            f"{','.join(card['allowed_channel_ids']) or 'none'}; its token stays in /var/lib/dori-vault")
    elif approval is None:
        say(f"Discord checks: run as dori-vault ({CHECK_BIN}); no card bot in dori-vault.json, and the gate's bot is used "
            "only with the owner's approval (--gate-bot-approval <his message id>), so cards and owner replies stay "
            "refused; name-calls work")
    elif (gate := gate_bot(root, ids)) and len(owners := lead_owners(root, ids)) == 1:
        source, token = gate
        plan = {"card": {"owner_id": owners[0], "card_bot_id": GATE_BOT, "allowed_channel_ids": [],
                         "token_env": "/" + str(VAULT_TOKEN), "replay_ledger": "/" + str(VAULT_LEDGER)}, "token": token,
                "approval": approval}
        say(f"Discord checks: run as dori-vault ({CHECK_BIN}) with the gate's bot {GATE_BOT} as the vault's card bot: its "
            f"token copied from {source} to /{VAULT_TOKEN} (dori-vault 0600, never shown) and discord_card written to "
            f"/{LEAD_CFG}; owner {owners[0]} ({OWNER_KEY}); owner's approval {approval}; no card channel yet, so owner "
            "cards stay refused and owner replies are read")
    else:
        say(f"Discord checks: run as dori-vault ({CHECK_BIN}); no card bot in dori-vault.json and none usable from "
            f"/{GATE_CFG}, so cards and owner replies stay refused; name-calls work")
    say(f"owner replies answer the lead bot {ZZANG_BOT}'s confirm in {CONFIRM_CHANNEL}")
    need(yes(ask, "이대로? [Y/n] "), "not confirmed; nothing installed")
    return {"channel_id": CONFIRM_CHANNEL, "bot_id": ZZANG_BOT}, plan


def vault_card_apply(root: Path, ids: Ids, plan: dict) -> bytes:
    """Token copy, ledger and discord_card for dori-vault.json; returns dori-vault.json's bytes from before."""
    before = regular(root / LEAD_CFG, ids.root_uid)
    config = json.loads(before)
    need("discord_card" not in config, f"/{LEAD_CFG} got a card bot meanwhile; nothing changed")
    keys = root / VAULT_KEYS
    if not keys.exists():
        directory(keys, 0o700, ids.vault_uid, ids.vault_gid)
    st = keys.lstat()
    reachable = st.st_uid == ids.vault_uid or st.st_mode & 0o001 or (st.st_gid == ids.vault_gid and st.st_mode & 0o010)
    need(stat.S_ISDIR(st.st_mode) and st.st_uid in (ids.root_uid, ids.vault_uid) and not st.st_mode & 0o022 and reachable,
         f"/{VAULT_KEYS} is not a vault directory dori-vault can enter")
    directory(root / VAULT_TOKEN.parent, 0o700, ids.vault_uid, ids.vault_gid)
    put(root / VAULT_TOKEN, f"DISCORD_BOT_TOKEN={plan['token']}\n".encode(), 0o600, ids.vault_uid, ids.vault_gid)
    keep_file(root / VAULT_LEDGER, ids.vault_uid, ids.vault_gid)
    put(root / CARD_MARK, json.dumps({**plan["card"], "owner_approval": plan["approval"]}, sort_keys=True).encode() + b"\n",
        0o600, ids.root_uid, ids.root_gid)
    info = (root / LEAD_CFG).stat()
    put(root / LEAD_CFG, json.dumps({**config, "discord_card": plan["card"]}, indent=2).encode() + b"\n",
        stat.S_IMODE(info.st_mode), info.st_uid, info.st_gid)
    return before


def vault_card_rollback(root: Path, ids: Ids, say: Callable[[str], None]) -> None:
    if not os.path.lexists(root / CARD_MARK):
        say(f"PASS /{LEAD_CFG}: no card bot written by this install")
        return
    ours = json.loads((root / CARD_MARK).read_bytes())
    ours.pop("owner_approval", None)
    config = json.loads(regular(root / LEAD_CFG, ids.root_uid))
    if config.get("discord_card") == ours:
        del config["discord_card"]
        info = (root / LEAD_CFG).stat()
        put(root / LEAD_CFG, json.dumps(config, indent=2).encode() + b"\n", stat.S_IMODE(info.st_mode), info.st_uid, info.st_gid)
        say(f"PASS /{LEAD_CFG}: the gate bot's discord_card removed")
    else:
        say(f"PASS /{LEAD_CFG}: discord_card changed since this install; left as it is")
    (root / VAULT_TOKEN).unlink(missing_ok=True)
    (root / CARD_MARK).unlink()
    say(f"PASS /{VAULT_TOKEN} removed (ledger kept)")


def vault_config(reply: dict) -> dict:
    return {"redact_from": [], "card_checker": [VAULT_BIN, "--check"], "owner_reply": reply, "requests": REQUESTS}


def apply(root: Path, ids: Ids, helper: bytes, check: bytes, wrapper: bytes, rooms: dict, reply: dict,
          plan: dict | None, run: Callable[..., subprocess.CompletedProcess]) -> None:
    created: list[Path] = []
    wrapper_before = vault_before = None
    try:
        if plan is not None:
            vault_before = vault_card_apply(root, ids, plan)
            created += [root / VAULT_TOKEN, root / CARD_MARK]
        current = sha(regular(root / WRAPPER, ids.root_uid))
        need(current in (PINS["vault-request.before"], PINS["vault-request"]),
             "/usr/local/bin/vault-request is neither the pinned release nor this one")
        if current != PINS["vault-request"]:
            # Optional per-request bounds only; every existing account config runs unchanged on it.
            wrapper_before = (root / WRAPPER).read_bytes()
            put(root / WRAPPER, wrapper, 0o755, ids.root_uid, ids.root_gid)
            # The rollback puts the earlier wrapper back only when this mark says this install swapped it.
            put(root / WRAPPER_MARK, f"{PINS['vault-request.before']}\n".encode(), 0o640, ids.root_uid, ids.root_gid)
            created.append(root / WRAPPER_MARK)
        directory(root / VAULT, 0o700, ids.kakao_uid, ids.kakao_gid)
        (root / STALE_TOKEN).unlink(missing_ok=True)
        for ledger in ("discord-replay.log", "kakao-replay.log"):
            keep_file(root / VAULT / ledger, ids.kakao_uid, ids.kakao_gid)
        for spool in SPOOLS:
            # The lead may create files there but not list them; sticky: it cannot remove another's.
            directory(root / spool, 0o1730, ids.kakao_uid, ids.lead_gid)
        directory(root / LOGS, 0o750, ids.root_uid, ids.kakao_gid)
        for log in ("requests.jsonl", "reply.jsonl"):
            keep_file(root / LOGS / log, ids.kakao_uid, ids.kakao_gid)
        # A backup from an earlier list is stale once this one is written: the first --rooms backs up this one.
        (root / ROOMS_BACKUP).unlink(missing_ok=True)
        for path, data, mode, gid in (
                (HELPER, helper, 0o755, ids.root_gid),
                (DISCORD_CHECK, check, 0o755, ids.root_gid),
                (ROOMS, json.dumps(rooms, indent=2, ensure_ascii=False).encode() + b"\n", 0o640, ids.kakao_gid),
                (VAULT_CFG, json.dumps(vault_config(reply), indent=2).encode() + b"\n", 0o644, ids.root_gid)):
            put(root / path, data, mode, ids.root_uid, gid)
            created.append(root / path)
        for drop_in, rule in ((SUDO, RULE), (SUDO_CHECK, CHECK_RULE)):
            staged = root / drop_in.parent / f".{drop_in.name}.new"
            put(staged, rule.encode(), 0o440, ids.root_uid, ids.root_gid)
            created.append(staged)
            need(run(["/usr/sbin/visudo", "-cqf", str(staged)]).returncode == 0, f"visudo refused /{drop_in}")
            os.replace(staged, root / drop_in)
            created.append(root / drop_in)
        need(run(["/usr/sbin/visudo", "-cq"]).returncode == 0, "visudo refused the whole sudoers after the drop-ins")
    except BaseException:
        for path in reversed(created):
            path.unlink(missing_ok=True)
        if wrapper_before is not None:
            put(root / WRAPPER, wrapper_before, 0o755, ids.root_uid, ids.root_gid)
        if vault_before is not None:
            info = (root / LEAD_CFG).stat()
            put(root / LEAD_CFG, vault_before, stat.S_IMODE(info.st_mode), info.st_uid, info.st_gid)
        raise


def verify(root: Path, ids: Ids, helper_sha: str, run: Callable[..., subprocess.CompletedProcess],
           say: Callable[[str], None]) -> None:
    expected = [(HELPER, ids.root_uid, ids.root_gid, 0o755), (ROOMS, ids.root_uid, ids.kakao_gid, 0o640),
                (VAULT_CFG, ids.root_uid, ids.root_gid, 0o644), (SUDO, ids.root_uid, ids.root_gid, 0o440),
                (DISCORD_CHECK, ids.root_uid, ids.root_gid, 0o755), (SUDO_CHECK, ids.root_uid, ids.root_gid, 0o440),
                (VAULT / "discord-replay.log", ids.kakao_uid, ids.kakao_gid, 0o600),
                (VAULT / "kakao-replay.log", ids.kakao_uid, ids.kakao_gid, 0o600),
                (LOGS / "requests.jsonl", ids.kakao_uid, ids.kakao_gid, 0o600),
                (LOGS / "reply.jsonl", ids.kakao_uid, ids.kakao_gid, 0o600),
                (VAULT, ids.kakao_uid, ids.kakao_gid, 0o700), (LOGS, ids.root_uid, ids.kakao_gid, 0o750),
                *[(spool, ids.kakao_uid, ids.lead_gid, 0o1730) for spool in SPOOLS]]
    for path, uid, gid, mode in expected:
        st = (root / path).lstat()
        ok = (st.st_uid, st.st_gid, stat.S_IMODE(st.st_mode)) == (uid, gid, mode)
        digest = f" sha256:{sha((root / path).read_bytes())[:12]}" if stat.S_ISREG(st.st_mode) else ""
        say(f"{'PASS' if ok else 'REFUSE'} /{path} {name_of(st.st_uid, st.st_gid)} {stat.S_IMODE(st.st_mode):04o}{digest}")
        need(ok, f"/{path} has the wrong owner or mode")
    need(sha((root / HELPER).read_bytes()) == helper_sha, "installed kakao-vault is not the pinned file")
    say(f"PASS kakao-vault sha256 {helper_sha}")
    need(sha((root / DISCORD_CHECK).read_bytes()) == PINS["kakao-card-check"], "installed kakao-card-check is not the pinned file")
    need((root / SUDO_CHECK).read_text() == CHECK_RULE, f"/{SUDO_CHECK} is not the one rule")
    need(not os.path.lexists(root / STALE_TOKEN), f"/{STALE_TOKEN} is still there")
    if os.path.lexists(root / CARD_MARK):
        st = (root / VAULT_TOKEN).lstat()
        ok = (st.st_uid, st.st_gid, stat.S_IMODE(st.st_mode)) == (ids.vault_uid, ids.vault_gid, 0o600)
        card = json.loads(regular(root / LEAD_CFG, ids.root_uid)).get("discord_card", {})
        need(ok and card.get("card_bot_id") == GATE_BOT, "the vault card bot is not in place")
        say(f"PASS /{VAULT_TOKEN} dori-vault 0600 (not shown); /{LEAD_CFG} card bot {GATE_BOT}, no card channel")
    say(f"PASS kakao-card-check sha256 {PINS['kakao-card-check']}; /{SUDO_CHECK}: dori-kakao may run only it, "
        f"as dori-vault; no Discord token in dori-kakao's reach")
    need(sha(regular(root / WRAPPER, ids.root_uid)) == PINS["vault-request"], "installed vault-request is not the pinned file")
    say(f"PASS /{WRAPPER} sha256 {PINS['vault-request']} (per-request bounds)")
    probe = run(["/" + str(WRAPPER), "kakao.reply", "zz-probe-unlisted", "0" * 64, "--card", "kakao:1/1"],
                as_kakao=True)
    last = json.loads((root / LOGS / "reply.jsonl").read_text().splitlines()[-1])
    ok = probe.returncode == 2 and probe.stderr.strip() == b"card" and last["result"] == "room-not-allowed"
    say(f"{'PASS' if ok else 'REFUSE'} probe through vault-request: rc {probe.returncode}, "
        f"checker result {last['result']} (unlisted room, nothing sent)")
    need(ok, "the wrapper probe did not refuse as expected")


def test_send(root: Path, ids: Ids, basis: str, run: Callable[..., subprocess.CompletedProcess],
              say: Callable[[str], None]) -> None:
    """D-K3: the owner's answer message is the one-use basis, spent in the vault's card ledger (discord_card's
    replay_ledger) so no card, reply or confirm can use it again; with no vault card bot there is no such basis."""
    need(SNOWFLAKE.fullmatch(basis) is not None, "the basis is a Discord message id")
    rooms = json.loads(regular(root / ROOMS, ids.root_uid))
    need("owner-self" in rooms.get("rooms", {}), "owner-self is not in the allow-list (run --rooms)")
    data = TEST_TEXT.encode()
    digest = sha(data)
    args = json.dumps(["owner-self", digest], ensure_ascii=False, separators=(",", ":")).encode()
    line = f"vault: {ACCOUNT} kakao.reply {sha(args)}"
    # Spent where kakao-card-check spends cards, replies and confirms, so none of them can use this message again.
    card = json.loads(regular(root / LEAD_CFG, ids.root_uid)).get("discord_card") or {}
    ledger = root / str(card["replay_ledger"]).lstrip("/") if card.get("replay_ledger") else root / VAULT / "discord-replay.log"
    fd = os.open(ledger, os.O_RDWR | os.O_APPEND | os.O_NOFOLLOW)
    with os.fdopen(fd, "rb") as file:
        fcntl.flock(fd, fcntl.LOCK_EX)
        need(not any(row.split(b" ", 1)[0] == basis.encode() for row in file.read().splitlines()),
             f"basis {basis} was already used; nothing sent")
        row = f"{basis} {sha(line.encode())}\n".encode()
        need(os.write(fd, row) == len(row), "ledger write failed; nothing sent")
        os.fsync(fd)
    draft = root / SPOOLS[0] / f"{digest}.txt"
    draft.unlink(missing_ok=True)
    put(draft, data, 0o600, ids.kakao_uid, ids.kakao_gid)
    result = run([VAULT_BIN if root == Path("/") else str(root / HELPER), "--send", "owner-self", digest], as_kakao=True)
    say(f"{'PASS' if result.returncode == 0 else 'REFUSE'} test send rc {result.returncode} alias owner-self "
        f"chars {len(TEST_TEXT)} (basis {basis} now used)")
    need(result.returncode == 0, "the test send did not succeed; the basis stays used, confirm on the phone first")


def log_mark(root: Path) -> tuple[int, int]:
    st = (root / WATCH_LOG).stat()
    return st.st_size, st.st_ino


def said(events: str, log: bytes) -> bool:
    """Whether one of these events is in the log: at the start of a line, after its time. A message or a room's name may
    hold the same words further in."""
    return re.search(rf"(?m)^(?:\S+ )?(?:{events})\b".encode(), log) is not None


def watcher_up(root: Path, ids: Ids, run: Callable[..., subprocess.CompletedProcess], mark: tuple[int, int]) -> bool:
    """Restart only dori-kakao-watch; up = active, and after `mark` (size, inode) of its log its login was taken or waits
    its turn. One that has stopped itself for its login (KAKAO_AUTH_*) is up too: no other tree would log in better, and the
    line says it. A release from before the one login prints only KAKAO_PROOF_READY. A log that shrank or is another file
    (rotated during the restart) is read from its start."""
    signs = ("KAKAO_SESSION_UP|KAKAO_SESSION_WAIT|KAKAO_AUTH_EXPIRED|KAKAO_AUTH_WAIT"
             if (root / WATCH_SRC / WATCH_PARTS[0]).exists() else "KAKAO_PROOF_READY")
    if run(["/usr/bin/systemctl", "restart", WATCH_UNIT]).returncode != 0:
        return False
    end = time.monotonic() + 150  # the watcher itself waits up to 60 s for the login's lock and 60 s for the login
    while time.monotonic() < end:
        with open(root / WATCH_LOG, "rb") as log:
            st = os.fstat(log.fileno())
            log.seek(mark[0] if st.st_ino == mark[1] and st.st_size >= mark[0] else 0)
            seen = log.read()
        if said(signs, seen) and run(["/usr/bin/systemctl", "is-active", "--quiet", WATCH_UNIT]).returncode == 0:
            return True
        time.sleep(1)
    return False


def reports_name_calls(ids: Ids, run: Callable[..., subprocess.CompletedProcess]) -> bool:
    """The installed proof code on a fake event (a row the watcher marked as a name-call), then the live socket."""
    script = ('import { handleKakaoProofRequest } from "/opt/dori-kakao/src/setups/discord-aoe/kakao-proof.ts";'
              'const row = { channel_id: "1", id: "2", author_id: "3", author_kind: "member",'
              ' sent_at: Date.now() / 1000, content: "x", mentions_self: true };'
              'console.log(JSON.stringify(handleKakaoProofRequest(\'{"chat":"1","log":"2","text":""}\', new Map([["1/2", row]]))));')
    fake = run([BUN, "-e", script], as_kakao=True)
    try:
        if fake.returncode != 0 or json.loads(fake.stdout).get("mentions_self") is not True:
            return False
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as peer:
            peer.settimeout(5)
            peer.connect("\0" + PROOF_SOCKET)
            _, uid, _ = struct.unpack("3i", peer.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
            peer.sendall(b'{"chat":"0","log":"0","text":""}\n')
            answer = json.loads(peer.recv(16384))
        return uid == ids.kakao_uid and answer.get("found") is False
    except (OSError, ValueError, AttributeError):
        return False


def live_watcher(root: Path, stage: Path, say: Callable[[str], None]) -> None:
    """The live kakao-watch.ts is one this release may replace; anything else is a newer live patch it would drop."""
    src = root / WATCH_SRC
    live = sha(b"".join((src / part).read_bytes() for part in (WATCH_FILE, *WATCH_PARTS) if (src / part).exists()))
    with tarfile.open(stage / "dori-mode-src.tar") as archive:
        names = set(archive.getnames())
        members = [archive.extractfile(str(part)) for part in (WATCH_FILE, *WATCH_PARTS) if str(part) in names]
        ours = sha(b"".join(member.read() for member in members if member))
    if live == WATCH_T5Q and not NEWROOM_IN_TREE:
        raise Stop("the live kakao-watch.ts carries t5q's new-room patch and this release's tree does not include it "
                   "yet (fork PR #616): a redeploy would drop it")
    known = {WATCH_RELEASE_BEFORE: "the release before", WATCH_T5Q: "t5q's new-room patch (in this tree too)",
             ours: "this tree's"}
    need(live in known, f"the live kakao-watch.ts (sha256 {live[:12]}) is neither the release before, t5q's new-room "
                        "patch nor this tree's: a redeploy would drop a newer live patch")
    say(f"PASS live kakao-watch.ts is {known[live]} (sha256 {live[:12]})")


def staged_tree(stage: Path, ids: Ids) -> str:
    digest = regular(stage / TREE_FILE, ids.root_uid).decode("ascii", "replace").strip()
    need(re.fullmatch(r"[0-9a-f]{64}", digest) is not None, f"{TREE_FILE} holds no tree digest")
    return digest


def redeploy_watcher(root: Path, ids: Ids, stage: Path, run: Callable[..., subprocess.CompletedProcess],
                     say: Callable[[str], None]) -> None:
    src, new, backup = root / WATCH_SRC, root / WATCH_NEW, root / WATCH_BACKUP
    need(not os.path.lexists(backup), f"/{WATCH_BACKUP} exists: an earlier redeploy was not rolled back")
    st = src.lstat()
    need(stat.S_ISDIR(st.st_mode) and st.st_uid == ids.root_uid, f"/{WATCH_SRC} is not root's directory")
    old, pinned = tree(src), staged_tree(stage, ids)
    shutil.rmtree(new, ignore_errors=True)
    new.mkdir(mode=0o755)
    with tarfile.open(stage / "dori-mode-src.tar") as archive:
        archive.extractall(new, filter="data")
    for path in [new, *new.rglob("*")]:
        os.lchown(path, ids.root_uid, ids.root_gid)
        path.chmod(0o755 if path.is_dir() or path.stat().st_mode & 0o111 else 0o644)
    need(tree(new) == pinned, f"the staged watcher tree is not the one {TREE_FILE} names")
    live_watcher(root, stage, say)
    mark = log_mark(root)
    os.rename(src, backup)
    os.rename(new, src)
    if watcher_up(root, ids, run, mark) and reports_name_calls(ids, run):
        with open(root / WATCH_LOG, "rb") as log:
            st = os.fstat(log.fileno())
            log.seek(mark[0] if st.st_ino == mark[1] and st.st_size >= mark[0] else 0)
            seen = log.read()
        # not every KAKAO_AUTH_ line: REFRESHED and RESUMED say that it goes on
        if said("KAKAO_AUTH_EXPIRED|KAKAO_AUTH_WAIT", seen):
            say(f"NOTE the watcher runs but has stopped itself for its login: see KAKAO_AUTH_ in /{WATCH_LOG}")
        say(f"PASS watcher on this tree (tree sha256 {pinned[:12]}, was {old[:12]}): only {WATCH_UNIT} restarted, "
            f"active, proof socket answers, mentions_self on a fake name-call; old tree kept at /{WATCH_BACKUP}")
        return
    shutil.rmtree(src)
    os.rename(backup, src)
    back = "restored and running" if watcher_up(root, ids, run, log_mark(root)) else (
        f"restored but NOT running: systemctl restart {WATCH_UNIT}")
    raise Stop(f"the new watcher did not come up or report name-calls; old tree {back}")


def rollback(root: Path, ids: Ids, stage: Path, run: Callable[..., subprocess.CompletedProcess],
             say: Callable[[str], None]) -> None:
    for path in (SUDO, SUDO_CHECK, VAULT_CFG, ROOMS, ROOMS_BACKUP, HELPER, DISCORD_CHECK, STALE_TOKEN):
        existed = os.path.lexists(root / path)
        (root / path).unlink(missing_ok=True)
        say(f"PASS /{path} {'removed' if existed else 'already absent'}")
    need(run(["/usr/sbin/visudo", "-cq"]).returncode == 0, "visudo refused the sudoers after removal")
    vault_card_rollback(root, ids, say)
    if os.path.lexists(root / WRAPPER_MARK):
        before = regular(stage / "vault-request.before", ids.root_uid)
        need(sha(before) == PINS["vault-request.before"], "staged earlier vault-request is not the pinned file")
        put(root / WRAPPER, before, 0o755, ids.root_uid, ids.root_gid)
        (root / WRAPPER_MARK).unlink()
        say(f"PASS /{WRAPPER} back to the earlier release (sha256 {sha(before)[:12]})")
    else:
        say(f"PASS /{WRAPPER} left as it was: this install did not swap it")
    if os.path.lexists(root / WATCH_BACKUP):
        shutil.rmtree(root / WATCH_SRC)
        os.rename(root / WATCH_BACKUP, root / WATCH_SRC)
        need(watcher_up(root, ids, run, log_mark(root)),
             f"earlier watcher tree is back but not running: systemctl restart {WATCH_UNIT}")
        say(f"PASS watcher back on the earlier tree (sha256 {tree(root / WATCH_SRC)[:12]}), running")
    else:
        say("PASS watcher: no redeploy to undo")
    say(f"PASS kept: /{VAULT} (ledgers), /{LOGS}, {', '.join('/' + str(s) for s in SPOOLS)}; /{OKDORI_SUDO} untouched")


def runner(ids: Ids) -> Callable[..., subprocess.CompletedProcess]:
    def run(argv: list[str], as_kakao: bool = False) -> subprocess.CompletedProcess:
        if not as_kakao:
            return subprocess.run(argv, capture_output=True, timeout=60, check=False)
        return subprocess.run(argv, user=ids.kakao_uid, group=ids.kakao_gid, extra_groups=[], cwd="/",
                              env={"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8", "HOME": "/var/lib/dori-kakao",
                                   "SUDO_UID": str(ids.lead_uid)},
                              stdin=subprocess.DEVNULL, capture_output=True, timeout=60, check=False)
    return run


def install(root: Path, ids: Ids, stage: Path, ask: Callable[[str], str], say: Callable[[str], None],
            run: Callable[..., subprocess.CompletedProcess], approval: str | None = None) -> None:
    shape(root, say)
    parity(root, say)
    for path, pin in LIVE_PINS.items():
        need(sha(regular(root / path, ids.root_uid)) == pin, f"/{path} is not the pinned release")
    helper, wrapper = regular(stage / "kakao-vault", ids.root_uid), regular(stage / "vault-request", ids.root_uid)
    check = regular(stage / "kakao-card-check", ids.root_uid)
    need(sha(helper) == PINS["kakao-vault"], "staged kakao-vault is not the pinned file")
    need(sha(check) == PINS["kakao-card-check"], "staged kakao-card-check is not the pinned file")
    staged_tree(stage, ids)
    need(sha(wrapper) == PINS["vault-request"], "staged vault-request is not the pinned file")
    need(sha(regular(stage / "vault-request.before", ids.root_uid)) == PINS["vault-request.before"],
         "staged earlier vault-request (for rollback) is not the pinned file")
    for path in (HELPER, DISCORD_CHECK, VAULT_CFG, ROOMS, SUDO, SUDO_CHECK, CARD_MARK):
        need(not os.path.lexists(root / path), f"/{path} exists: already installed (rollback line first)")
    try:
        live_watcher(root, stage, say)
    except Stop as stop:
        raise Stop(f"{stop}; nothing changed") from None
    reply, plan = discord_settings(root, ids, ask, say, approval)
    rooms = {"rooms": owner_self(root, ask, say), "confirm_authors": [], "ask_rooms": []}
    say(f"allow-list: {', '.join(rooms['rooms']) or 'empty: every send refused'}; more rooms later with --rooms")
    apply(root, ids, helper, check, wrapper, rooms, reply, plan, run)
    say("PASS installed")
    try:
        verify(root, ids, PINS["kakao-vault"], run, say)
        redeploy_watcher(root, ids, stage, run, say)
    except Exception as error:
        # Nothing of a half-verified install stays live: the same steps as the rollback line.
        say(f"REFUSE {error if isinstance(error, Stop) else type(error).__name__}; rolling back")
        rollback(root, ids, stage, run, say)
        raise Stop("install did not verify; rolled back, nothing of this line stays installed") from None


def main(argv: list[str]) -> None:
    need(os.geteuid() == 0, "run as root")
    stage = Path.cwd()
    st = stage.stat()
    need(stage.parent == Path("/root") and st.st_uid == 0 and stat.S_IMODE(st.st_mode) == 0o700,
         "run from a fresh 0700 stage under /root")
    kakao, lead = pwd.getpwnam(ACCOUNT), pwd.getpwnam(LEAD)
    need(kakao.pw_uid == ACCOUNT_UID and kakao.pw_dir == "/var/lib/dori-kakao", "dori-kakao is not UID 995")
    try:
        keeper = pwd.getpwnam(VAULT_ACCOUNT)
    except KeyError:
        raise Stop("no dori-vault account: owner cards and replies are read as it") from None
    ids = Ids(kakao.pw_uid, kakao.pw_gid, lead.pw_uid, lead.pw_gid, vault_uid=keeper.pw_uid, vault_gid=keeper.pw_gid)
    root, run = Path("/"), runner(ids)
    match argv:
        case ["--install"]:
            install(root, ids, stage, input, lambda line: print(line, flush=True), run)
        case ["--install", "--gate-bot-approval", approval] if SNOWFLAKE.fullmatch(approval):
            install(root, ids, stage, input, lambda line: print(line, flush=True), run, approval)
        case ["--rooms"]:
            rooms_command(root, ids, stage, input, print)
        case ["--rooms-rollback"]:
            rooms_rollback(root, ids, print)
        case ["--test-send", basis]:
            test_send(root, ids, basis, run, print)
        case ["--rollback"]:
            rollback(root, ids, stage, run, print)
        case _:
            raise Stop("usage: --install [--gate-bot-approval ID] | --rooms | --rooms-rollback | --test-send ID | --rollback")


if __name__ == "__main__":
    os.umask(0o077)
    try:
        main(sys.argv[1:])
    except Stop as stop:
        print(f"REFUSE {stop}", flush=True)
        raise SystemExit(3) from None
    except (OSError, ValueError, KeyError, subprocess.SubprocessError) as error:
        print(f"REFUSE stopped: {type(error).__name__}", flush=True)
        raise SystemExit(1) from None
