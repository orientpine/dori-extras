#!/usr/bin/python3 -I
"""One owner root line, run after the MIS v2.1 line: register the read-only IRIS
and company lookups, probe each named page with every value masked, then write
each source's root-only policy after the owner confirms it with y. With a staged
defaults file the page addresses come from it and each page's list and columns are
recognised from the masked probe; one Y writes every settled source. No draft, no
submit, no keeper restart (the keeper never loads the new files)."""
import getpass
import hashlib
import json
import os
import pwd
import re
import runpy
import stat
import subprocess
import sys
from pathlib import Path

V2_NAME = "root-vault-mis-status-v2-1.py"
# MIS v2.1's installer (#609). Its PINS are the installed state this release requires.
V2_PIN = "34fe3545741645a402359fca65c35ae97b49d4e6b658fb5adc6cd99b7a9dbdd7"
PINS = {
    "portal-read.ts": "013b3879bfff29c80415a676509f0e7294891c700339ac628b4fb46935afbd02",
    "portal-owner-read": "651a9bc88f3527dd508fab43ea8fe8791c12f38ef031e988179449307773647d",
    "portal-request.json": "0ddcc3dfd79e3eb687bd8a4c8cf62c016801961ab88a769a7fb3553460777629",
}
FILES = ("portal-read.ts", "portal-owner-read")
POLICY = Path("etc/dori-vault/portal-sources.json")
MIS_POLICY = Path("etc/dori-vault/mis-status.json")
VAULT_ACCOUNT = "dori-vault"
VAULT_UID = 994
SOURCES = ("iris", "board", "library", "education")
# Mirrors ALLOWED / STATES in portal-read.ts; the read re-validates every policy.
ALLOWED = {
    "iris": ("title", "start", "end", "due", "evaluation", "budget", "report"),
    "board": ("title", "date"),
    "library": ("title", "date"),
    "education": ("title", "date", "due", "state", "required_hours", "done_hours"),
}
STATE_FIELDS = ("state", "evaluation", "budget", "report")
STATES = ("planned", "active", "closed", "not_started", "draft", "submitted", "pending", "in_progress",
          "returned", "accepted", "completed", "open")
NAME = re.compile(r"[A-Za-z_]\w{0,63}")
URL = re.compile(r"https://[^\s@/]+/\S{0,2000}")
GUILD = re.compile(r"[1-9]\d{16,19}")
# Generic list headers and state words (screen vocabulary, no site data). The probe only
# reports which field a header equals; a staged defaults file adds per-site words or ids.
LABELS = {
    "title": ["제목", "글제목", "과제명", "교육명", "과정명", "교육과정명", "강좌명"],
    "date": ["등록일", "작성일", "게시일", "등록일자", "작성일자", "일자", "날짜"],
    "start": ["시작일", "과제시작일", "연구시작일", "협약시작일"],
    "end": ["종료일", "과제종료일", "연구종료일", "협약종료일"],
    "due": ["마감일", "기한", "제출기한", "이수기한", "교육기한"],
    "state": ["상태", "진행상태", "이수여부", "이수상태", "수료여부"],
    "evaluation": ["평가상태", "평가결과", "평가"],
    "budget": ["예산상태", "예산"],
    "report": ["보고서상태", "연차보고", "보고서"],
    "required_hours": ["필수시간", "의무시간", "기준시간", "필수이수시간"],
    "done_hours": ["이수시간", "인정시간", "수강시간"],
}
STATE_WORDS = {"완료": "completed", "이수": "completed", "수료": "completed", "미이수": "open", "진행중": "in_progress",
               "진행": "in_progress", "대기": "pending", "접수": "pending", "반려": "returned", "제출": "submitted",
               "제출완료": "submitted", "작성중": "draft", "임시저장": "draft", "승인": "accepted", "종료": "closed"}


def v2(stage, uid):
    """The staged v2 installer, loaded only after its pin matches."""
    p = stage / V2_NAME
    info = p.lstat()
    if not (stat.S_ISREG(info.st_mode) and info.st_uid == uid and not info.st_mode & 0o022
            and hashlib.sha256(p.read_bytes()).hexdigest() == V2_PIN):
        raise ValueError(f"staged {V2_NAME} must be a root-owned file matching its pin")
    return runpy.run_path(str(p))


