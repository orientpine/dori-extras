#!/usr/bin/python3 -I
"""One owner root line: install the MIS status read, probe the app's menu tree and
the chosen list form's structure (every value masked), then write the root-only site
policy after the owner confirms the menu and the column map. With a staged defaults
file the menu, list, columns, state labels and guild are prefilled from the probes and
confirmed with one Y; only the hidden owner-column value is typed. Read-only toward the
portal: no draft, no submit."""
import contextlib
import getpass
import grp
import hashlib
import json
import os
import pwd
import re
import stat
import subprocess
import sys
import tempfile
import time
from pathlib import Path

SRC = Path("opt/dori-vault-keeper/src")
KEEP = SRC / "skills/dori-mode/setups/moodori-vpn-keep"
LIB = Path("usr/local/libexec/dori-vault")
CFG = Path("etc/dori-vault/dori-vault.json")
POLICY = Path("etc/dori-vault/mis-status.json")
STATE = Path("var/lib/dori-vault/state/vpn-keep")
UNIT = "dori-vault-vpn-keep.service"
BUN = "/opt/dori-vault-keeper/bin/bun"
VAULT_UID = 994
# The vault-keeper lines make state/vpn-keep `install -d -o dori-vault -g oriclaw -m 0750`, for the keeper's
# stop rows the lead reads (vpn-keep/inbox.jsonl).
KEEP_CFG = "etc/dori-vault/vpn-keep.json"
LEAD_GROUP = "oriclaw"
VAULT_ACCOUNT = "dori-vault"
# This release starts only from the #605 keeper (merge d0be5c89) that the combined
# owner line of 2026-12-09 publishes: its keep.ts and its whole source tree. It never
# performs the #597 -> #605 keeper jump itself.
OLD_KEEP = "1c9f0184863b5399d7bf7fcf5acf70d6fa33dc55eaa84257d409b3fc82d13044"
OLD_TREE = "2e1bca2cbc58989e80664b6647241cc083c4bce9f46daef1f397210a3936925c"
PRE_COMBINED_KEEP = "80a58c885cf3eb22975b4c44f98e389873cd4bf3f8a77c4801dc348dde4558a1"
BASE_CHECKER = "db9e57699fa631deebc30fc6f3ecc27fe03670baaa6c40727da2d9b39f93c15a"
FILES = ("vault-edge.ts", "mis-status.ts", "mis-owner-read", "keep.ts")
PINS = {
    "vault-edge.ts": "c239c0200f64fd84c1d1940f1279c791a803c1b942b75149a8d7c03cbe47ee32",
    "mis-status.ts": "f1ea835e4dc550350cc828539ee2195d317901800b1f7871ce486648e5f713cf",
    "mis-owner-read": "ccad72b54988270d026bc58c30511248238fee2b2c4a0bc01f4669364549d6e6",
    "keep.ts": "2db8f961d1a4c91af42441577e715882fd16b48b689dd10c5257bcfb2a1b5027",
    "mis-request.json": "3d0e79b3e8236847ea0f878ab3c6b7cf24649a331ac990cce7fbc16d77c732b9",
}
STATES = ("draft", "pending", "in_progress", "completed", "returned", "withdrawn")
NAME = re.compile(r"[A-Za-z_]\w{0,63}")
MARKER = b"mis-status install maintenance\n"
IDLE = re.compile(r"\S+ (VPN_KEEP_ON .*|RELOGIN OK(?: connected .*)?|UP after \d+ failed rounds?|GIVEUP after .*"
                  r"|GIVEUP \d+ VPN logins today, .*|SSO_LOGIN OK(?: already)?)")
URL = re.compile(r"https://[^\s@/]+/\S{0,2000}")


class Precondition(ValueError):
    """A required state that does not hold; its text names the check, never a value."""


def need(ok, what):
    if not ok:
        raise Precondition(what)


def reason(e):
    """Why a step stopped, with no value in it: a precondition's label or this installer's own
    RuntimeError text; an OSError or a JSON parse error as its type and at most the first 80
    characters of its message (a path and an errno, or a parse position); anything else as its
    type only, since Python puts input into other messages (KeyError, int(), command errors)."""
    if isinstance(e, (Precondition, RuntimeError)):
        return str(e)
    text = " ".join(str(e).split())[:80] if isinstance(e, (OSError, json.JSONDecodeError)) else ""
    return f"{type(e).__name__}: {text}" if text else type(e).__name__


class Stopped(RuntimeError):
    """A step that did not finish: str() is '<step>: <reason>'."""

    def __init__(self, name, error):
        super().__init__(f"{name}: {reason(error)}")
        self.step = name


@contextlib.contextmanager
def step(name):
    """Names the step an error stops in; the innermost step wins."""
    try:
        yield
    except Stopped:
        raise
    except Exception as e:
        raise Stopped(name, e) from e


