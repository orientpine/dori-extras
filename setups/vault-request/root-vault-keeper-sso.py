#!/usr/bin/python3 -I
"""Owner root line step for keeper.sso: publish keeper-sso.ts next to the keeper's files and register the request;
--rollback takes both out again. Needs MIS v2.1's installed keeper files (keeper-sso.ts imports vault-edge.ts) and
loads that pinned installer; MIS v2.1's own rollback refuses while keeper.sso is registered. No keeper restart: the
keeper never loads the new file."""
import hashlib
import json
import os
import pwd
import runpy
import stat
import sys
from pathlib import Path

V2_NAME = "root-vault-mis-status-v2-1.py"
V2_PIN = "7f016cd2facdee9c6a90d66d47c2f057bec1e577d1481fd3f9efefc7ce4f8892"
PINS = {
    "keeper-sso.ts": "d973a58c5b0573627a7578af2c071400bd49e3ac5a503585e64e7eb5f08a4745",
    "keeper-sso-request.json": "86d344da9cd3bff01f0b86a0005ec8842e069e1810567047c008bde5210610dd",
}
# MIS v2.1 installers from before the keeper.sso guard that pin the same keeper files: none since the on-demand release
# changed keep.ts and vault-edge.ts
PRIOR_V2 = frozenset()
# Earlier MIS v2.1 installers that leave keeper.sso's files alone: each one's rollback first checks the installed keeper
# files against its own pins, which are not this release's, or it has no rollback (from e9459af9 back to d14696b3)
OLDER_V2 = frozenset({
    "b9979a13edf48ab193f28f1f3a2fdcdf6c31cfc1375cac58f1d051dbf6eea586",
    "49656475dc665b07f6713a1854a09d1129e292516e6deec1bfb051ea90fb4c08",
    "8d451dc182efda97352c5384ff6a2b0b24011b591ed1d1b9a1a19b0d1171b710",
    "64aef2eab2b94fb2a26c6d168bc042655843a60791f5ef58014c3721a34cf53e",
    "7de68e955aef09ddeb0fa183ae4db8f5a7289b3583e091d19f008048a573c790",
    "f510a37368e3431e98036dfcfa81b1ad1550b0be622c827eabbd2c5edfd18683",
    "e40bf77334083256c343108d411666435001d04fee8d647ae81bb75ed871fe37",
    "324227f6b87afce939994c78a4de0002dcd238be524000249efb2c01501b550f",
    "2629f5fdc43fc2dfb913b8267abdced9256325f19ad32cfbf066e07ebe873398",
    "784cab60b01594a6b5c77b25ee047e33922ef71f9654eefca829d41ce334d9a7",
    "ec3138e6e9a5aceec4a74e043c06dada2578e3bfc063a0dd9e1de60695804ed2",
    "e55f5f38069c411dd9746c895b7a43e6cf2e3ca538a423449637c6b28158759a",
})
NAME = "keeper.sso"
BACKUP = "before-keeper-sso"
VAULT_ACCOUNT = "dori-vault"


def v2(stage, uid):
    p = stage / V2_NAME
    info = p.lstat()
    if not (stat.S_ISREG(info.st_mode) and info.st_uid == uid and not info.st_mode & 0o022
            and hashlib.sha256(p.read_bytes()).hexdigest() == V2_PIN):
        raise ValueError(f"staged {V2_NAME} must be a root-owned file matching its pin")
    return runpy.run_path(str(p))


def mis_stages(root, uid, base, guarded):
    """Each MIS v2.1 install stage (a /root stage holding its rollback snapshot) whose installer is not the guarded one
    staged here: its installer path and bytes. Its rollback runs that copy, so it is refreshed to wait for keeper.sso.
    By sha256 only, never executed: PRIOR_V2 is refreshed, OLDER_V2 left as it is, any other refuses the install."""
    found = []
    for snap in sorted((root / "root").glob("*/before-mis-status")):
        st = snap.parent.lstat()
        base["need"](stat.S_ISDIR(st.st_mode) and st.st_uid == uid and not st.st_mode & 0o077, "an MIS stage must be a root-owned 0700 directory")
        inst = snap.parent / V2_NAME
        old = base["regular"](inst, uid)
        if old != guarded and base["digest"](old) not in OLDER_V2:
            base["need"](base["digest"](old) in PRIOR_V2, f"MIS stage {snap.parent.name} is from another release: roll it back or remove it first")
            found.append((inst, old))
    return found