def paths(root, base):
    return {n: root / (base["LIB"] if n == "portal-owner-read" else base["KEEP"]) / n for n in FILES}


def staged(stage, uid, base):
    data = {n: base["regular"](stage / n, uid) for n in (*FILES, "portal-request.json", "mis-request.json")}
    mis = data.pop("mis-request.json")
    base["need"]({n: base["digest"](b) for n, b in data.items()} == PINS and base["digest"](mis) == base["PINS"]["mis-request.json"],
                 "staged release files must match the installer's pins")
    spec = json.loads(data["portal-request.json"])
    base["need"](list(spec) == ["portal.iris.lookup", "portal.company.lookup"] and all(s["kind"] == "read" for s in spec.values()),
                 "portal-request.json must define only the read lookups portal.iris.lookup and portal.company.lookup")
    return data, spec, json.loads(mis)


def apply(root, stage, uid, base):
    need, regular, digest = base["need"], base["regular"], base["digest"]
    data, spec, mis = staged(stage, uid, base)
    # Exactly v2's installed state: its four files, its request, the card checker.
    for n, p in base["paths"](root).items():
        need(digest(regular(p, uid)) == base["PINS"][n], f"installed {n} must be the MIS v2.1 pin")
    need(digest(regular(root / base["LIB"] / "check-card-discord", uid)) == base["BASE_CHECKER"],
         "check-card-discord must be the pinned card checker")
    files = paths(root, base)
    cfg = root / base["CFG"]
    # Same rule as v2: every directory we write under is root-owned and not group/world-writable.
    for d in (cfg.parent, *[p.parent for p in files.values()]):
        while d != root:
            st = d.lstat()
            need(stat.S_ISDIR(st.st_mode) and st.st_uid == uid and not st.st_mode & 0o022,
                 "every directory above the installed files must be root-owned, not group- or other-writable")
            d = d.parent
    original = regular(cfg, uid)
    conf = json.loads(original)
    need(conf["requests"].get("portal.mis.status") == mis["portal.mis.status"], "dori-vault.json must hold MIS v2.1's portal.mis.status")
    need(not set(spec) & set(conf["requests"]) and not any(os.path.lexists(p) for p in files.values()),
         "the portal lookups or their files are already present")
    conf["requests"].update(spec)
    backup = stage / "before-portal-reads"
    backup.mkdir(mode=0o700)  # no overwriting the initial snapshot on retry
    base["replace"](backup / "requests.json", original, 0o600)
    try:
        for n in FILES:
            base["replace"](files[n], data[n], 0o755 if n == "portal-owner-read" else 0o644)
        st = cfg.stat()  # publish the requests last
        base["replace"](cfg, (json.dumps(conf, indent=2) + "\n").encode(), stat.S_IMODE(st.st_mode), st.st_gid)
    except BaseException:
        undo(root, stage, base)
        raise


def undo(root, stage, base):
    cfg = root / base["CFG"]
    st = cfg.stat()
    base["replace"](cfg, (stage / "before-portal-reads/requests.json").read_bytes(), stat.S_IMODE(st.st_mode), st.st_gid)
    for p in paths(root, base).values():
        p.unlink(missing_ok=True)


def show_tables(tables, say):
    for i, t in enumerate(tables):
        say(f"[{i}] table rows={t['rows']} header_rows={t['head']} cols={t['cols']}")
        for j, c in enumerate(t["columns"]):
            say(f"      col {j:<3} header_len={c['head']:<4} first={c['t']}/{c['len']}")