def digest(data):
    return hashlib.sha256(data).hexdigest()


def regular(p, uid):
    info = p.lstat()
    need(stat.S_ISREG(info.st_mode) and info.st_uid == uid and not info.st_mode & 0o022 and info.st_nlink == 1,
         f"{p.name} must be a regular file of the expected owner, not group- or other-writable, with one link")
    return p.read_bytes()


def replace(p, data, mode, group=None):
    fd, temp = tempfile.mkstemp(dir=p.parent)
    try:
        with os.fdopen(fd, "wb") as out:
            out.write(data)
            if group is not None:
                os.fchown(out.fileno(), -1, group)
            os.fchmod(out.fileno(), mode)
            out.flush()
            os.fsync(out.fileno())
        os.replace(temp, p)
    finally:
        Path(temp).unlink(missing_ok=True)


def tree(path, uid):
    """Same digest as the combined line's release.py tree(): sha256 of
    '<file sha256>  ./<relative path>' lines in byte order of the path."""
    h = hashlib.sha256()
    for p in sorted(path.rglob("*"), key=lambda p: os.fsencode(str(p))):
        st = p.lstat()
        need(st.st_uid == uid and not st.st_mode & 0o022,
             "keeper source tree must be owned by the expected user with nothing group- or other-writable")
        if stat.S_ISDIR(st.st_mode):
            continue
        need(stat.S_ISREG(st.st_mode), "keeper source tree must hold only regular files and directories")
        h.update(f"{digest(p.read_bytes())}  ./{p.relative_to(path)}\n".encode())
    return h.hexdigest()


def keeper_pinned(root, uid):
    keep = digest(regular(root / KEEP / "keep.ts", uid))
    if keep == PRE_COMBINED_KEEP:
        raise RuntimeError("keeper is still #597: run the combined owner line (keeper re-pin to #605) first")
    if keep != OLD_KEEP or tree(root / SRC, uid) != OLD_TREE:
        raise RuntimeError("keeper is not the #605 tree the combined owner line installs")


def paths(root):
    return {n: root / (LIB if n == "mis-owner-read" else KEEP) / n for n in FILES}


def staged(stage, uid):
    data = {n: regular(stage / n, uid) for n in (*FILES, "mis-request.json")}
    need({n: digest(blob) for n, blob in data.items()} == PINS, "staged release files must match the installer's pins")
    spec = json.loads(data["mis-request.json"])
    need(list(spec) == ["portal.mis.status"] and spec["portal.mis.status"]["kind"] == "read",
         "mis-request.json must define only the read request portal.mis.status")
    return data, spec


def root_dirs(root, uid, files, cfg):
    for d in (cfg.parent, *[p.parent for p in files.values()]):
        while d != root:
            st = d.lstat()
            need(stat.S_ISDIR(st.st_mode) and st.st_uid == uid and not st.st_mode & 0o022,
                 "every directory above the installed files must be root-owned, not group- or other-writable")
            d = d.parent


def vault_state(root, uid, vault_uid):
    """Require, never repair, the vault storage the pause marker goes into: no chmod or chgrp of an
    existing directory, and no symlink followed into another one."""
    home = root / "var/lib/dori-vault"
    st = home.lstat()
    # Exactly 0700: no other account passes through the vault home, which is what keeps the
    # group bits of state/vpn-keep (below) usable by dori-vault alone.
    need(stat.S_ISDIR(st.st_mode) and st.st_uid == vault_uid and stat.S_IMODE(st.st_mode) == 0o700,
         "vault home must be a directory owned by dori-vault with mode 0700 (it keeps the state dir's group out)")
    st = (home / "state").lstat()
    need(stat.S_ISDIR(st.st_mode) and st.st_uid in (uid, vault_uid) and not st.st_mode & 0o022,
         "vault state parent must be a directory owned by root or dori-vault, not group- or other-writable")
    # The keeper's state dir: only the vault uid writes, no special bits, and group read only for
    # dori-vault's own group (its gid is not its uid on every host) or the lead's (LEAD_GROUP).
    st = (root / STATE).lstat()
    mode = stat.S_IMODE(st.st_mode)
    gid_ok = st.st_gid == pwd.getpwuid(vault_uid).pw_gid
    if mode == 0o750 and not gid_ok:
        try:
            lead_gid = grp.getgrnam(LEAD_GROUP).gr_gid
        except KeyError:
            lead_gid = None
        need(lead_gid is not None, f"the {LEAD_GROUP} group must exist for a 0750 vault state dir outside dori-vault's group")
        gid_ok = st.st_gid == lead_gid
    need(stat.S_ISDIR(st.st_mode) and st.st_uid == vault_uid and (mode == 0o700 or mode == 0o750 and gid_ok),
         f"vault state dir must be owned by dori-vault with mode 0700, or 0750 with group dori-vault or {LEAD_GROUP}")


