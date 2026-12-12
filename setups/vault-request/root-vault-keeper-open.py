#!/usr/bin/python3 -I
"""Owner root line step for keeper.open and keeper.close: publish keeper-open.ts next to the keeper's files and register
both requests; --rollback takes them out again. Needs MIS v2.1's installed keeper files of this release (its vault-edge.ts
honours the vault's grant; the keeper reads it once restarted on them) and loads that pinned installer. MIS v2.1's own
rollback refuses while keeper.open is registered; an older MIS stage's rollback refuses on these keeper files anyway
(each checks them against its own pins first), so no stage is refreshed."""
import hashlib
import json
import os
import pwd
import runpy
import stat
import sys
from pathlib import Path

V2_NAME = "root-vault-mis-status-v2-1.py"
V2_SHA256 = "9da020485d53f0e7f6ca22e5933a9a388356589d9eb0c32a43ac5762eac0726e"
PINS = {
    "keeper-open.ts": "24460f31323de06d8ad5bb70c6348e184efe4589b87b66eb0a2679adff9dc949",
    "keeper-open-request.json": "c5e953073a7285a0f51a7f3618c026b5f8813de6c131c0694936633de25273d7",
}
NAMES = ("keeper.open", "keeper.close")
BACKUP = "before-keeper-open"


def v2(stage, uid):
    p = stage / V2_NAME
    info = p.lstat()
    if not (stat.S_ISREG(info.st_mode) and info.st_uid == uid and not info.st_mode & 0o022
            and hashlib.sha256(p.read_bytes()).hexdigest() == V2_SHA256):
        raise ValueError(f"staged {V2_NAME} must be a root-owned file matching its pin")
    return runpy.run_path(str(p))


def apply(root, stage, uid, base):
    """The requests go last. A failure puts back the file this run published (replace() is atomic, so a failed config
    write changed nothing)."""
    need, regular, digest, replace = base["need"], base["regular"], base["digest"], base["replace"]
    data = {n: regular(stage / n, uid) for n in PINS}
    need(all(digest(b) == PINS[n] for n, b in data.items()), "staged release files must match the installer's pins")
    spec = json.loads(data["keeper-open-request.json"])
    need(tuple(spec) == NAMES and all(s["kind"] == "read" for s in spec.values()),
         "keeper-open-request.json must define only the reads keeper.open and keeper.close")
    for n, p in base["paths"](root).items():
        need(digest(regular(p, uid)) == base["PINS"][n], f"installed {n} must be the MIS v2.1 pin")
    target, cfg = root / base["KEEP"] / "keeper-open.ts", root / base["CFG"]
    base["root_dirs"](root, uid, {"keeper-open.ts": target}, cfg)
    original = regular(cfg, uid)
    conf = json.loads(original)
    need(isinstance(conf.get("requests"), dict), "dori-vault.json must hold a requests object")
    need(not set(NAMES) & set(conf["requests"]) and not os.path.lexists(target), "keeper.open or its file is already present")
    backup = stage / BACKUP
    backup.mkdir(mode=0o700)  # no overwriting the first snapshot on a retry
    replace(backup / "requests.json", original, 0o600)
    st = cfg.stat()