def write_source(probe, name, url, target, ask, secret, say, group, base, guild_hint=None):
    """Owner picks the list and columns from the masked probe; nothing is
    written without y. Existing guild, queries and other sources are kept."""
    need = base["need"]
    if probe["mode"] == "nexacro":
        nx = probe["nexacro"]
        base["show_probe"](nx, say)
        i = int(ask("dataset number: "))
        need(0 <= i < len(nx["datasets"]), "dataset number must be one of the listed datasets")
        totals = [t for t in nx["totals"] if i in t["rows_of"]]
        need(totals, "the chosen dataset has no server total")
        for j, t in enumerate(totals):
            say(f"  ({j}) {'.'.join(t['path'])}")
        src = {"url": url, "mode": "nexacro", "dataset": nx["datasets"][i]["path"],
               "total": totals[int(ask("server total number: "))]["path"]}
        cols = {c["id"] for c in nx["datasets"][i]["columns"] if c.get("id")}

        def col(v):
            need(v in cols, "column must be one of the dataset's column ids")
            return v
    else:
        show_tables(probe["tables"], say)
        i = int(ask("table number: "))
        need(0 <= i < len(probe["tables"]), "table number must be one of the listed tables")
        t = probe["tables"][i]
        skip = ask(f"header rows to skip [{t['head']}]: ").strip()
        src = {"url": url, "mode": "table", "table": i, "skip": int(skip) if skip else t["head"], "cols": t["cols"]}
        need(0 <= src["skip"] <= 20 and 1 <= t["cols"] <= 64, "header rows must be 0 to 20 and the table 1 to 64 columns")
        empty = " ".join(ask("the list's no-results line exactly as shown (empty: none, an empty list is then unavailable): ").split()) \
            if t["cols"] >= 2 else ""
        if empty:
            need(len(empty) <= 200, "the no-results line must be at most 200 characters")
            src["empty"] = empty

        def col(v):
            need(v.isdigit() and int(v) < t["cols"], "column must be a number below the table's column count")
            return int(v)
    columns = {}
    for field in ALLOWED[name]:
        v = ask(f"{field} column (empty to skip): ").strip()
        if v:
            columns[field] = col(v)
    need(columns and (name not in ("board", "library") or {"title", "date"} <= set(columns)),
         "at least one field is needed, and title and date for board and library")
    src["columns"] = columns
    key = ask("row key column for single-record queries (empty: none): ").strip()
    if key:
        src["key"] = col(key)
    owner = ask("owner column, if the list mixes other people's rows (empty: none): ").strip()
    if owner:
        value = secret("your value in the owner column (not echoed): ")
        need(value and len(value) <= 200, "owner value must be 1 to 200 characters")
        src["owner"] = {"column": col(owner), "value": value}
    if set(columns) & set(STATE_FIELDS):
        mapping = {}
        while True:
            # Same whitespace rule as the read, which collapses runs and trims.
            label = " ".join(ask("site state label as shown (empty to finish): ").split())
            if not label:
                break
            state = ask(f"  maps to {'/'.join(STATES)}: ").strip()
            need(state in STATES and len(label) <= 200, "state label must be at most 200 characters and map to a listed state")
            mapping[label] = state
        need(mapping, "at least one state label is needed")
        src["mapping"] = mapping
    old = json.loads(target.read_bytes()) if target.exists() else {}
    guild = old.get("guild") or guild_hint or ask("owner guild id: ").strip()
    need(re.fullmatch(r"[1-9]\d{16,19}", guild), "guild id must be 17 to 20 digits")
    policy = {"guild": guild, "sources": {**old.get("sources", {}), name: src}, "queries": old.get("queries", {})}
    say(f"{name}: {src['mode']} list, fields {', '.join(columns)}, key={'yes' if key else 'no'}, "
        f"owner filter={'yes' if owner else 'no'}, {len(src.get('mapping', {}))} state labels, "
        f"{len(policy['queries'])} queries kept")
    if ask(f"write {name} into {target}? [y/N] ").strip() != "y":
        say(f"{name}: policy not written")
        return False
    base["replace"](target, (json.dumps(policy, indent=2, ensure_ascii=False) + "\n").encode(), 0o640, group)
    say(f"{name}: policy written root:dori-vault 0640 ({target})")
    return True


def source_defaults(name, defaults):
    """This source's staged defaults and its candidate header labels / column ids per field."""
    sd = (defaults.get("sources") or {}).get(name) or {}
    mine = sd.get("columns") or {}
    cands = {f: list(dict.fromkeys([*mine.get(f, []), *LABELS.get(f, [])]))[:12] for f in ALLOWED[name]}
    return sd, cands