def apply(root, stage, uid, vault_uid=VAULT_UID):
    vault_state(root, uid, vault_uid)
    files = paths(root)
    cfg = root / CFG
    root_dirs(root, uid, files, cfg)
    keeper_pinned(root, uid)
    need(digest(regular(root / LIB / "check-card-discord", uid)) == BASE_CHECKER, "check-card-discord must be the pinned card checker")
    original = regular(cfg, uid)
    conf = json.loads(original)
    need(isinstance(conf["requests"], dict) and "portal.mis.status" not in conf["requests"],
         "dori-vault.json must hold a requests object without portal.mis.status")
    for n in FILES[:-1]:
        need(not os.path.lexists(files[n]), "a helper this release installs is already present")
    data, spec = staged(stage, uid)
    conf["requests"].update(spec)
    backup = stage / "before-mis-status"
    backup.mkdir(mode=0o700)  # no overwriting the initial snapshot on retry
    replace(backup / "keep.ts", regular(files["keep.ts"], uid), 0o600)
    replace(backup / "requests.json", original, 0o600)
    try:
        for n in FILES:
            replace(files[n], data[n], 0o755 if n == "mis-owner-read" else 0o644)
        # Publish the request last. No credential or company site profile is staged.
        st = cfg.stat()
        replace(cfg, (json.dumps(conf, indent=2) + "\n").encode(), stat.S_IMODE(st.st_mode), st.st_gid)
    except BaseException:
        undo(root, stage)
        raise


PORTAL_V3 = ("portal.iris.lookup", "portal.company.lookup")


def without_mis(conf):
    """The request config as it is now minus portal.mis.status: every key another line added
    since the install stays. Refused while portal v3's lookups or keeper.sso, which need MIS v2.1, remain."""
    need(isinstance(conf.get("requests"), dict), "dori-vault.json must hold a requests object")
    need(not set(PORTAL_V3) & set(conf["requests"]), "portal reads v3 is still registered: run its rollback first")
    need("keeper.sso" not in conf["requests"], "keeper.sso is still registered: run root-vault-keeper-sso.py --rollback first")
    need("keeper.open" not in conf["requests"], "keeper.open is still registered: run root-vault-keeper-open.py --rollback first")
    return {**conf, "requests": {k: v for k, v in conf["requests"].items() if k != "portal.mis.status"}}


def remove(root, stage, uid):
    """The rollback: take out only what this release added, everything checked before the first
    write. The installed files must still be this release's (a later keeper change is never
    reverted) and the stage snapshot the #605 keep.ts. The request goes first (as apply publishes
    it last), then keep.ts returns to the snapshot and the helpers go. undo() stays the in-run
    restore of the snapshot taken moments before in the same run."""
    files, cfg = paths(root), root / CFG
    root_dirs(root, uid, files, cfg)
    current = {n: regular(p, uid) for n, p in files.items()}
    for n, data in current.items():
        need(digest(data) == PINS[n], f"installed {n} must be MIS v2.1's: a later change is not rolled back")
    old = regular(stage / "before-mis-status/keep.ts", uid)
    need(digest(old) == OLD_KEEP, "the stage's keep.ts snapshot must be the #605 keeper")
    original = regular(cfg, uid)
    conf = without_mis(json.loads(original))
    st = cfg.stat()
    try:
        replace(cfg, (json.dumps(conf, indent=2) + "\n").encode(), stat.S_IMODE(st.st_mode), st.st_gid)
        replace(files["keep.ts"], old, 0o644)
        for n in FILES[:-1]:
            files[n].unlink(missing_ok=True)
    except BaseException:
        # put back what this call changed, so a re-run starts from the same checked state
        replace(cfg, original, stat.S_IMODE(st.st_mode), st.st_gid)
        for n, data in current.items():
            replace(files[n], data, 0o755 if n == "mis-owner-read" else 0o644)
        raise


def undo(root, stage):
    backup = stage / "before-mis-status"
    cfg = root / CFG
    st = cfg.stat()
    replace(cfg, (backup / "requests.json").read_bytes(), stat.S_IMODE(st.st_mode), st.st_gid)
    files = paths(root)
    replace(files["keep.ts"], (backup / "keep.ts").read_bytes(), 0o644)
    for n in FILES[:-1]:
        files[n].unlink(missing_ok=True)


