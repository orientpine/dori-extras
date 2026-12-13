#!/bin/bash
# First credential batch. The optional --prefix mode is non-root and synthetic only.
set +x
set -eu
ulimit -c 0
umask 077
export PATH=/usr/sbin:/usr/bin:/sbin:/bin LC_ALL=C
if [[ $# == 1 && $1 == --dry-run ]]; then
  printf '%s\n' 'WOULD stage ECOS, KRX and MOTP (0600); compare only.' \
    'WOULD enable market.fetch and offline VPN readiness only; no reconnect.' \
    'WOULD check as oriclaw, restore prior policy and remove staged files on failure.' \
    'No changes to sudoers, services, source credentials or gate.'
  exit 0
fi
exec /usr/bin/python3 -I - "$0" "$@" <<'PY'
import argparse, contextlib, fcntl, hashlib, json, os, pwd, re, shutil, signal, stat, subprocess, sys, tempfile
from pathlib import Path

BASE = Path("/home/oriclaw/.dori/qa/dori-one-lead-migrate")
LIB = "usr/local/libexec/dori-vault"
CONFIG = "etc/dori-vault/dori-vault.json"
V = "var/lib/dori-vault"
BOOT = "aec3989c637e0a4fc10939a514e1d6dc66fe6b8cd8a712552e7408af9107bff0"
PINS = {
    "market-fetch": "1c14b93b63685a5b1b80c35beccb3afa7ab38d398aaed7f366d1fab3e2730b7d",
    "market-requests.json": "23682ba5aff7b50be2ef42c720f5281a35fea67429cda0fd5808fcb10e2a926b",
    "vpn-readiness": "85c75e6c78e12910c6aa2fd5a4f1e519d31cfbfbae69515acf2894b97454de45",
}
WRAP = "usr/local/bin/vault-request"
CHECKER_DIGEST = "db9e57699fa631deebc30fc6f3ecc27fe03670baaa6c40727da2d9b39f93c15a"
# The wrapper as first installed, or with optional per-request bounds (kakao vault requests).
TRUSTED = {WRAP: {"2400a2c398905902d1dfcab1fb4e96ab68c1c3423594c0cf5d6d1c620fb7bd91",
                  "5692d3364c1565cee677b6cef1654edbfd67eaa44f08048d78478bffc40171e3"},
           LIB+"/check-card-discord": {CHECKER_DIGEST}}
sha = lambda b: hashlib.sha256(b).hexdigest()
def need(ok):
    if not ok:
        raise ValueError("precondition")

def regular(path, uid=None, mode=None):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as f:
        s = os.fstat(fd)
        need(stat.S_ISREG(s.st_mode) and s.st_nlink == 1 and (uid is None or uid == s.st_uid)
             and (mode is None or mode == stat.S_IMODE(s.st_mode)))
        data = f.read(65537)
        need(len(data) == s.st_size <= 65536 and s.st_ctime_ns == os.fstat(fd).st_ctime_ns)
        return data

def run(argv, **kw):
    r = subprocess.run(argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                       timeout=40, **kw)
    if scratch:
        print("argv", [str(a) for a in argv], "rc", r.returncode, flush=True)
    return r

def private_leaf(home, within, owner):
    # As in root-vault-moodori.sh, never traverse a user-replaceable link as root.
    with contextlib.ExitStack() as closer:
        d = os.open(home, os.O_DIRECTORY | os.O_NOFOLLOW)
        closer.callback(os.close, d)
        parts = within.split("/")
        need(all(re.fullmatch(r"[a-zA-Z0-9_.-]+", part) and part not in (".", "..") for part in parts))
        for part in parts[:-1]:
            d = os.open(part, os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=d)
            closer.callback(os.close, d)
            s = os.fstat(d)
            need(s.st_uid == owner and not s.st_mode & 0o022)
        return regular(Path(f"/proc/self/fd/{d}") / parts[-1], owner, 0o600)

def rootdir(path):
    s = path.lstat()
    need(stat.S_ISDIR(s.st_mode) and s.st_uid == root and not s.st_mode & 0o022)

def vaultdirs():
    # Pin each directory for the duration. Do not operate as root through a mutable vault-owned parent.
    for rel in (V, V+"/keys", V+"/keys/geumdori", V+"/keys/moodori", V+"/state"):
        parent, leaf = rel.rsplit("/", 1)
        fd = os.open(dirs.get(parent, prefix/parent) / leaf, os.O_DIRECTORY | os.O_NOFOLLOW)
        s = os.fstat(fd)
        need((s.st_uid, s.st_gid, stat.S_IMODE(s.st_mode)) == (vault, vgroup, 0o700))
        dirs[rel] = Path(f"/proc/self/fd/{fd}")

def target(rel):
    parent, leaf = rel.rsplit("/", 1)
    return dirs.get(parent, prefix/parent) / leaf

def install(data, mode, key=False):
    src = state/"input"
    out = state/"stage"
    with src.open("xb") as f:
        f.write(data)
    try:
        owner = str(vault if key else root) if scratch else ("dori-vault" if key else "root")
        group = str(vgroup if key else os.getegid()) if scratch else owner
        need(run(["/usr/bin/install", "-T", "-o", owner, "-g", group, "-m", mode, "--", src, out]).returncode == 0)
        same = regular(out, vault if key else root, int(mode,8)) == data
        if key and data:
            print("match" if same else "mismatch", flush=True)
        need(same)
    finally:
        src.unlink()
    return out

def note(records):
    tmp = state/"journal.tmp"
    tmp.write_text(json.dumps(records))
    os.replace(tmp, state/"journal")

def publish(rel, data, mode, key=False):
    stage = install(data, mode, key)
    s = stage.stat()
    records.append([rel, s.st_dev, s.st_ino])
    note(records)
    os.link(stage, target(rel))
    stage.unlink()

def config_swap(data):
    # Staging beside the destination allows a separate /etc filesystem.
    stage = install(data, "0644")
    with tempfile.NamedTemporaryFile(dir=(prefix/CONFIG).parent, delete=False) as f:
        name = f.name
        try:
            f.write(stage.read_bytes()); f.flush()
            os.fchmod(f.fileno(), 0o644)
            os.replace(name, prefix/CONFIG)
        finally:
            Path(name).unlink(missing_ok=True)
    stage.unlink()

def undo():
    before = regular(state/"before", root, 0o600)
    need(sha(before) == BOOT)
    policy = regular(prefix/CONFIG, root, 0o644)
    if policy != before:
        need(policy == regular(state/"after", root, 0o600))
        (state/"stage").unlink(missing_ok=True)
        (state/"input").unlink(missing_ok=True)
        config_swap(before)
    for rel, dev, ino in reversed(json.loads((state/"journal").read_text())):
        path = target(rel)
        if os.path.lexists(path):
            s = path.lstat()
            need((s.st_dev,s.st_ino) == (dev,ino))
            path.unlink()
    shutil.rmtree(state)

def acceptance(material):
    # In prefix mode a non-root fixture consumes the exact production argument tail.
    runner = str(prefix/"qa-runuser") if scratch else "/usr/sbin/runuser"
    as_lane = [runner, "-u", "oriclaw", "--", "/usr/bin/env", "-i", "PATH=/usr/bin:/bin", "HOME=/home/oriclaw"]
    request = as_lane + ["/usr/bin/sudo", "-n", "-u", "dori-vault", "/"+WRAP]
    for service, spec, field in [("ecos","901Y014/M/1110000/202601","StatisticSearch"),
                                  ("krx","idx/kospi_dd_trd/20261120","OutBlock_1")]:
        r = run(request + ["market.fetch",service,spec])
        need(r.returncode == 0 and all(k.strip() not in r.stdout+r.stderr for k in material.values()))
        rows = json.loads(r.stdout)[field]
        rows = rows["row"] if service == "ecos" else rows
        need(isinstance(rows,list) and any(isinstance(row,dict) and row for row in rows))
    r = run(request+["vpn.moodori.reconnect","status"])
    need(r.returncode == 0 and r.stdout == b"seed=staged reconnect=disabled tunnel=not-probed\n")
    for rel in [V+"/keys/geumdori/ecos", V+"/keys/geumdori/krx", V+"/keys/moodori/vpn-motp.json"]:
        r = run(as_lane+["/usr/bin/python3","-I","-c",
                  "import os,sys\ntry: os.close(os.open(sys.argv[1],os.O_RDONLY))\nexcept PermissionError: sys.exit(0)\nsys.exit(1)", "/"+rel])
        need(r.returncode == 0)

def apply():
    before = regular(prefix/CONFIG,root,0o644)
    need(sha(before) == BOOT)
    code = script_dir if scratch and (script_dir/"market-fetch").exists() else BASE/"vault-keys-src/setups/vault-request"
    files = {n:regular(code/n) for n in PINS}
    need(all(sha(files[n]) == h for n,h in PINS.items()))
    cfg = json.loads(before)
    cfg["requests"].update(json.loads(files["market-requests.json"]))
    market_dir = V+"/keys/geumdori/"
    cfg["redact_from"].extend("/"+market_dir+n for n in ("ecos","krx"))
    after = (json.dumps(cfg,indent=2)+"\n").encode()
    for p,h in TRUSTED.items():
        need(sha(regular(prefix/p,root,0o755)) in h)
    h = prefix/"home/oriclaw"
    material = {name:private_leaf(h,"Documents/geumdori-pension/.runtime-secrets/"+name,lane)
                for name in ("ecos","krx")}
    need(all(re.fullmatch(rb"[A-Za-z0-9._~-]{8,256}", b.strip()) for b in material.values()))
    h = prefix/"home/moodori"
    path = json.loads(private_leaf(h,".dori/vpn-keep.json",mood))["motpFile"]
    if path.startswith("~/"):
        path = "/home/moodori/"+path[2:]
    need(path.startswith("/home/moodori/"))
    seed = private_leaf(h,path[len("/home/moodori/"):],mood)
    need(re.fullmatch(r"(?:[a-fA-F0-9]{2})+",json.loads(seed)["secret"]))
    # The pinned dispatcher's redaction reader takes assignment files, not bare values.
    items = [(market_dir+n,b"VALUE="+b.strip()+b"\n","0600",True) for n,b in material.items()]
    items += [(V+"/keys/moodori/vpn-motp.json",seed,"0600",True)]
    items += [(V+"/state/market-rate-"+n,b"","0600",True) for n in material]
    items += [(LIB+"/"+n,files[n],"0755",False) for n in ("market-fetch","vpn-readiness")]
    need(not any(os.path.lexists(target(r)) for r,*_ in items))
    need(all(target(r).parent.stat().st_dev == state.parent.stat().st_dev for r,*_ in items))
    state.mkdir(mode=0o700)
    try:
        (state/"before").write_bytes(before); (state/"after").write_bytes(after); note([])
        for rel,b,mode,key in items:
            publish(rel,b,mode,key)
        config_swap(after)
        acceptance(material)
    except BaseException:
        if (state/"journal").exists():
            undo()
        else:
            shutil.rmtree(state)
        raise

script_dir = Path(sys.argv.pop(1)).resolve().parent
parser = argparse.ArgumentParser()
parser.add_argument("--rollback",action="store_true")
parser.add_argument("--prefix",type=Path)
a = parser.parse_args()
root = os.geteuid()
scratch = a.prefix is not None
prefix = a.prefix if scratch else Path("/")
state = prefix/"var/lib/dori-vault-keys-1"
records, dirs = [], {}
def interrupt(sig, frame):
    raise InterruptedError
for sig in (signal.SIGHUP, signal.SIGTERM, signal.SIGINT):
    signal.signal(sig, interrupt)
try:
    need((root != 0) == scratch and prefix.is_absolute())
    if scratch:
        need(prefix.lstat().st_uid == root and stat.S_IMODE(prefix.lstat().st_mode) == 0o700)
        vault = lane = mood = root
        vgroup = os.getegid()
    else:
        vault_account = "dori-vault"
        v = pwd.getpwnam(vault_account)
        need((v.pw_uid,v.pw_dir,v.pw_shell) == (994,"/var/lib/dori-vault","/usr/sbin/nologin"))
        vault, vgroup = v.pw_uid,v.pw_gid
        lane, mood = (pwd.getpwnam(n).pw_uid for n in ("oriclaw","moodori"))
    for d in ("","home","var","var/lib","etc","etc/dori-vault","usr","usr/local","usr/local/bin","usr/local/libexec",LIB):
        rootdir(prefix/d)
    lock = os.open(prefix/"var/lib", os.O_DIRECTORY)
    fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
    vaultdirs()
    if a.rollback:
        rootdir(state)
        undo()
    else:
        apply()
except (OSError,ValueError,TypeError,KeyError,subprocess.SubprocessError) as exc:
    if scratch:
        import traceback
        print("scratch refusal:",type(exc).__name__,[(f.name,f.lineno) for f in traceback.extract_tb(exc.__traceback__)],
              file=sys.stderr)
    sys.exit("FAIL: stopped; inspect transaction metadata only")
PY