def owner_candidates(sd):
    """The defaults' owner-column candidates: header labels for a table, column ids for Nexacro."""
    c = sd.get("owner")
    return [v for v in c if isinstance(v, str) and 0 < len(v) <= 40][:12] if isinstance(c, list) else []


def probe_labels(name, defaults):
    sd, cands = source_defaults(name, defaults)
    return {**cands, **({"owner": owner_candidates(sd)} if owner_candidates(sd) else {})}


def prefill_source(name, url, result, defaults, owner_value=""):
    """The one list on the page that covers the most of this source's fields (header labels
    for a table, column ids for a Nexacro dataset), with its owner filter: the column the probe
    saw holding the staged owner value (a candidate first, else the one such column). Only a
    page the defaults mark ownerOnly goes without one. None when anything is unsettled."""
    sd, cands = source_defaults(name, defaults)
    needs = {"title", "date"} if name in ("board", "library") else set()
    best = []
    if result["mode"] == "nexacro":
        nx = result["nexacro"]
        for i, d in enumerate(nx["datasets"]):
            ids = [c["id"] for c in d["columns"] if c.get("id")]
            cols = {f: next(c for c in cs if c in ids) for f, cs in cands.items() if any(c in ids for c in cs)}
            totals = [t["path"] for t in nx["totals"] if i in t["rows_of"]]
            key = next((c for c in sd.get("key", []) if c in ids), cols.get("title"))
            # like MIS v2.1: a list still empty after opening may fill only after a search
            if d["rows"] > 0 and cols and needs <= set(cols) and len(totals) == 1:
                owner_cands = [c for c in owner_candidates(sd) if c in ids]
                best.append((len(cols), {"url": url, "mode": "nexacro", "dataset": d["path"], "total": totals[0],
                                         "columns": cols, **({"key": key} if key else {})}, owner_cands, d.get("owner") or []))
    else:
        for i, t in enumerate(result["tables"]):
            cols = {}
            for j, c in enumerate(t["columns"]):
                if c.get("match") in cands and c["match"] not in cols:
                    cols[c["match"]] = j
            if cols and needs <= set(cols) and 1 <= t["cols"] <= 64 and t["head"] <= 20:
                empty = " ".join(str(sd.get("empty") or "").split())[:200] if t["cols"] >= 2 else ""
                owner_cands = [j for j, c in enumerate(t["columns"]) if c.get("match") == "owner"]
                best.append((len(cols), {"url": url, "mode": "table", "table": i, "skip": t["head"], "cols": t["cols"],
                                         **({"empty": empty} if empty else {}), "columns": cols,
                                         **({"key": cols["title"]} if "title" in cols else {})}, owner_cands, t.get("owner") or []))
    if not best or [b[0] for b in best].count(max(b[0] for b in best)) != 1:
        return None
    _, src, owner_cands, held = max(best, key=lambda b: b[0])
    if sd.get("ownerOnly") is not True:
        used = set(src["columns"].values())
        free = [c for c in held if c not in used]
        col = next((c for c in owner_cands if c in free), None)
        if col is None and not owner_cands and len(free) == 1:
            col = free[0]
        if col is None or not owner_value:
            return None
        src["owner"] = {"column": col, "value": owner_value}
    if set(src["columns"]) & set(STATE_FIELDS):
        # same rule as the manual path and MIS v2.1: whitespace runs collapsed (the read does so),
        # then 1-200 characters to a known state; none left is unsettled
        norm = {" ".join(k.split()) if isinstance(k, str) else "": v for k, v in (sd.get("mapping") or STATE_WORDS).items()}
        src["mapping"] = {k: v for k, v in norm.items() if 0 < len(k) <= 200 and v in STATES}
        if not src["mapping"]:
            return None
    return src