def show_probe(probe, say):
    ds = probe["datasets"]
    for i, d in enumerate(ds):
        say(f"[{i}] dataset {'.'.join(d['path'])} rows={d['rows']}")
        for c in d["columns"]:
            if c.get("id"):
                f = c.get("first") or {}
                say(f"      {c['id']:<24} type={c.get('type')} size={c.get('size')} first={f.get('t')}/{f.get('len')}")
    for g in probe["grids"]:
        say(f"    grid {'.'.join(g['path'])} -> {g['binds']}")
    for i, t in enumerate(probe["totals"]):
        say(f"[t{i}] total {'.'.join(t['path'])} equals rows of {t['rows_of']}")


def index(text, n, what):
    """A list position typed by the owner: digits only and inside 0..n-1 (no -1 = last)."""
    text = text.strip()
    if not re.fullmatch(r"[0-9]+", text) or not int(text) < n:
        raise RuntimeError(f"{what}: enter a number from 0 to {n - 1}; nothing written")
    return int(text)


def choose_row(rows, ask, say):
    """The owner's pick of one menu row by label text and number; None for none."""
    want = ask("menu label contains (empty = list all): ").strip()
    shown = [r for r in rows if want in r["label"]]
    for i, r in enumerate(shown):
        say(f"[{i}] {r['label']}  id={r['id']}  form={r['form']}")
    pick = ask("menu number (empty = no menu): ").strip()
    return shown[index(pick, len(shown), "menu number")] if pick else None


def choose_menu(tree, ask, say):
    rows = [r for m in tree["menus"] for r in m["rows"]]
    if not rows:
        say("no menu table found: the list must load with the page itself")
        return None
    row = choose_row(rows, ask, say)
    if row is None:
        return None
    calls = tree["calls"]
    need(calls, "the menu tree offers no call that opens a menu")
    for i, c in enumerate(calls):
        say(f"({i}) {'.'.join(c)}")
    call = calls[index(ask("open it with call number: "), len(calls), "call number")]
    # A frame's set_formurl takes the form path; the app's own open function the menu id.
    arg = row["form"] if call[-1] == "set_formurl" else row["id"]
    say(f"menu: {row['label']} -> {'.'.join(call)}({arg})")
    if ask("use this menu? [y/N] ").strip() != "y":
        raise RuntimeError("menu not confirmed; policy not written")
    return {"call": call, "arg": arg}


def choose_search(probe, menu, ask, say):
    """Before the structure probe: a list that fills only after the form's own search
    needs that search run first. Offered only from the opened form's search calls."""
    calls = probe.get("calls") or []
    if not menu or not calls:
        return menu
    for j, c in enumerate(calls):
        say(f"  ({j}) {'.'.join(c)}")
    pick = ask("search call the list needs after opening (empty = none, the default): ").strip()
    if not pick:
        return menu
    return {**menu, "search": calls[index(pick, len(calls), "search call number")]}


ROLES = ("ownerColumn", "idColumn", "stateColumn", "dateColumn")
DEFAULTS = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}\.json")


def load_defaults(stage, name, uid):
    """A root-only JSON file staged next to the installer (the owner line pins its bytes)."""
    if name is None:
        return None
    need(DEFAULTS.fullmatch(name), "defaults file must be a plain .json name in the stage")
    data = json.loads(regular(stage / name, uid))
    need(isinstance(data, dict), "defaults file must hold a JSON object")
    return data


def pick_row(rows, defaults):
    """The one row the defaults' menu names: form path first (indexQ's program table prefixes the module, as in
    mis.act::act_2011M.xfdl for act::act_2011M.xfdl), else label text; None when missing or ambiguous."""
    want = defaults.get("menu") or {}
    form = want.get("form")
    hit = ([r for r in rows if form and (r["form"] == form or r["form"].endswith("." + form))]
           or [r for r in rows if want.get("label") and want["label"] in r["label"]])
    return hit[0] if len({(r["id"], r["form"]) for r in hit}) == 1 else None


INDEXQ = re.compile(r"https://[^\s@/?#]+/[^\s?#]*/indexQ\.jsp")
FORM = re.compile(r"[\w.]+::[\w.]+\.xfdl")


def indexq_target(url, tree, defaults, ask, say):
    """MIS through indexQ.jsp (2026-12-10: index.jsp answers a portal-launched session with an alert and leaves MIS):
    its app opens a form only from its own target parameter, and its program table lists them. The program the
    defaults name, else the owner's confirmed pick, gives the list URL; the read then needs no menu call."""
    rows = [r for m in tree["menus"] for r in m["rows"] if FORM.fullmatch(r["form"])]
    row = pick_row(rows, defaults) if defaults is not None else None
    if row is None:
        row = choose_row(rows, ask, say)
        need(row is not None, "indexQ.jsp opens a list only by its program: pick one")
        if ask(f"use program {row['label']} ({row['form']})? [y/N] ").strip() != "y":
            raise RuntimeError("program not confirmed; policy not written")
    return f"{url}?target={row['form']}"