def apply(root, stage, uid, base):
    """The request goes last. A failure puts back, newest first, each change this run made (replace() is atomic, so a
    failed write changed nothing); one that cannot be put back is named."""
    need, regular, digest, replace = base["need"], base["regular"], base["digest"], base["replace"]
    data = {n: regular(stage / n, uid) for n in PINS}
    need(all(digest(b) == PINS[n] for n, b in data.items()), "staged release files must match the installer's pins")
    spec = json.loads(data["keeper-sso-request.json"])
    need(list(spec) == [NAME] and spec[NAME]["kind"] == "read" and spec[NAME]["args"] == [],
         "keeper-sso-request.json must define only the argument-free read keeper.sso")
    for n, p in base["paths"](root).items():
        need(digest(regular(p, uid)) == base["PINS"][n], f"installed {n} must be the MIS v2.1 pin")
    target, cfg = root / base["KEEP"] / "keeper-sso.ts", root / base["CFG"]
    base["root_dirs"](root, uid, {"keeper-sso.ts": target}, cfg)
    original = regular(cfg, uid)
    conf = json.loads(original)
    need(isinstance(conf.get("requests"), dict), "dori-vault.json must hold a requests object")
    need(NAME not in conf["requests"] and not os.path.lexists(target), "keeper.sso or its file is already present")
    guarded = regular(stage / V2_NAME, uid)
    stages = mis_stages(root, uid, base, guarded)
    backup = stage / BACKUP
    backup.mkdir(mode=0o700)  # no overwriting the first snapshot on a retry
    replace(backup / "requests.json", original, 0o600)
    st = cfg.stat()
    done = []
    try:
        for inst, old in stages:
            mode = stat.S_IMODE(inst.stat().st_mode)
            replace(inst, guarded, mode)
            done.append((inst.parent.name, lambda inst=inst, old=old, mode=mode: replace(inst, old, mode)))
        replace(target, data["keeper-sso.ts"], 0o644)
        done.append(("keeper-sso.ts", lambda: target.unlink(missing_ok=True)))
        conf["requests"].update(spec)
        replace(cfg, (json.dumps(conf, indent=2) + "\n").encode(), stat.S_IMODE(st.st_mode), st.st_gid)
    except BaseException as e:
        stuck = []
        for what, undo in reversed(done):
            try:
                undo()
            except Exception:
                stuck.append(what)
        if stuck:
            raise RuntimeError("apply failed and could not put back: " + ", ".join(stuck)) from e
        raise


def remove(root, uid, base):
    """The rollback: the request first, then the file, only while that file is still this release's."""
    need, regular, replace = base["need"], base["regular"], base["replace"]
    target, cfg = root / base["KEEP"] / "keeper-sso.ts", root / base["CFG"]
    base["root_dirs"](root, uid, {"keeper-sso.ts": target}, cfg)
    need(base["digest"](regular(target, uid)) == PINS["keeper-sso.ts"], "installed keeper-sso.ts must be this release's")
    conf = json.loads(regular(cfg, uid))
    need(isinstance(conf.get("requests"), dict), "dori-vault.json must hold a requests object")
    need(NAME in conf["requests"], "keeper.sso is not registered")
    del conf["requests"][NAME]
    st = cfg.stat()
    replace(cfg, (json.dumps(conf, indent=2) + "\n").encode(), stat.S_IMODE(st.st_mode), st.st_gid)
    target.unlink()


def main(argv):
    if argv not in (["--install"], ["--rollback"]):
        raise ValueError("arguments must be --install or --rollback")
    stage = Path.cwd()
    if not (os.geteuid() == 0 and stage.parent == Path("/root") and stage.stat().st_uid == 0
            and stat.S_IMODE(stage.stat().st_mode) == 0o700):
        raise ValueError("run as root from a fresh root-owned 0700 stage under /root")
    base = v2(stage, 0)
    with base["step"]("preflight"):
        vault = pwd.getpwnam(VAULT_ACCOUNT)
        base["need"](vault.pw_uid == 994 and vault.pw_dir == "/var/lib/dori-vault", "dori-vault must be uid 994 with home /var/lib/dori-vault")
    if argv == ["--rollback"]:
        with base["step"]("rollback"):
            remove(Path("/"), 0, base)
        print("ROLLED BACK; keeper.sso and keeper-sso.ts removed", flush=True)
        return
    with base["step"]("apply"):
        apply(Path("/"), stage, 0, base)
    print("INSTALLED; keeper.sso registered", flush=True)


if __name__ == "__main__":
    try:
        main(sys.argv[1:])
    except SystemExit:
        raise
    except Exception as e:
        # a base step stops as '<step>: <reason>'; before the base loads only a ValueError's text is shown
        sys.exit("keeper.sso stopped at " + (str(e) if hasattr(e, "step") else
                                             "start: " + (str(e) if type(e) is ValueError else type(e).__name__)))