def prefilled(urls, probes, defaults, target, ask, say, group, base, hint=None, owner_value=""):
    """One Y for every source the probes and defaults settle. Returns the sources written;
    an empty set means: ask source by source. A probed source left unsettled is asked after."""
    old = json.loads(target.read_bytes()) if target.exists() else {}
    guild = old.get("guild") or defaults.get("guild") or hint or ""
    settled = {n: s for n, (result, url) in probes.items() if (s := prefill_source(n, url, result, defaults, owner_value))}
    if not settled or not GUILD.fullmatch(guild):
        say("the defaults settled no source; asking source by source")
        return set()
    say("prefilled from the staged defaults and the masked probes (no page value is shown):")
    for n in SOURCES:
        s = settled.get(n)
        if s:
            owner = f"column {s['owner']['column']} (value hidden)" if "owner" in s else "no (owner-only page)"
            say(f"  {n:<10} {s['url']}  {s['mode']} list, fields {', '.join(s['columns'])}, key={'yes' if 'key' in s else 'no'}, "
                f"no-results line={'yes' if 'empty' in s else 'no'}, {len(s.get('mapping', {}))} state labels, owner filter={owner}")
        else:
            why = ("list or owner column not recognised; asked field by field after Y" if n in probes
                   else "probe failed" if n in urls else "no address found")
            say(f"  {n:<10} skipped ({why})")
    say(f"  guild      {guild}")
    if ask("이대로? [Y/n] ").strip().lower() not in ("", "y"):
        say("not accepted; asking source by source")
        return set()
    policy = {"guild": guild, "sources": {**old.get("sources", {}), **settled}, "queries": old.get("queries", {})}
    base["replace"](target, (json.dumps(policy, indent=2, ensure_ascii=False) + "\n").encode(), 0o640, group)
    say(f"policy written root:dori-vault 0640 ({target}): {', '.join(settled)}")
    return set(settled)


def probe(url, stage, name, base, labels=None, owner=""):
    vault = pwd.getpwuid(VAULT_UID)
    # header labels and the owner value go on stdin: argv is visible to every local user
    given = {**({"labels": labels} if labels else {}), **({"owner": owner} if owner else {})}
    p = subprocess.run([base["BUN"], str(Path("/") / base["KEEP"] / "portal-read.ts"), "--probe", url], user=VAULT_UID,
                       group=vault.pw_gid, extra_groups=[], env={"PATH": "/usr/bin:/bin", "HOME": vault.pw_dir,
                                                              "USER": vault.pw_name, "LANG": "C.UTF-8"},
                       cwd=vault.pw_dir, input=json.dumps(given, ensure_ascii=False).encode(), capture_output=True, timeout=2700)
    base["need"](len(p.stdout) <= 1 << 20, "probe output must be at most 1 MiB")
    out = json.loads(p.stdout)
    base["replace"](stage / f"probe-{name}.json", p.stdout, 0o600)
    if p.returncode != 0 or "error" in out:
        code = out.get("error") if isinstance(out, dict) and out.get("error") in (
            "keeper_busy", "vpn_unavailable", "owner_auth_required") else "unavailable"
        raise RuntimeError(f"{name} probe {code}")
    return out


def ask_urls(ask, say):
    """Without URL arguments the owner types each page's address; empty skips that source."""
    urls = {}
    for name in SOURCES:
        url = ask(f"{name} page URL exactly as the address bar shows it (empty: skip): ").strip()
        if url and URL.fullmatch(url):
            urls[name] = url
        elif url:
            say(f"{name}: URL not accepted, skipped")
    return urls


def default_urls(defaults):
    return {n: s["url"] for n, s in (defaults.get("sources") or {}).items()
            if n in SOURCES and isinstance(s, dict) and isinstance(s.get("url"), str) and URL.fullmatch(s["url"])}


def probe_all(urls, stage, base, defaults, owner_value=""):
    probes = {}
    for name, url in urls.items():
        try:
            labels = probe_labels(name, defaults) if defaults is not None else None
            probes[name] = (probe(url, stage, name, base, labels, owner_value), url)
        except (RuntimeError, subprocess.TimeoutExpired) as e:
            print(f"{e if isinstance(e, RuntimeError) else name + ' probe timed out'}; other sources continue", flush=True)
    return probes