def prefill_menu(tree, defaults):
    """The one menu row the defaults name and the one call that opens it; None when either is missing or ambiguous."""
    row = pick_row([r for m in tree["menus"] for r in m["rows"]], defaults)
    if row is None:
        return None
    by_form = [c for c in tree["calls"] if c[-1] == "set_formurl"]
    by_id = [c for c in tree["calls"] if c[-1] != "set_formurl"]
    if row["form"] and len(by_form) == 1:
        return {"call": by_form[0], "arg": row["form"], "label": row["label"]}
    if len(by_id) == 1:
        return {"call": by_id[0], "arg": row["id"], "label": row["label"]}
    return None


def prefill_policy(probe, defaults, old):
    """The one dataset with rows in which every role finds its own default column id, its one
    server total, the default state labels and the guild; None unless every part is settled.
    A dataset still empty after opening is never settled: its list may fill only after a search."""
    names = defaults.get("columns") or {}
    found = []
    for i, d in enumerate(probe["datasets"]):
        ids = [c["id"] for c in d["columns"] if c.get("id")]
        pick = {k: next((c for c in names.get(k, []) if c in ids), None) for k in ROLES}
        # Columns the probe saw holding the staged owner value (masked: ids only). A candidate
        # holding it wins; the one column holding it counts only when no candidate is present.
        held = d.get("owner") or []
        owner = (next((c for c in names.get("ownerColumn", []) if c in held), None) or pick["ownerColumn"]
                 or (held[0] if len(held) == 1 else None))
        pick["ownerColumn"] = owner
        if d["rows"] > 0 and all(pick.values()) and len(set(pick.values())) == len(ROLES):
            found.append((i, {**pick, "ownerMatched": owner in held}))
    if len(found) != 1:
        return None
    i, pick = found[0]
    totals = [t for t in probe["totals"] if i in t["rows_of"]]
    mapping = {k: v for k, v in (defaults.get("mapping") or {}).items()
               if isinstance(k, str) and 0 < len(k) <= 200 and v in STATES}
    guild = old.get("guild") or defaults.get("guild") or ""
    if len(totals) != 1 or not mapping or not re.fullmatch(r"[1-9]\d{16,19}", guild):
        return None
    return {"dataset": probe["datasets"][i]["path"], "total": totals[0]["path"], **pick, "mapping": mapping, "guild": guild}


def staged_owner(defaults):
    """Trimmed, so the probe and the written policy compare the same string."""
    v = defaults.get("ownerValue")
    v = v.strip() if isinstance(v, str) else ""
    return v if len(v) <= 200 else ""


def staged_search(defaults, menu, opened):
    """The defaults' search call for the opened form, only if that form offers it."""
    want = (defaults.get("menu") or {}).get("search")
    want = want.split(".") if isinstance(want, str) else want
    return want if menu and isinstance(want, list) and want in (opened.get("calls") or []) else None


def prefilled(tree, probe, defaults, url, target, ask, secret, say, group):
    """One Y for everything the probes and defaults settle. The staged owner value is used
    only if the probe found it in the chosen owner column; otherwise that value is the only
    typed answer (hidden). False means: ask field by field."""
    old = json.loads(target.read_bytes()) if target.exists() else {}
    has_menu = any(m["rows"] for m in tree["menus"])
    menu = prefill_menu(tree, defaults) if has_menu else None
    fill = None
    if menu or not has_menu:
        opened = probe(menu)
        search = staged_search(defaults, menu, opened)
        if search:
            menu = {**menu, "search": search}
            opened = probe(menu)
        fill = prefill_policy(opened, defaults, old)
    if not fill:
        say("the defaults did not settle every field; asking field by field")
        return False
    say("prefilled from the probes and the staged defaults (no list value is shown):")
    say(f"  menu     {menu['label']} -> {'.'.join(menu['call'])}({menu['arg']}), search "
        f"{'.'.join(menu['search']) if 'search' in menu else 'none'}" if menu else "  menu     none (the list loads with the page)")
    say(f"  list     {'.'.join(fill['dataset'])}, total {'.'.join(fill['total'])}")
    say("  columns  " + ", ".join(f"{k}={fill[k]}" for k in ROLES))
    staged = staged_owner(defaults) if fill["ownerMatched"] else ""
    say("  owner    staged value (hidden), found in the owner column" if staged
        else "  owner    value to type after Y (hidden)")
    say("  states   " + ", ".join(f"{k}->{v}" for k, v in fill["mapping"].items()))
    say(f"  guild    {fill['guild']}")
    if ask("이대로? [Y/n] ").strip().lower() not in ("", "y"):
        say("not accepted; asking field by field")
        return False
    if not staged and staged_owner(defaults):
        say("the staged owner value was not found in this list")
    owner_value = staged or secret("your value in the owner column (not echoed): ")
    need(owner_value and len(owner_value) <= 200, "owner value must be 1 to 200 characters")
    policy = {"guild": fill["guild"], "url": url, "dataset": fill["dataset"], "total": fill["total"],
              **{k: fill[k] for k in ROLES}, "ownerValue": owner_value, "mapping": fill["mapping"],
              **({"menu": {k: menu[k] for k in ("call", "arg", "search") if k in menu}} if menu else {}),
              "queries": old.get("queries", {})}
    save_policy(target, policy, say, group)
    return True


