#!/usr/bin/python3 -I
"""The relay Dori's `kakao` command: every call goes to the watcher account's kakao.py through sudo.

`message upload <chat> <files...>` is read here, with the relay account's own permissions, and sent as a tar on
stdin, so the watcher account never opens a path the relay Dori chose."""
from __future__ import annotations

import contextlib
import os
import stat
import subprocess
import sys
import tarfile
from typing import BinaryIO, Sequence

ACCOUNT = "dori-kakao"
SERVER = "/opt/dori-kakao/bin/kakao"
VALUE_OPTIONS = {"--mime", "--as", "--account", "--reply-to"}


def split_upload(args: Sequence[str]) -> tuple[list[str], str, list[str]]:
    options: list[str] = []
    positional: list[str] = []
    rest = list(args)
    while rest:
        item = rest.pop(0)
        if item in VALUE_OPTIONS and rest:
            options += [item, rest.pop(0)]
        elif item.startswith("--") and "=" in item and item.split("=", 1)[0] in VALUE_OPTIONS:
            name, value = item.split("=", 1)
            options += [name, value]
        elif item.startswith("-"):
            options.append(item)
        else:
            positional.append(item)
    if len(positional) < 2:
        raise ValueError("message upload needs a chat id and at least one file")
    return options, positional[0], positional[1:]


def open_files(files: Sequence[str]) -> list[tuple[tarfile.TarInfo, BinaryIO]]:
    """Every file, opened before anything is handed over: one that cannot be sent stops the others too."""
    names = [os.path.basename(path) for path in files]
    if len(set(names)) != len(names):
        raise ValueError("two files share a name")
    members = []
    for path, name in zip(files, names):
        handle = open(path, "rb")
        info = os.fstat(handle.fileno())
        if not stat.S_ISREG(info.st_mode):
            raise ValueError(f"{path} is not a regular file")
        member = tarfile.TarInfo(name)
        member.size = info.st_size
        member.mode = 0o600
        member.mtime = int(info.st_mtime)
        members.append((member, handle))
    return members


def write_tar(members: Sequence[tuple[tarfile.TarInfo, BinaryIO]], out: BinaryIO) -> None:
    # When addfile raises, the with block still flushes what is buffered (the member's header at least) and writes no
    # end-of-archive blocks, so the server always sees a truncated tar and sends nothing.
    with tarfile.open(fileobj=out, mode="w|") as archive:
        for member, handle in members:
            with handle:
                archive.addfile(member, handle)


def main(args: Sequence[str]) -> int:
    sudo = ["sudo", "-n", "-u", ACCOUNT, SERVER]
    if tuple(args[:2]) != ("message", "upload"):
        os.execvp("sudo", [*sudo, *args])
    try:
        options, chat, files = split_upload(args[2:])
        members = open_files(files)
    except (OSError, ValueError) as error:
        print(f"KAKAO_REFUSED {error}", file=sys.stderr)
        return 2
    child = subprocess.Popen([*sudo, "message", "upload-tar", *options, chat], stdin=subprocess.PIPE)
    assert child.stdin is not None
    broken = False
    try:
        write_tar(members, child.stdin)
    except OSError:  # the server stopped reading, or a file shrank under the read: the server says why it refused
        broken = True
    with contextlib.suppress(BrokenPipeError):
        child.stdin.close()
    rc = child.wait()
    return rc or (2 if broken else 0)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