def probe_and_policies(urls, stage, base, defaults=None):
    # With a defaults file the pages are the staged ones only: a source without an address
    # stays skipped and is never asked for.
    prefill = defaults is not None and not urls
    urls = urls or (default_urls(defaults) if prefill else ask_urls(input, print))
    if not urls:
        print("no source URL given; nothing probed (run the probe line later)", flush=True)
        return
    if not base["wait_ready"](180):
        sys.exit("INSTALLED; probes deferred: keeper not ready (outside the keep window or VPN down). Later run the "
                 "portal reads v3 probe line")
    group = pwd.getpwuid(VAULT_UID).pw_gid
    mis = Path("/") / MIS_POLICY
    mis_policy = json.loads(mis.read_bytes()) if mis.exists() else {}
    hint = mis_policy.get("guild")
    # The owner filter uses the same owner value MIS v2.1 wrote (root-only); only the one-Y path sends it.
    v = mis_policy.get("ownerValue")
    owner_value = v.strip() if prefill and isinstance(v, str) and 0 < len(v.strip()) <= 200 else ""
    probes = probe_all(urls, stage, base, defaults, owner_value)
    target = Path("/") / POLICY
    done = prefilled(urls, probes, defaults, target, input, print, group, base, hint, owner_value) if prefill and probes else set()
    rest = {n: p for n, p in probes.items() if n not in done}
    if not probes:
        print("no page could be probed; nothing written (run the probe line later)", flush=True)
    if rest:
        write_sources(rest, target, input, getpass.getpass, print, group, base, hint)


def write_sources(probes, target, ask, secret, say, group, base, hint=None):
    """One bad answer drops only that source; re-run --probe for it later."""
    written = []
    for name, (result, url) in probes.items():
        try:
            if write_source(result, name, url, target, ask, secret, say, group, base, hint):
                written.append(name)
        except (ValueError, KeyError, IndexError, TypeError):
            say(f"{name}: policy not written")
    return written


USAGE = "arguments must be --install|--probe [--<source> <https URL>]... [--defaults <file>]"


def parse(argv):
    if not (len(argv) % 2 == 1 and argv[0:1] in (["--install"], ["--probe"])):
        raise ValueError(USAGE)
    urls, defaults = {}, None
    for flag, value in zip(argv[1::2], argv[2::2]):
        name = flag[2:]
        if flag == "--defaults" and defaults is None:
            defaults = value
        elif flag.startswith("--") and name in SOURCES and name not in urls and URL.fullmatch(value):
            urls[name] = value
        else:
            raise ValueError(USAGE)
    return argv[0], urls, defaults


def main(argv):
    # Until the pinned MIS v2.1 base is loaded (it brings need() and the step names) a failed
    # check is a ValueError naming it.
    mode, urls, name = parse(argv)
    stage = Path.cwd()
    if not (os.geteuid() == 0 and stage.parent == Path("/root") and stage.stat().st_uid == 0
            and stat.S_IMODE(stage.stat().st_mode) == 0o700):
        raise ValueError("run as root from a fresh root-owned 0700 stage under /root")
    base = v2(stage, 0)
    need, step = base["need"], base["step"]
    with step("preflight"):
        defaults = base["load_defaults"](stage, name, 0)
        vault = pwd.getpwnam(VAULT_ACCOUNT)
        need(vault.pw_uid == VAULT_UID and vault.pw_dir == "/var/lib/dori-vault", "dori-vault must be uid 994 with home /var/lib/dori-vault")
        if mode == "--probe":
            for n, p in paths(Path("/"), base).items():
                need(base["digest"](base["regular"](p, 0)) == PINS[n], f"installed {n} must be the portal reads v3 pin")
    if mode == "--install":
        with step("apply"):
            apply(Path("/"), stage, 0, base)
        print("INSTALLED; portal.iris.lookup and portal.company.lookup registered", flush=True)
    with step("probe"):
        probe_and_policies(urls, stage, base, defaults)


if __name__ == "__main__":
    try:
        main(sys.argv[1:])
    except SystemExit:
        raise
    except Exception as e:
        # a base step stops as Stopped ('<step>: <reason>'); a check before the base loads is a
        # ValueError naming it, anything else there is shown by its type only
        sys.exit("portal reads v3 stopped at " + (str(e) if hasattr(e, "step") else
                                                  "start: " + (str(e) if type(e) is ValueError else type(e).__name__)))