def save_policy(target, policy, say, group):
    replace(target, (json.dumps(policy, indent=2, ensure_ascii=False) + "\n").encode(), 0o640, group)
    say(f"policy written root:dori-vault 0640 ({target})")


def write_policy(probe, url, target, ask, secret, say, group, menu=None):
    show_probe(probe, say)
    ds = probe["datasets"]
    i = index(ask("dataset number: "), len(ds), "dataset number")
    totals = [t for t in probe["totals"] if i in t["rows_of"]]
    need(totals, "the chosen dataset has no server total")
    for j, t in enumerate(totals):
        say(f"  ({j}) {'.'.join(t['path'])}")
    total = totals[index(ask("server total number: "), len(totals), "server total number")]["path"]
    cols = {c["id"] for c in ds[i]["columns"] if c.get("id")}
    picked = {}
    for key, label in (("ownerColumn", "owner"), ("idColumn", "document id"), ("stateColumn", "state"), ("dateColumn", "date")):
        picked[key] = ask(f"{label} column: ").strip()
        need(picked[key] in cols, f"{label} column must be one of the dataset's column ids")
    owner_value = secret("your value in the owner column (not echoed): ")
    need(owner_value and len(owner_value) <= 200, "owner value must be 1 to 200 characters")
    mapping = {}
    while True:
        label = ask("site state label as shown in the list (empty to finish): ").strip()
        if not label:
            break
        state = ask(f"  maps to {'/'.join(STATES)}: ").strip()
        need(state in STATES and len(label) <= 200, "state label must be at most 200 characters and map to a listed state")
        mapping[label] = state
    need(mapping, "at least one state label is needed")
    old = json.loads(target.read_bytes()) if target.exists() else {}
    guild = old.get("guild") or ask("owner guild id: ").strip()
    need(re.fullmatch(r"[1-9]\d{16,19}", guild), "guild id must be 17 to 20 digits")
    policy = {"guild": guild, "url": url, "dataset": ds[i]["path"], "total": total, **picked,
              "ownerValue": owner_value, "mapping": mapping, **({"menu": menu} if menu else {}),
              "queries": old.get("queries", {})}
    say(f"list {'.'.join(policy['dataset'])}, total {'.'.join(total)}, columns "
        + ", ".join(f"{k}={v}" for k, v in picked.items())
        + f", {len(mapping)} state labels, {len(policy['queries'])} queries kept"
        + (f", menu {'.'.join(menu['call'])}({menu['arg']}), search {'.'.join(menu['search']) if 'search' in menu else 'none'}"
           if menu else ", no menu"))
    if ask(f"write {target}? [y/N] ").strip() != "y":
        say("policy not written")
        return False
    save_policy(target, policy, say, group)
    return True


def cmd(*args, timeout=90):
    return subprocess.run(args, capture_output=True, timeout=timeout, check=True).stdout.decode().strip()


def invocation():
    i = cmd("/usr/bin/systemctl", "show", "-p", "InvocationID", "--value", UNIT)
    need(re.fullmatch("[0-9a-f]{32}", i), "keeper unit must report a 32-hex InvocationID")
    return i


def logs(i):
    return cmd("/usr/bin/journalctl", "-q", "--no-pager", "-o", "cat", "_SYSTEMD_INVOCATION_ID=" + i).splitlines()


def drain(pause, interval):
    """With our marker already fencing the next tick, require the running keeper's
    last event to be idle before it is replaced."""
    ident = invocation()
    time.sleep(2 * interval)
    if invocation() != ident or pause.read_bytes() != MARKER:
        raise RuntimeError("keeper restarted or wrote its own pause during the drain; nothing installed")
    last = next((r for r in reversed(logs(ident)) if r.strip()), "")
    if not IDLE.fullmatch(last):
        raise RuntimeError("keeper is not idle (mid-round or unknown last event); nothing installed, re-run later")
    return ident


@contextlib.contextmanager
def maintenance(pause):
    """Our pause marker fences the keeper for the body. An existing pause (STOP or another
    maintenance) refuses; the marker is ours only if we created it, and it is removed on every
    outcome while it still holds our bytes."""
    with step("pause"):
        if os.path.lexists(pause):
            raise RuntimeError("keeper pause file exists (STOP or another maintenance); it is never cleared here")
        fd = os.open(pause, os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_WRONLY, 0o644)
        try:
            os.write(fd, MARKER)
            os.fsync(fd)
        finally:
            os.close(fd)
    try:
        yield
    finally:
        if pause.exists() and pause.read_bytes() == MARKER:
            pause.unlink()


