#!/usr/bin/python3 -I
"""KakaoTalk commands for the relay Dori, run as the watcher account through one sudo rule.

The relay Dori may list, read, send and mark read, never sign in or out, and never name a file: an upload arrives as
a tar on stdin (built by kakao-client.py from files the relay account itself can read), so no path the watcher
account can read reaches agent-messenger. The watcher's login stays out of the relay Dori's reach, which is what lets
the gate trust the watcher's owner-basis socket by its account."""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
from typing import BinaryIO, Callable, Sequence

ROOT = "/opt/dori-kakao"
HOME = "/var/lib/dori-kakao"
CLI = ROOT + "/node/bin/agent-messenger"
# Beside the login agent-messenger keeps under HOME (~/.config/agent-messenger), the lock kakao-watch.ts takes too.
LOCK = HOME + "/.config/agent-messenger/kakao.lock"
ALLOWED = {("chat", "list"), ("chat", "leave"), ("message", "list"), ("message", "send"),
           ("message", "mark-read"), ("member", "list")}
ALONE = {"whoami", "help", "--help", "-h", "--version", "-V"}
UPLOAD_VALUE_OPTIONS = {"--mime", "--as", "--account", "--reply-to"}
UPLOAD_FLAGS = {"--pretty"}
MAX_UPLOAD_BYTES = 300 * 1024 * 1024
# agent-messenger waits 60 s for KakaoTalk's COMPLETE, the transfer included, so size is bounded by the line's speed:
# 59.0 MB is the largest file that arrived here (2026-12-15), 147 MB and 221 MB did not.
MAX_FILE_BYTES = 60_000_000
MAX_UPLOAD_FILES = 30
# The lock is held only by a command under timeout(1), which ends its whole process group at its limit (2026-12-11: an
# orphaned list held the lock 4.5 hours and a send waited 1.5 hours). timeout(1) waits only for its own child, so the
# wrapper also SIGKILLs what is left of that group (a grandchild that ignored SIGTERM) before the lock is let go, as in
# kakao-watch.ts. Each call has one TOTAL budget from its start, unpacking and lock wait included: flock waits only
# for what is left before KILL_GRACE + 1 s of the end, and the command gets only what is left once the lock is held,
# rounded down one more second (none left: LOCK_BUSY, nothing run). The clock is CLOCK_BOOTTIME (/proc/uptime in the
# shell), so a wall-clock step cannot stretch a budget.
# Each TOTAL stays under kakao-vault.py's own timeout for the call (send 25 s, upload 590 s, reads 110 s): the vault
# SIGKILLs its kakao.py session then, which timeout(1)'s own group outlives, so a call the vault gave up on must
# already be over.
LOCK_BUSY = 200
KILL_GRACE = 5
DEADLINED = ('read up _ </proc/uptime && [ -n "$up" ] || exit ' + str(LOCK_BUSY) + '; left=$(($0 - ${up%.*} - 1)); [ "$left" -gt 0 ] || exit ' + str(LOCK_BUSY) + '; timeout -k '
             + str(KILL_GRACE) + ' "$left" "$@" & t=$!; wait "$t"; rc=$?; env kill -s KILL -- "-$t" 2>/dev/null; exit "$rc"')
TOTALS = {("message", "send"): 20, ("message", "upload"): 580}
DEFAULT_TOTAL = 100

Runner = Callable[[Sequence[str], dict, "BinaryIO | None"], int]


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


def delivery_problem(rc: int, output: bytes) -> str | None:
    """Why one send or upload did not arrive, or None. KakaoTalk can answer success with log_id 0 and post nothing (a
    photo album in an open chat, 2026-12-28), and agent-messenger exits 0 on a text it reports as success false, so
    only a real log_id counts."""
    try:
        result = json.loads(output)
    except ValueError:
        result = None
    if not isinstance(result, dict):
        return f"no readable result (exit {rc})"
    if result.get("success") is not True:
        return f"KakaoTalk did not confirm it: {result.get('error') or 'success is not true'} (exit {rc})"
    if str(result.get("log_id") or "0") == "0":
        return "KakaoTalk answered success without a message (log_id 0)"
    return f"exit {rc}" if rc else None


