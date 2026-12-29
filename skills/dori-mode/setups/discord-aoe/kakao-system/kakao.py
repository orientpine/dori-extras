#!/usr/bin/python3 -I
"""KakaoTalk commands for the relay Dori, run as the watcher account through one sudo rule.

The relay Dori may list, read, send and mark read, never sign in or out, and never name a file: an upload arrives as
a tar on stdin (built by kakao-client.py from files the relay account itself can read), so no path the watcher
account can read reaches KakaoTalk. The watcher's login stays out of the relay Dori's reach, which is what lets
the gate trust the watcher's owner-basis socket by its account.

Nothing here logs in: every command is asked of the running watcher (kakao-watch.ts) on its local socket and runs on the
one connection it holds. Without a running watcher it is refused."""
from __future__ import annotations

import json
import os
import shutil
import socket
import sys
import tarfile
import tempfile
import time
from typing import BinaryIO, Callable, NamedTuple, Sequence

HOME = "/var/lib/dori-kakao"
SOCKET = HOME + "/state/kakao-watch.sock"
ALLOWED = {("chat", "list"), ("chat", "leave"), ("message", "list"), ("message", "send"),
           ("message", "mark-read"), ("member", "list")}
ALONE = {"whoami", "help", "--help", "-h", "--version", "-V"}
UPLOAD_VALUE_OPTIONS = {"--mime", "--as"}
UPLOAD_FLAGS = {"--pretty"}
MAX_UPLOAD_BYTES = 300 * 1024 * 1024
# As in kakao-commands.ts, which refuses it too; here before the file is written out.
MAX_FILE_BYTES = 60_000_000
MAX_UPLOAD_FILES = 30
# Each call has one budget from its start, unpacking included, and the watcher begins no file with
# less than a minute of it left and no text with less than 3 s.
# Each stays under kakao-vault.py's own timeout for the call (send 25 s, upload 590 s, reads 110 s): the vault kills this
# process then, and a send it gave up on must not go out afterwards.
BUDGETS = {("message", "send"): 20, ("message", "upload"): 580}
DEFAULT_BUDGET = 100
OFF = 3


class Answer(NamedTuple):
    code: int
    out: str
    err: str


Ask = Callable[[Sequence[str], float], Answer]


def ask(words: Sequence[str], budget: float, path: str = SOCKET) -> Answer:
    """One command asked of the running watcher: a JSON line each way (listen in kakao-watch.ts)."""
    deadline = time.monotonic() + budget
    reply = bytearray()
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as wire:
        wire.settimeout(budget)
        try:
            wire.connect(path)
        except (FileNotFoundError, ConnectionRefusedError):
            return Answer(OFF, "", "KAKAO_OFF the KakaoTalk watcher is not running; nothing was done, and no command logs in by itself\n")
        except OSError as error:
            return Answer(1, "", f"KAKAO_FAIL the watcher's socket cannot be opened ({type(error).__name__}): nothing was done\n")
        try:
            wire.sendall(json.dumps({"args": list(words), "budget": budget}).encode() + b"\n")
            while chunk := wire.recv(1 << 16):
                reply += chunk
                wire.settimeout(max(deadline - time.monotonic(), 0.001))
            answer = json.loads(reply)
            return Answer(int(answer["code"]), str(answer["out"]), str(answer["err"]))
        except TimeoutError:
            return Answer(124, "", f"KAKAO_TIMEOUT {' '.join(words[:2])} had no answer within {budget:.0f} s: it may still have"
                                   " been done, look in the room before asking again\n")
        except (OSError, ValueError, KeyError, TypeError) as error:
            return Answer(1, "", f"KAKAO_FAIL the watcher ended before it answered ({type(error).__name__}): look in the room"
                                 " before asking again\n")


def refuse(why: str) -> int:
    print(f"KAKAO_REFUSED {why}", file=sys.stderr)
    return 2


def unpack(stream: BinaryIO, into: str) -> list[str]:
    """Regular files with plain names only, in archive order; anything else refuses the whole upload."""
    paths: list[str] = []
    total = 0
    with tarfile.open(fileobj=stream, mode="r|") as archive:
        for member in archive:
            name = member.name
            if (not member.isreg() or not name or name != os.path.basename(name) or name in {".", ".."}
                    or name.startswith("-") or "\0" in name):
                raise ValueError(f"upload member {name!r} is not a plain regular file")
            if member.size > MAX_FILE_BYTES:
                raise ValueError(f"{name!r} is {member.size / 1e6:.1f} MB, over the {MAX_FILE_BYTES // 10**6} MB one file may be;"
                                 " nothing was sent, split it")
            total += member.size
            if len(paths) >= MAX_UPLOAD_FILES or total > MAX_UPLOAD_BYTES:
                raise ValueError("upload too large")
            target = os.path.join(into, name)
            source = archive.extractfile(member)
            if source is None:
                raise ValueError(f"upload member {name!r} has no data")
            descriptor = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
            with os.fdopen(descriptor, "wb") as handle:
                shutil.copyfileobj(source, handle)
            paths.append(target)
    if not paths:
        raise ValueError("upload has no files")
    return paths


def upload_options(args: Sequence[str]) -> tuple[list[str], str]:
    options: list[str] = []
    rest = list(args)
    while rest and rest[0].startswith("-"):
        option = rest.pop(0)
        if option in UPLOAD_FLAGS:
            options.append(option)
        elif option in UPLOAD_VALUE_OPTIONS and rest:
            options += [option, rest.pop(0)]
        else:
            raise ValueError(f"upload option {option!r} is not allowed")
    if len(rest) != 1:
        raise ValueError("upload-tar takes options and one chat id")
    return options, rest[0]


def main(args: Sequence[str], stdin: BinaryIO, *, home: str = HOME, asked: Ask = ask,
         clock: Callable[[], float] = time.monotonic) -> int:
    start = clock()

    def call(words: Sequence[str]) -> int:
        budget = BUDGETS.get(tuple(words[:2]), DEFAULT_BUDGET) - (clock() - start)
        if budget <= 0:
            return refuse("the files took the whole time to arrive; nothing was sent")
        answer = asked(words, budget)
        sys.stdout.write(answer.out)
        sys.stdout.flush()
        sys.stderr.write(answer.err)
        return answer.code

    if len(args) == 1 and args[0] in ALONE - {"whoami"}:
        print("kakao " + " | ".join(sorted({" ".join(words) for words in ALLOWED} | {"message upload", "whoami"})))
        return 0
    if list(args) == ["whoami"]:
        return call(args)
    if tuple(args[:2]) == ("message", "upload-tar"):
        try:
            options, chat = upload_options(args[2:])
            scratch = tempfile.mkdtemp(prefix="upload-", dir=os.path.join(home, "state"))
        except (ValueError, OSError) as error:
            return refuse(str(error))
        try:
            try:
                files = unpack(stdin, scratch)
            except (ValueError, OSError, tarfile.TarError) as error:
                return refuse(str(error))
            return call(["message", "upload", *options, chat, *files])
        finally:
            shutil.rmtree(scratch, ignore_errors=True)
    if tuple(args[:2]) not in ALLOWED:
        return refuse(" ".join(args[:2]) or "no command")
    return call(args)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:], sys.stdin.buffer))