def rollback(root, stage, uid, pause, interval, vault_uid=VAULT_UID):
    """--rollback, from the install's stage: the install's marker and drain, remove(), then a
    verified restart of the keeper on #605."""
    with step("preflight"):
        vault_state(root, uid, vault_uid)
    with maintenance(pause):
        with step("drain"):
            ident = drain(pause, interval)
        with step("remove"):
            remove(root, stage, uid)
        with step("restart"):
            try:
                restart(ident)
            except Exception as e:
                raise RuntimeError(f"MIS v2.1 removed; keeper restart FAILED ({reason(e)}); run: systemctl restart {UNIT}") from e


def transaction(root, stage, uid, pause, interval, cdp_port, vault_uid=VAULT_UID):
    """Marker, drain, install and verified restart. The storage the marker goes into is checked
    first, so a refused layout stops before the drain; apply() checks it again after."""
    with step("preflight"):
        vault_state(root, uid, vault_uid)
    with maintenance(pause):
        with step("drain"):
            ident = drain(pause, interval)
        with step("apply"):
            apply(root, stage, uid, vault_uid)
        with step("restart"):
            try:
                restart(ident)
                need(not tcp_listener(cdp_port), "the keeper's CDP port must not listen after the restart")
            except BaseException as e:
                undo(root, stage)
                try:
                    restart(invocation())
                    back = "ok"
                except Exception as again:
                    back = f"FAILED ({reason(again)}); run: systemctl restart {UNIT}"
                raise RuntimeError(f"install failed: {reason(e)}; files restored; previous keeper restart: {back}") from e


def restart(previous):
    cmd("/usr/bin/systemctl", "restart", UNIT)
    i = invocation()
    need(i != previous, "the keeper restart must start a new invocation")
    end = time.monotonic() + 45
    while True:
        rows = logs(i)
        need(not any(re.search(r" (ERR|STOP|STOP_NOT_SAVED|VPN_KEEP_CONFIG_BAD|VPN_KEEP_LOCK_UNAVAILABLE)\b", r) for r in rows),
             "the restarted keeper logged an error or stop event")
        if any(" VPN_KEEP_ON " in r for r in rows):
            break
        need(time.monotonic() < end, "the restarted keeper must log VPN_KEEP_ON within 45 s")
        time.sleep(1)
    cmd("/usr/bin/systemctl", "is-active", "--quiet", UNIT)
    need(invocation() == i, "the keeper must not restart again during the check")


def tcp_listener(port):
    for table in ("/proc/net/tcp", "/proc/net/tcp6"):
        for line in Path(table).read_text().splitlines()[1:]:
            fields = line.split()
            if fields[3] == "0A" and int(fields[1].split(":")[1], 16) == port:
                return True
    return False


def wait_ready(seconds):
    # an on-demand keeper publishes no ready file until a read asks for the VPN: the probe asks and waits by itself
    if json.loads((Path("/") / KEEP_CFG).read_bytes()).get("onDemand") is True:
        return True
    ready = Path("/") / STATE / "portal-ready"
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        pid = cmd("/usr/bin/systemctl", "show", "-p", "MainPID", "--value", UNIT)
        if ready.exists() and ready.read_text().strip() == pid != "0":
            return True
        time.sleep(5)
    return False


def vault_json(args, stage, name, stdin=b""):
    vault = pwd.getpwuid(VAULT_UID)
    # the vault user's own group (as systemd runs the keeper), not a group that merely shares its number
    p = subprocess.run([BUN, str(Path("/") / KEEP / "mis-status.ts"), *args], user=VAULT_UID, group=vault.pw_gid,
                       extra_groups=[], env={"PATH": "/usr/bin:/bin", "HOME": vault.pw_dir, "USER": vault.pw_name,
                                             "LANG": "C.UTF-8"}, cwd=vault.pw_dir, input=stdin,
                       capture_output=True, timeout=2700)
    need(len(p.stdout) <= 1 << 20, "probe output must be at most 1 MiB")
    out = json.loads(p.stdout)
    replace(stage / name, p.stdout, 0o600)
    if p.returncode != 0 or "error" in out:
        code = out.get("error") if isinstance(out, dict) and out.get("error") in (
            "keeper_busy", "vpn_unavailable", "owner_auth_required") else "unavailable"
        raise RuntimeError(args[0].lstrip("-") + " " + code)
    return out