def run(argv: Sequence[str], env: dict, stdout: BinaryIO | None = None) -> int:
    return subprocess.run(list(argv), env=env, stdout=stdout, check=False).returncode


def boottime() -> float:
    return time.clock_gettime(time.CLOCK_BOOTTIME)


def locked(lock: str, cli: str, args: Sequence[str], start: float, now: float) -> tuple[list[str] | None, int]:
    total = TOTALS.get(tuple(args[:2]), DEFAULT_TOTAL)
    deadline = int(start) + total - KILL_GRACE
    wait = deadline - int(now) - 1
    if wait <= 0:
        return None, total
    return ["flock", "-w", str(wait), "-E", str(LOCK_BUSY), lock,
            "sh", "-c", DEADLINED, str(deadline), cli, "kakaotalk", *args], total


def main(args: Sequence[str], stdin: BinaryIO, *, cli: str = CLI, lock: str = LOCK, home: str = HOME,
         runner: Runner = run, clock: Callable[[], float] = boottime) -> int:
    env = {"HOME": home, "PATH": os.path.dirname(cli) + ":/usr/bin:/bin", "LANG": "C.UTF-8"}
    start = clock()  # the budget counts from here, so an upload's unpacking is inside it too

    def call(words: Sequence[str], stdout: BinaryIO | None = None) -> int:
        argv, total = locked(lock, cli, words, start, clock())
        rc = runner(argv, env, stdout) if argv is not None else 124
        if rc == LOCK_BUSY:
            print(f"KAKAO_LOCK_BUSY {lock} stayed busy for most of the {total}s budget; nothing was run", file=sys.stderr)
        elif rc in (124, 137):
            print(f"KAKAO_TIMEOUT {' '.join(words[:2])} ran past its {total}s budget or was killed", file=sys.stderr)
        return rc

    def deliver(words: Sequence[str]) -> tuple[int, str | None]:
        """Run one send or upload, pass its answer on, and say what is wrong with it."""
        try:
            with tempfile.TemporaryFile(dir=os.path.join(home, "state")) as result:
                rc = call(words, result)
                result.seek(0)
                output = result.read()
        except OSError as error:
            return 1, f"its result could not be kept ({error})"
        sys.stdout.write(output.decode("utf-8", "replace"))
        sys.stdout.flush()
        return rc, delivery_problem(rc, output)

    def upload(options: list[str], chat: str, files: list[str]) -> int:
        """One message per file, in order; the first that does not arrive ends the upload. Only an explicit
        `--as multi` still goes as one album."""
        album = dict(zip(options, options[1:])).get("--as") == "multi"
        batches = [files] if album else [[file] for file in files]
        for done, batch in enumerate(batches):
            rc, problem = deliver(["message", "upload", *options, chat, *batch])
            if problem:
                names = ", ".join(repr(os.path.basename(file)) for file in batch)
                print(f"KAKAO_UPLOAD_FAILED {names}: {problem}; {done} of {len(batches)} sent before it, "
                      f"{len(batches) - done - 1} not tried; look in the room before sending it again", file=sys.stderr)
                return rc or 1
        return 0

    if len(args) == 1 and args[0] in ALONE:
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
            return upload(options, chat, files)
        finally:
            shutil.rmtree(scratch, ignore_errors=True)
    if tuple(args[:2]) not in ALLOWED:
        return refuse(" ".join(args[:2]) or "no command")
    if tuple(args[:2]) == ("message", "send"):
        rc, problem = deliver(args)
        if problem:
            print(f"KAKAO_SEND_FAILED {problem}; look in the room before sending it again", file=sys.stderr)
            return rc or 1
        return 0
    return call(args)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:], sys.stdin.buffer))
