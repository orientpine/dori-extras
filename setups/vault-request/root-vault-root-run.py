#!/usr/bin/python3 -I
"""Owner root line step for root.run: publish the root-run executor, register its vault-request entry, grant the vault
account the one NOPASSWD line that reaches the executor as root, and create the executor's root-only state. --rollback
takes all of that out again (the executor's ledger stays, so a re-install cannot replay a spent card). Run once as root
from a fresh root-owned 0700 stage under /root holding the pinned root-run-exec and root-run-request.json. The
scratch-root mode (a root base other than "/", the caller's uid, and a stub visudo) is for the tests only.
"""
import hashlib
import json
import os
import pwd
import stat
import subprocess
import sys
from pathlib import Path

LIB = "usr/local/libexec/dori-vault/root-run-exec"
CONFIG = "etc/dori-vault/dori-vault.json"
SUDOERS = "etc/sudoers.d/dori-vault-root-run"
LEDGER = "var/lib/dori-vault-root-run"
NAME = "root.run"
VAULT_ACCOUNT = "dori-vault"
SUDO_LINE = "dori-vault ALL=(root) NOPASSWD: /usr/local/libexec/dori-vault/root-run-exec\n"
PINS = {
    "root-run-exec": "08f546ac13564ad6f74192f5fcab72599e7534fb6a467079580c623b963fdbda",
    "root-run-request.json": "421f64eecd0828aa0cf2911352cebd0cb83d47bfc0b69acc058fc941e994f500",
}


def need(ok, why):
    if not ok:
        raise ValueError(why)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def regular(path, uid):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as fh:
        info = os.fstat(fd)
        need(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_uid == uid,
             f"{path} is not a regular file owned by {uid}")
        return fh.read(1 << 20)


def replace(path, data, mode, uid, gid=-1):
    tmp = path.with_name(f".{path.name}.new")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, mode)
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(data)
        os.chmod(tmp, mode)
        os.chown(tmp, uid, gid)
        os.replace(tmp, path)
    except BaseException:
        Path(tmp).unlink(missing_ok=True)
        raise


def staged(stage, uid):
    data = {}
    for name, pin in PINS.items():
        raw = regular(stage / name, uid)
        need(digest(raw) == pin, f"staged {name} does not match its pin")
        data[name] = raw
    spec = json.loads(data["root-run-request.json"])
    need(tuple(spec) == (NAME,) and spec[NAME].get("kind") == "read", "root-run-request.json must define only root.run")
    return data, spec


def default_visudo(args):
    return subprocess.run(["/usr/sbin/visudo", *args], stdin=subprocess.DEVNULL,
                          stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode == 0


def install_sudoers(root, uid, visudo):
    sudoers = root / SUDOERS
    need(sudoers.parent.is_dir(), f"{sudoers.parent} is missing")
    probe = sudoers.with_name(".dori-vault-root-run.new")
    replace(probe, SUDO_LINE.encode(), 0o440, uid, 0 if uid == 0 else -1)
    if not visudo(["-cf", str(probe)]):
        probe.unlink(missing_ok=True)
        raise ValueError("visudo rejected the NOPASSWD drop-in; nothing changed")
    os.replace(probe, sudoers)
    if not visudo(["-c"]):
        sudoers.unlink(missing_ok=True)
        raise ValueError("visudo rejected the whole policy with the drop-in; it was removed")


def apply(root, stage, uid, *, visudo=default_visudo):
    data, spec = staged(stage, uid)
    lib, config, sudoers, ledger = (root / p for p in (LIB, CONFIG, SUDOERS, LEDGER))
    need(not os.path.lexists(sudoers) and not os.path.lexists(lib), "root.run is already installed")
    need(lib.parent.is_dir(), f"{lib.parent} is missing")
    parent = lib.parent.stat()
    need(parent.st_uid == uid and not parent.st_mode & 0o022,
         f"{lib.parent} must be owned by {uid} and not group/world-writable")
    conf = json.loads(regular(config, uid))
    need(isinstance(conf.get("requests"), dict) and NAME not in conf["requests"],
         "dori-vault.json has no requests object, or root.run is already registered")
    backup = stage / "before-root-run"
    backup.mkdir(mode=0o700)
    replace(backup / "requests.json", json.dumps(conf).encode(), 0o600, uid)
    (ledger / "consumed").mkdir(mode=0o700, parents=True, exist_ok=True)
    for directory in (ledger, ledger / "consumed"):
        os.chown(directory, uid, -1)
        os.chmod(directory, 0o700)
    replace(lib, data["root-run-exec"], 0o755, uid, 0 if uid == 0 else -1)
    try:
        install_sudoers(root, uid, visudo)
        st = config.stat()
        conf["requests"][NAME] = spec[NAME]
        replace(config, (json.dumps(conf, indent=2) + "\n").encode(), stat.S_IMODE(st.st_mode), uid, st.st_gid)
    except BaseException:
        sudoers.unlink(missing_ok=True)
        lib.unlink(missing_ok=True)
        raise


def remove(root, uid):
    lib, config, sudoers = (root / p for p in (LIB, CONFIG, SUDOERS))
    sudoers.unlink(missing_ok=True)
    conf = json.loads(regular(config, uid))
    need(isinstance(conf.get("requests"), dict), "dori-vault.json has no requests object")
    if NAME in conf["requests"]:
        st = config.stat()
        del conf["requests"][NAME]
        replace(config, (json.dumps(conf, indent=2) + "\n").encode(), stat.S_IMODE(st.st_mode), uid, st.st_gid)
    lib.unlink(missing_ok=True)


def main(argv):
    need(argv in (["--install"], ["--rollback"]), "arguments must be --install or --rollback")
    stage = Path.cwd()
    info = stage.stat()
    need(os.geteuid() == 0 and stage.parent == Path("/root") and info.st_uid == 0
         and stat.S_IMODE(info.st_mode) == 0o700, "run as root from a fresh root-owned 0700 stage under /root")
    vault = pwd.getpwnam(VAULT_ACCOUNT)
    need(vault.pw_uid == 994 and vault.pw_dir == "/var/lib/dori-vault",
         "dori-vault must be uid 994 with home /var/lib/dori-vault")
    if argv == ["--rollback"]:
        remove(Path("/"), 0)
        print("ROLLED BACK; root.run, its NOPASSWD line and root-run-exec removed (ledger kept)", flush=True)
    else:
        apply(Path("/"), stage, 0)
        print("INSTALLED; root.run registered, the NOPASSWD line and root-run-exec in place", flush=True)


if __name__ == "__main__":
    try:
        main(sys.argv[1:])
    except SystemExit:
        raise
    except Exception as error:
        sys.exit("root-run install stopped: " + (str(error) if type(error) is ValueError else f"{type(error).__name__}: {error}"))