def probe_and_policy(url, stage, defaults=None):
    deferred = ("INSTALLED; probe deferred: keeper not ready (outside the keep window or VPN down). Later run "
                "the MIS v2.1 probe line")
    if not wait_ready(180):
        sys.exit(deferred)
    try:
        tree = vault_json(["--menu-tree", url], stage, "mis-menu-tree.json")
    except RuntimeError as e:  # an on-demand keeper is asked by the probe itself
        if not str(e).endswith(" vpn_unavailable"):
            raise
        sys.exit(deferred)
    if INDEXQ.fullmatch(url):
        url, tree = indexq_target(url, tree, defaults, input, print), {"menus": [], "calls": []}
        print(f"list URL {url} (no menu call)", flush=True)
    group = pwd.getpwuid(VAULT_UID).pw_gid
    def probe(menu):
        args = [".".join(menu["call"]), menu["arg"], *([".".join(menu["search"])] if "search" in menu else [])] if menu else []
        return vault_json(["--probe", url, *args], stage, "mis-probe-search.json" if menu and "search" in menu else "mis-probe.json",
                          staged_owner(defaults or {}).encode())

    if defaults is not None and prefilled(tree, probe, defaults, url, Path("/") / POLICY, input, getpass.getpass, print, group):
        return
    menu = choose_menu(tree, input, print)
    opened = vault_json(["--probe", url, *([".".join(menu["call"]), menu["arg"]] if menu else [])], stage, "mis-probe.json")
    menu = choose_search(opened, menu, input, print)
    result = opened if not (menu and "search" in menu) else vault_json(
        ["--probe", url, ".".join(menu["call"]), menu["arg"], ".".join(menu["search"])], stage, "mis-probe-search.json")
    write_policy(result, url, Path("/") / POLICY, input, getpass.getpass, print, group, menu)


def main(argv):
    with step("arguments"):
        back = argv == ["--rollback"]
        need(os.geteuid() == 0 and (back or len(argv) in (3, 5) and argv[0] in ("--install", "--probe") and argv[1] == "--url"
                                    and argv[3:4] in ([], ["--defaults"])),
             "run as root with --install|--probe --url <URL> [--defaults <file>], or --rollback")
        stage = Path.cwd()
        need(stage.parent == Path("/root") and stage.stat().st_uid == 0 and stat.S_IMODE(stage.stat().st_mode) == 0o700,
             "run from a root-owned 0700 stage under /root")
        if not back:
            url = argv[2]
            need(URL.fullmatch(url), "the URL must be one https address")
            defaults = load_defaults(stage, argv[4] if len(argv) == 5 else None, 0)
    with step("preflight"):
        vault = pwd.getpwnam(VAULT_ACCOUNT)
        need(vault.pw_uid == VAULT_UID and vault.pw_dir == "/var/lib/dori-vault", "dori-vault must be uid 994 with home /var/lib/dori-vault")
        if argv[0] == "--probe":
            for n, p in paths(Path("/")).items():
                need(digest(regular(p, 0)) == PINS[n], f"installed {n} must be the MIS v2.1 pin")
        else:
            if back:
                need((stage / "before-mis-status").is_dir(), "--rollback runs from the MIS v2.1 install's stage")
                # refused before the drain too; remove() checks everything again after it
                without_mis(json.loads(regular(Path("/") / CFG, 0)))
            else:
                staged(stage, 0)
                keeper_pinned(Path("/"), 0)
            for prop, wanted in [("LoadState", "loaded"), ("ActiveState", "active"), ("User", "dori-vault")]:
                need(cmd("/usr/bin/systemctl", "show", "-p", prop, "--value", UNIT) == wanted, f"keeper unit {prop} must be {wanted}")
            keep = json.loads(regular(Path("/etc/dori-vault/vpn-keep.json"), 0))
            pause = Path(keep["pauseFile"])
            need(pause.parent == Path("/") / STATE, "vpn-keep.json pauseFile must be in the vault state dir")
            interval = keep.get("intervalMs", 60000) / 1000
            need(0 < interval <= 300, "vpn-keep.json intervalMs must be above 0 and at most 300000")
    if back:
        rollback(Path("/"), stage, 0, pause, interval)
        print("ROLLED BACK: keeper restarted on #605; portal.mis.status removed; "
              "/etc/dori-vault/mis-status.json kept (delete it to drop the site policy too)", flush=True)
        return
    if argv[0] == "--install":
        transaction(Path("/"), stage, 0, pause, interval, keep.get("cdpPort", 9224))
        print("INSTALLED; keeper restarted on the new release", flush=True)
    with step("probe"):
        probe_and_policy(url, stage, defaults)


if __name__ == "__main__":
    try:
        main(sys.argv[1:])
    except SystemExit:
        raise
    except Exception as e:
        sys.exit(f"mis-status v2.1 stopped at {e if isinstance(e, Stopped) else Stopped('start', e)}")
