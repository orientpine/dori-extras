"""Offline authorization and separate scratch-root publication tests."""
import datetime as dt
import hashlib
import json
import os
import runpy
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

HERE = Path(__file__).resolve().parent
OWNER = runpy.run_path(str(HERE / "mis-owner-read"))
INSTALL = runpy.run_path(str(HERE / "root-vault-mis-status-v2-1.py"))
PROBE = {
    "datasets": [{"path": ["mainframe", "form", "ds_list"], "rows": 2, "columns": [
        {"id": c, "type": "STRING", "size": 32, "first": {"t": "string", "len": 8}} for c in ("OWNER", "DOC", "STAT", "DAY")]}],
    "grids": [{"path": ["mainframe", "form", "grid"], "binds": "ds_list"}],
    "totals": [{"path": ["mainframe", "form", "cnt"], "rows_of": [0]}],
    "calls": [["mainframe", "form", "fn_search"]],
}
TREE = {
    "menus": [{"path": ["mainframe", "ds_menu"], "rows": [
        {"id": "M100", "label": "ext list", "form": "work::ext_list.xfdl"},
        {"id": "M200", "label": "approval box", "form": "work::appr.xfdl"}]}],
    "calls": [["mainframe", "frame", "set_formurl"], ["mainframe", "gfn_openMenu"]],
}

SRC = HERE.parents[1] / "skills/dori-mode/setups/moodori-vpn-keep"


def scratch(temp):
    """A scratch root holding a synthetic keeper, the pinned card checker and a
    staged release, with modes as root would have them."""
    root, stage = Path(temp) / "root", Path(temp) / "stage"
    stage.mkdir()
    keep, lib, cfg = root / INSTALL["KEEP"], root / INSTALL["LIB"], root / INSTALL["CFG"]
    for d in (keep, lib, cfg.parent):
        d.mkdir(parents=True)
    existing = {"requests": {"old.read": {"kind": "read"}}, "extra": "retained"}
    cfg.write_text(json.dumps(existing))
    (lib / "check-card-discord").write_bytes((HERE / "check-card-discord").read_bytes())
    old = b"synthetic previous keeper"
    (keep / "keep.ts").write_bytes(old)
    for n in INSTALL["FILES"]:
        (stage / n).write_bytes(((HERE if n == "mis-owner-read" else SRC) / n).read_bytes())
    (stage / "mis-request.json").write_bytes((HERE / "mis-request.json").read_bytes())
    state = root / "var/lib/dori-vault/state/vpn-keep"
    state.mkdir(parents=True)
    # CI may use a group-writable umask; the staged deployment must not.
    for f in [root, *root.rglob("*"), *stage.iterdir()]:
        f.chmod(0o700 if f.is_dir() else 0o600)
    return SimpleNamespace(root=root, stage=stage, keep=keep, lib=lib, cfg=cfg, existing=existing, old=old,
                           state=state, src=SRC)


class FakeUnit:
    """systemctl/journalctl for one keeper unit: each restart starts a new invocation
    whose journal says VPN_KEEP_ON (healthy) or ERR (broken), in planned order."""

    def __init__(self, last_line, restarts):
        self.inv = "a" * 32
        self.journal = {self.inv: ["2026-12-09T00:00:00Z VPN_KEEP_ON cfg", "2026-12-09T00:01:00Z " + last_line]}
        self.restarts = list(restarts)
        self.calls = []

    def __call__(self, *args, timeout=90):
        self.calls.append(args)
        if args[0].endswith("journalctl"):
            return "\n".join(self.journal[args[-1].split("=", 1)[1]])
        verb = args[1]
        if verb == "show" and args[3] == "InvocationID":
            return self.inv
        if verb == "restart":
            healthy = self.restarts.pop(0)
            self.inv = f"{len(self.journal) + 1:032x}"
            self.journal[self.inv] = ["2026-12-09T00:02:00Z " + ("VPN_KEEP_ON cfg" if healthy else "ERR broken")]
            return ""
        if verb == "is-active":
            return ""
        raise AssertionError(args)

    def restarted(self):
        return sum(1 for a in self.calls if a[1:2] == ("restart",))


class MisStatus(unittest.TestCase):
    def test_verified_message_is_consumed_before_a_second_read(self):
        with tempfile.TemporaryDirectory() as temp:
            d = Path(temp)
            ledger = d / "replay"
            ledger.touch(mode=0o600)
            ch, mid, ref = "1" * 18, "2" * 18, "a" * 32
            profile = d / "site.json"
            profile.write_text(json.dumps({"guild": "g", "queries": {ref: {"owner_text": "status only"}}}))
            policy = SimpleNamespace(owner_id="own", channel_ids={ch}, replay_ledger=ledger, token_env=None)
            msg = dict(id=mid, channel_id=ch, author={"id": "own"}, timestamp=dt.datetime.now(dt.timezone.utc).isoformat(),
                       edited_timestamp=None, content="status only")
            api = runpy.run_path(str(HERE / "check-card-discord"))
            real_consume = api["consume"]
            client = Mock()
            client.get.side_effect = lambda path: msg if "/messages/" in path else {"guild_id": "g"}
            api.update(Policy=Mock(load=lambda _: policy), open_file=lambda *args: os.open(profile, os.O_RDONLY),
                       Discord=lambda _: client, read_token=lambda _: None)
            args = [ref, ch + "/" + mid, hashlib.sha256(profile.read_bytes()).hexdigest()]
            with patch.object(runpy, "run_path", return_value=api):
                msg["content"] = "different"
                self.assertFalse(OWNER["main"](args))
                self.assertEqual(ledger.read_bytes(), b"")
                msg["content"] = "status only"
                self.assertTrue(OWNER["main"](args))
                with self.assertRaises(api["Refused"]):
                    OWNER["main"](args)
            self.assertRegex(ledger.read_text(), "^" + mid + " [a-f0-9]{64}\n$")
            with self.assertRaises(api["Refused"]):
                real_consume(ledger, mid, "other operation")

    def test_direct_message(self):
        now = dt.datetime.now(dt.timezone.utc)
        m = dict(id="2", channel_id="1", author={"id": "owner"}, timestamp=now.isoformat(),
                 edited_timestamp=None, content="fixture status please")

        def check(**change):
            return OWNER["matches"](dict(m, **change), "owner", "1", "2", m["content"], now)

        self.assertTrue(check())
        for change in [{"author": {"id": "other"}}, {"author": {"id": "owner", "bot": True}},
                       {"webhook_id": "x"}, {"edited_timestamp": now.isoformat()}, {"content": "different"},
                       {"channel_id": "3"}, {"timestamp": (now - dt.timedelta(minutes=16)).isoformat()}]:
            self.assertFalse(check(**change))

    def test_scratch_install_keeps_existing_requests_and_refuses_wrong_pin(self):
        with tempfile.TemporaryDirectory() as temp:
            s = scratch(temp)
            root, stage, keep, lib, cfg, existing, old, state, src = (
                s.root, s.stage, s.keep, s.lib, s.cfg, s.existing, s.old, s.state, s.src)
            apply = INSTALL["apply"]
            uid = os.geteuid()
            with self.assertRaisesRegex(RuntimeError, "not the #605 tree"):
                apply(root, stage, uid, uid)
            with patch.dict(apply.__globals__, PRE_COMBINED_KEEP=hashlib.sha256(old).hexdigest()), \
                    self.assertRaisesRegex(RuntimeError, "run the combined owner line"):
                apply(root, stage, uid, uid)
            pinned = dict(OLD_KEEP=hashlib.sha256(old).hexdigest(), OLD_TREE=INSTALL["tree"](root / INSTALL["SRC"], uid))
            (keep / "stray.ts").write_bytes(b"not in the #605 tree")
            (keep / "stray.ts").chmod(0o600)
            with patch.dict(apply.__globals__, pinned), self.assertRaisesRegex(RuntimeError, "not the #605 tree"):
                apply(root, stage, uid, uid)
            (keep / "stray.ts").unlink()
            self.assertEqual(json.loads(cfg.read_text()), existing)
            self.assertFalse((stage / "before-mis-status").exists())
            with patch.dict(apply.__globals__, pinned):
                def install():
                    apply(root, stage, os.geteuid(), os.geteuid())

                def refused_before_writes():
                    with self.assertRaises((OSError, ValueError, RuntimeError)):
                        install()
                    self.assertFalse((stage / "before-mis-status").exists())
                    self.assertEqual(json.loads(cfg.read_text()), existing)
                    self.assertEqual((keep / "keep.ts").read_bytes(), old)
                    self.assertFalse((lib / "mis-owner-read").exists())

                state.rmdir()
                refused_before_writes()
                state.mkdir(mode=0o700)
                for name in (*INSTALL["FILES"], "mis-request.json"):
                    f = stage / name
                    blob = f.read_bytes()
                    f.write_bytes(blob + b" ")
                    refused_before_writes()
                    f.write_bytes(blob)
                install()
                with self.assertRaisesRegex(RuntimeError, "not the #605 tree"):
                    install()
            conf = json.loads(cfg.read_text())
            self.assertEqual(conf["requests"].pop("portal.mis.status")["kind"], "read")
            self.assertEqual(conf, existing)
            self.assertEqual((stage / "before-mis-status/keep.ts").read_bytes(), old)
            self.assertEqual((keep / "keep.ts").read_bytes(), (src / "keep.ts").read_bytes())
            self.assertEqual((lib / "mis-owner-read").stat().st_mode & 0o777, 0o755)
            INSTALL["undo"](root, stage)
            self.assertEqual(json.loads(cfg.read_text()), existing)
            self.assertEqual((keep / "keep.ts").read_bytes(), old)
            self.assertEqual(sorted(p.name for p in keep.iterdir()), ["keep.ts"])
            self.assertFalse((lib / "mis-owner-read").exists())

    STATE_DIR = "^vault state dir must be owned by dori-vault with mode 0700, or 0750 with group dori-vault or oriclaw$"

    def groups(self, dir_gid, vault, lead):
        """pwd/grp stand-ins: dori-vault's own group and the oriclaw group, each the state dir's group or not
        (lead None: no oriclaw group on the host)."""
        def getgrnam(name):
            self.assertEqual(name, "oriclaw")
            if lead is None:
                raise KeyError(name)
            return SimpleNamespace(gr_gid=dir_gid if lead else dir_gid + 2)
        return dict(pwd=SimpleNamespace(getpwuid=lambda u: SimpleNamespace(pw_gid=dir_gid if vault else dir_gid + 1)),
                    grp=SimpleNamespace(getgrnam=getgrnam))

    def test_state_dir_as_the_keeper_lines_make_it_installs_and_a_looser_one_is_refused_unrepaired(self):
        """ori0a83 (2026-12-10, 형's root stat): state/vpn-keep is dori-vault:oriclaw 0750, as both vault-keeper
        lines make it (install -d -o dori-vault -g oriclaw -m 0750), and dori-vault's own group is gid 981, not
        994. Owned by the vault uid with mode 0700, or 0750 with group dori-vault or oriclaw: anything else
        (another group, group-write, other bits, special bits) is refused and left as it is."""
        uid = os.geteuid()
        ok = True
        cases = [(0o750, False, True, ok), (0o750, True, False, ok), (0o700, False, False, ok), (0o700, True, None, ok),
                 (0o750, False, False, self.STATE_DIR), (0o750, False, None, "^the oriclaw group must exist for a 0750"),
                 *[(m, True, True, self.STATE_DIR) for m in (0o770, 0o760, 0o754, 0o751, 0o755, 0o757, 0o740, 0o2750, 0o1700)]]
        for mode, vault, lead, want in cases:
            with self.subTest(mode=oct(mode), vault=vault, lead=lead), tempfile.TemporaryDirectory() as temp:
                s = scratch(temp)
                s.state.chmod(mode)
                pinned = dict(OLD_KEEP=hashlib.sha256(s.old).hexdigest(), OLD_TREE=INSTALL["tree"](s.root / INSTALL["SRC"], uid),
                              **self.groups(s.state.stat().st_gid, vault, lead))
                with patch.dict(INSTALL["apply"].__globals__, pinned):
                    if want is ok:
                        INSTALL["apply"](s.root, s.stage, uid, uid)
                        self.assertIn("portal.mis.status", json.loads(s.cfg.read_text())["requests"])
                    else:
                        with self.assertRaisesRegex(ValueError, want):
                            INSTALL["apply"](s.root, s.stage, uid, uid)
                        self.assert_untouched(s)
                        self.assertFalse((s.stage / "before-mis-status").exists())
                self.assertEqual(s.state.stat().st_mode & 0o7777, mode)

    def test_a_vault_home_other_than_0700_is_refused_whatever_the_state_dir(self):
        uid = os.geteuid()
        for home_mode in (0o750, 0o710, 0o701, 0o755, 0o770):
            with self.subTest(home=oct(home_mode)), tempfile.TemporaryDirectory() as temp:
                s = scratch(temp)
                s.state.chmod(0o750)
                home = s.state.parents[1]
                home.chmod(home_mode)
                with patch.dict(INSTALL["apply"].__globals__, **self.groups(s.state.stat().st_gid, False, True)), \
                        self.assertRaisesRegex(ValueError, "^vault home must be a directory owned by dori-vault with mode 0700"):
                    INSTALL["apply"](s.root, s.stage, uid, uid)
                self.assert_untouched(s)
                self.assertEqual(home.stat().st_mode & 0o7777, home_mode)

    def test_rollback_removes_only_what_mis_added_and_waits_for_portal_v3(self):
        """Lines run in any order: a key another line adds after the MIS install (a kakao card
        request, a top-level setting) survives the MIS rollback, which also refuses while portal
        v3's lookups still need MIS v2.1."""
        uid = os.geteuid()
        with tempfile.TemporaryDirectory() as temp:
            s = scratch(temp)
            pinned = dict(OLD_KEEP=hashlib.sha256(s.old).hexdigest(), OLD_TREE=INSTALL["tree"](s.root / INSTALL["SRC"], uid))
            with patch.dict(INSTALL["apply"].__globals__, pinned):
                INSTALL["apply"](s.root, s.stage, uid, uid)
            conf = json.loads(s.cfg.read_text())
            later = {"kakao.discord_card": {"kind": "card"}}
            conf["requests"].update(later)
            conf["kakao"] = {"rooms": 2}
            remove = INSTALL["remove"]
            snapshot = s.stage / "before-mis-status/keep.ts"

            def refused(why, cfg):
                s.cfg.write_text(json.dumps(cfg))
                before = s.cfg.read_bytes()
                with patch.dict(remove.__globals__, OLD_KEEP=hashlib.sha256(s.old).hexdigest()), \
                        self.assertRaisesRegex(ValueError, why):
                    remove(s.root, s.stage, uid)
                self.assertEqual(s.cfg.read_bytes(), before)
                self.assertEqual((s.keep / "keep.ts").read_bytes(), (SRC / "keep.ts").read_bytes())
                self.assertTrue((s.lib / "mis-owner-read").exists() and (s.keep / "mis-status.ts").exists())

            for portal in ({"portal.iris.lookup": {"kind": "read"}}, {"portal.company.lookup": {"kind": "read"}}):
                refused("^portal reads v3 is still registered: run its rollback first$",
                        {**conf, "requests": {**conf["requests"], **portal}})
            refused("^keeper.sso is still registered: run root-vault-keeper-sso.py --rollback first$",
                    {**conf, "requests": {**conf["requests"], "keeper.sso": {"kind": "read"}}})
            refused("^keeper.open is still registered: run root-vault-keeper-open.py --rollback first$",
                    {**conf, "requests": {**conf["requests"], "keeper.open": {"kind": "read"}}})
            refused("^dori-vault.json must hold a requests object$", {**conf, "requests": []})
            # a keeper change after MIS v2.1 is never reverted, and only the #605 snapshot is restored
            installed = (s.keep / "keep.ts").read_bytes()
            (s.keep / "keep.ts").write_bytes(installed + b"// later keeper")
            with self.assertRaisesRegex(ValueError, "^installed keep.ts must be MIS v2.1's: a later change is not rolled back$"):
                with patch.dict(remove.__globals__, OLD_KEEP=hashlib.sha256(s.old).hexdigest()):
                    remove(s.root, s.stage, uid)
            (s.keep / "keep.ts").write_bytes(installed)
            snapshot.write_bytes(s.old + b" ")
            refused("^the stage's keep.ts snapshot must be the #605 keeper$", conf)
            snapshot.write_bytes(s.old)
            s.cfg.write_text(json.dumps(conf))
            s.cfg.chmod(0o640)
            with patch.dict(remove.__globals__, OLD_KEEP=hashlib.sha256(s.old).hexdigest()):
                remove(s.root, s.stage, uid)
            self.assertEqual(json.loads(s.cfg.read_text()), {**s.existing, "kakao": {"rooms": 2},
                                                             "requests": {**s.existing["requests"], **later}})
            self.assertEqual(s.cfg.stat().st_mode & 0o777, 0o640)
            self.assertEqual((s.keep / "keep.ts").read_bytes(), s.old)
            self.assertEqual(sorted(p.name for p in s.keep.iterdir()), ["keep.ts"])
            self.assertFalse((s.lib / "mis-owner-read").exists())

    def run_rollback(self, s, unit):
        uid = os.geteuid()
        pinned = dict(OLD_KEEP=hashlib.sha256(s.old).hexdigest(), cmd=unit,
                      time=SimpleNamespace(sleep=lambda seconds: None, monotonic=lambda: 0.0))
        with patch.dict(INSTALL["rollback"].__globals__, pinned):
            INSTALL["rollback"](s.root, s.stage, uid, s.state / "pause", 60, uid)

    def test_rollback_checks_the_state_dir_before_its_pause_marker(self):
        with tempfile.TemporaryDirectory() as temp:
            s = scratch(temp)
            s.state.chmod(0o770)
            unit = FakeUnit("RELOGIN OK connected after 1 agent restart", [True])
            with self.assertRaises(INSTALL["Stopped"]) as stop:
                self.run_rollback(s, unit)
            self.assertEqual(stop.exception.step, "preflight")
            self.assertRegex(str(stop.exception), "^preflight: vault state dir must be owned by dori-vault")
            self.assertEqual(unit.calls, [])
            self.assertFalse((s.state / "pause").exists())
            self.assertEqual(s.state.stat().st_mode & 0o7777, 0o770)

    def test_rollback_drains_removes_and_restarts_and_a_busy_keeper_refuses_it(self):
        with tempfile.TemporaryDirectory() as temp:
            s = scratch(temp)
            self.run_transaction(s, FakeUnit("RELOGIN OK connected after 1 agent restart", [True]))
            conf = json.loads(s.cfg.read_text())
            later = {"kakao.discord_card": {"kind": "card"}}
            s.cfg.write_text(json.dumps({**conf, "requests": {**conf["requests"], **later}}))
            installed = s.cfg.read_bytes()
            busy = FakeUnit("DOWN", [])
            with self.assertRaisesRegex(INSTALL["Stopped"], "^drain: keeper is not idle"):
                self.run_rollback(s, busy)
            self.assertEqual((busy.restarted(), s.cfg.read_bytes()), (0, installed))
            self.assertEqual((s.keep / "keep.ts").read_bytes(), (SRC / "keep.ts").read_bytes())
            self.assertFalse((s.state / "pause").exists())
            idle = FakeUnit("VPN_KEEP_ON cfg", [True])
            self.run_rollback(s, idle)
            self.assertEqual(idle.restarted(), 1)
            self.assertFalse((s.state / "pause").exists())
            self.assertEqual(json.loads(s.cfg.read_text()), {**s.existing, "requests": {**s.existing["requests"], **later}})
            self.assertEqual((s.keep / "keep.ts").read_bytes(), s.old)
            self.assertFalse((s.lib / "mis-owner-read").exists())

    def test_a_failed_remove_puts_back_what_it_changed(self):
        uid = os.geteuid()
        with tempfile.TemporaryDirectory() as temp:
            s = scratch(temp)
            pinned = dict(OLD_KEEP=hashlib.sha256(s.old).hexdigest(), OLD_TREE=INSTALL["tree"](s.root / INSTALL["SRC"], uid))
            with patch.dict(INSTALL["apply"].__globals__, pinned):
                INSTALL["apply"](s.root, s.stage, uid, uid)
            installed = s.cfg.read_bytes()
            real = INSTALL["replace"]

            def failing(p, data, mode, group=None):
                if p.name == "keep.ts" and data == s.old:
                    raise OSError("disk full")
                return real(p, data, mode, group)

            with patch.dict(INSTALL["remove"].__globals__, replace=failing, OLD_KEEP=pinned["OLD_KEEP"]), \
                    self.assertRaisesRegex(OSError, "disk full"):
                INSTALL["remove"](s.root, s.stage, uid)
            self.assertEqual(s.cfg.read_bytes(), installed)
            self.assertEqual((s.keep / "keep.ts").read_bytes(), (SRC / "keep.ts").read_bytes())
            self.assertTrue((s.lib / "mis-owner-read").exists())
            with patch.dict(INSTALL["remove"].__globals__, OLD_KEEP=pinned["OLD_KEEP"]):
                INSTALL["remove"](s.root, s.stage, uid)
            self.assertEqual((s.keep / "keep.ts").read_bytes(), s.old)

    def test_a_failed_check_stops_naming_its_step_and_check_without_values(self):
        with tempfile.TemporaryDirectory() as temp:
            s = scratch(temp)
            s.state.chmod(0o770)
            unit = FakeUnit("RELOGIN OK connected after 1 agent restart", [True])
            with self.assertRaises(INSTALL["Stopped"]) as stop:
                self.run_transaction(s, unit)
            # refused before the pause marker and the drain: no keeper call at all
            self.assertEqual(str(stop.exception),
                             "preflight: vault state dir must be owned by dori-vault with mode 0700, or 0750 with group dori-vault or oriclaw")
            self.assertEqual(stop.exception.step, "preflight")
            self.assertFalse((s.state / "pause").exists())
            self.assertEqual(unit.calls, [])
            self.assert_untouched(s)
        # the entry point's own stop line (any user: the argument check fails first)
        run = subprocess.run([sys.executable, "-I", str(HERE / "root-vault-mis-status-v2-1.py"), "--install"],
                             capture_output=True, text=True, timeout=60)
        self.assertEqual((run.returncode, run.stdout), (1, ""))
        self.assertEqual(run.stderr, "mis-status v2.1 stopped at arguments: "
                                     "run as root with --install|--probe --url <URL> [--defaults <file>], or --rollback\n")

    def test_an_unexpected_error_shows_its_type_and_only_a_path_or_parse_message(self):
        reason = INSTALL["reason"]
        self.assertEqual(reason(INSTALL["Precondition"]("a named check")), "a named check")
        self.assertEqual(reason(RuntimeError("keeper is not idle")), "keeper is not idle")
        self.assertEqual(reason(OSError("x" * 70 + "\n  " + "y" * 70)), "OSError: " + "x" * 70 + " " + "y" * 9)
        # messages Python builds from input stay out
        self.assertEqual(reason(KeyError("Fiction Owner")), "KeyError")
        self.assertEqual(reason(ValueError("invalid literal for int() with base 10: 'Fiction Owner'")), "ValueError")
        self.assertEqual(reason(subprocess.TimeoutExpired(["bun", "Fiction Owner"], 120)), "TimeoutExpired")
        self.assertEqual(str(INSTALL["Stopped"]("drain", json.JSONDecodeError("Expecting value", "", 0))),
                         "drain: JSONDecodeError: Expecting value: line 1 column 1 (char 0)")

    def run_transaction(self, s, unit):
        uid = os.geteuid()
        pinned = dict(OLD_KEEP=hashlib.sha256(s.old).hexdigest(), OLD_TREE=INSTALL["tree"](s.root / INSTALL["SRC"], uid),
                      cmd=unit, tcp_listener=lambda port: False,
                      time=SimpleNamespace(sleep=lambda seconds: None, monotonic=lambda: 0.0))
        with patch.dict(INSTALL["transaction"].__globals__, pinned):
            INSTALL["transaction"](s.root, s.stage, uid, s.state / "pause", 60, 9224, uid)

    def assert_untouched(self, s):
        self.assertEqual(json.loads(s.cfg.read_text()), s.existing)
        self.assertEqual((s.keep / "keep.ts").read_bytes(), s.old)
        self.assertFalse((s.lib / "mis-owner-read").exists())

    def test_busy_keeper_refuses_the_drain_removes_the_marker_and_stays_rerunnable(self):
        with tempfile.TemporaryDirectory() as temp:
            s = scratch(temp)
            busy = FakeUnit("DOWN", [])
            with self.assertRaisesRegex(RuntimeError, "not idle"):
                self.run_transaction(s, busy)
            self.assertFalse((s.state / "pause").exists())
            self.assertEqual(busy.restarted(), 0)
            self.assert_untouched(s)
            idle = FakeUnit("RELOGIN OK connected after 1 agent restart", [True])
            self.run_transaction(s, idle)
            self.assertFalse((s.state / "pause").exists())
            self.assertEqual(idle.restarted(), 1)
            self.assertEqual((s.keep / "keep.ts").read_bytes(), (SRC / "keep.ts").read_bytes())
            self.assertIn("portal.mis.status", json.loads(s.cfg.read_text())["requests"])

    def test_an_existing_pause_is_never_touched(self):
        with tempfile.TemporaryDirectory() as temp:
            s = scratch(temp)
            (s.state / "pause").write_bytes(b"STOP owner must check the account\n")
            unit = FakeUnit("VPN_KEEP_ON cfg", [True])
            with self.assertRaisesRegex(RuntimeError, "pause file exists"):
                self.run_transaction(s, unit)
            self.assertEqual((s.state / "pause").read_bytes(), b"STOP owner must check the account\n")
            self.assertEqual(unit.calls, [])
            self.assert_untouched(s)

    def test_failed_restart_restores_files_and_reports_the_previous_keeper_restart(self):
        logged = "the restarted keeper logged an error or stop event"
        for second, report in ((True, "previous keeper restart: ok$"),
                               (False, rf"previous keeper restart: FAILED \({logged}\); run: systemctl restart dori-vault-vpn-keep.service$")):
            with self.subTest(second=second), tempfile.TemporaryDirectory() as temp:
                s = scratch(temp)
                unit = FakeUnit("UP after 2 failed rounds", [False, second])
                with self.assertRaisesRegex(RuntimeError, f"^restart: install failed: {logged}; files restored; " + report):
                    self.run_transaction(s, unit)
                self.assertEqual(unit.restarted(), 2)
                self.assertFalse((s.state / "pause").exists())
                self.assert_untouched(s)

    def test_menu_is_chosen_from_the_tree_and_confirmed(self):
        def run(answers):
            replies = iter(answers)
            return INSTALL["choose_menu"](TREE, lambda _: next(replies), lambda _: None)

        self.assertEqual(run(["ext", "0", "0", "y"]), {"call": ["mainframe", "frame", "set_formurl"], "arg": "work::ext_list.xfdl"})
        self.assertEqual(run(["", "1", "1", "y"]), {"call": ["mainframe", "gfn_openMenu"], "arg": "M200"})
        self.assertIsNone(run(["", ""]))
        with self.assertRaisesRegex(RuntimeError, "menu not confirmed"):
            run(["ext", "0", "0", "n"])
        self.assertIsNone(INSTALL["choose_menu"]({"menus": [], "calls": []}, None, lambda _: None))
        for bad in (["", "-1"], ["", "2"], ["", "x"], ["", "\u00b2"], ["", "0", "-1"], ["", "0", "9"]):
            with self.assertRaisesRegex(RuntimeError, "enter a number from 0 to 1"):
                run(bad)

    def test_policy_is_written_only_from_confirmed_probe_columns(self):
        with tempfile.TemporaryDirectory() as temp:
            target = Path(temp) / "mis-status.json"
            target.write_text(json.dumps({"guild": "1" * 18, "target": "old", "stamp": ["x"], "queries": {"a" * 32: {"kind": "count"}}}))
            shown = []

            def run(answers, owner="self-value", menu=None):
                replies = iter(answers)
                return INSTALL["write_policy"](PROBE, "https://example.invalid/list", target, lambda _: next(replies),
                                               lambda _: owner, shown.append, os.getgid(), menu)

            before = target.read_bytes()
            self.assertFalse(run(["0", "0", "OWNER", "DOC", "STAT", "DAY", "done", "completed", "", "n"]))
            self.assertEqual(target.read_bytes(), before)
            with self.assertRaises(ValueError):
                run(["0", "0", "OWNER", "NOPE"])
            with self.assertRaises(ValueError):
                run(["0", "0", "OWNER", "DOC", "STAT", "DAY", "done", "approved"])
            self.assertEqual(target.read_bytes(), before)
            self.assertTrue(run(["0", "0", "OWNER", "DOC", "STAT", "DAY", "done", "completed", "", "y"]))
            self.assertEqual(target.stat().st_mode & 0o777, 0o640)
            self.assertEqual(json.loads(target.read_text()), {
                "guild": "1" * 18, "url": "https://example.invalid/list", "dataset": ["mainframe", "form", "ds_list"],
                "total": ["mainframe", "form", "cnt"], "ownerColumn": "OWNER", "idColumn": "DOC", "stateColumn": "STAT",
                "dateColumn": "DAY", "ownerValue": "self-value", "mapping": {"done": "completed"},
                "queries": {"a" * 32: {"kind": "count"}}})
            self.assertFalse(any("self-value" in line for line in shown))
            menu = {"call": ["mainframe", "gfn_openMenu"], "arg": "M100", "search": ["mainframe", "form", "fn_search"]}
            self.assertTrue(run(["0", "0", "OWNER", "DOC", "STAT", "DAY", "done", "completed", "", "y"], menu=menu))
            self.assertEqual(json.loads(target.read_text())["menu"], menu)

    def test_search_is_chosen_before_the_structure_probe(self):
        menu = {"call": ["mainframe", "gfn_openMenu"], "arg": "M100"}

        def run(answers, probe=PROBE, m=menu):
            replies = iter(answers)
            return INSTALL["choose_search"](probe, m, lambda _: next(replies), lambda _: None)

        self.assertEqual(run([""]), menu)
        self.assertEqual(run(["0"]), {**menu, "search": ["mainframe", "form", "fn_search"]})
        self.assertEqual(run([], probe={**PROBE, "calls": []}), menu)
        self.assertIsNone(run([], m=None))
        for bad in ("1", "-1", "\u00b2"):
            with self.assertRaisesRegex(RuntimeError, "search call number: enter a number from 0 to 0"):
                run([bad])

    def test_defaults_settle_the_menu_only_when_one_row_and_one_call_match(self):
        pick = INSTALL["prefill_menu"]
        self.assertEqual(pick(TREE, {"menu": {"form": "work::ext_list.xfdl"}}),
                         {"call": ["mainframe", "frame", "set_formurl"], "arg": "work::ext_list.xfdl", "label": "ext list"})
        self.assertEqual(pick(TREE, {"menu": {"form": "nope.xfdl", "label": "approval"}})["arg"], "work::appr.xfdl")
        self.assertIsNone(pick(TREE, {"menu": {"label": "l"}}))
        self.assertIsNone(pick(TREE, {}))
        two_frames = {**TREE, "calls": [["mainframe", "a", "set_formurl"], ["mainframe", "b", "set_formurl"]]}
        self.assertIsNone(pick(two_frames, {"menu": {"label": "ext"}}))
        no_forms = {"menus": [{"path": ["m"], "rows": [{"id": "M100", "label": "ext list", "form": ""}]}],
                    "calls": [["mainframe", "frame", "set_formurl"], ["mainframe", "gfn_openMenu"]]}
        self.assertEqual(pick(no_forms, {"menu": {"label": "ext"}})["call"], ["mainframe", "gfn_openMenu"])

    def test_defaults_settle_the_list_only_when_every_part_is_unique(self):
        fill = INSTALL["prefill_policy"]
        d = {"guild": "2" * 19, "columns": {"ownerColumn": ["EMP_NO", "OWNER"], "idColumn": ["DOC"], "stateColumn": ["STAT"],
                                          "dateColumn": ["DAY"]}, "mapping": {"done": "completed", "odd": "approved"}}
        self.assertEqual(fill(PROBE, d, {}), {"dataset": ["mainframe", "form", "ds_list"], "total": ["mainframe", "form", "cnt"],
                                             "ownerColumn": "OWNER", "idColumn": "DOC", "stateColumn": "STAT", "dateColumn": "DAY",
                                             "ownerMatched": False, "mapping": {"done": "completed"}, "guild": "2" * 19})
        def with_owner(held, **ds):
            return {**PROBE, "datasets": [{**PROBE["datasets"][0], "owner": held, **ds}]}
        # a candidate present wins over a non-candidate column that happens to hold the value
        self.assertEqual({k: fill(with_owner(["DAY"]), d, {})[k] for k in ("ownerColumn", "ownerMatched")}, {"ownerColumn": "OWNER", "ownerMatched": False})
        self.assertEqual({k: fill(with_owner(["DAY", "OWNER"]), d, {})[k] for k in ("ownerColumn", "ownerMatched")}, {"ownerColumn": "OWNER", "ownerMatched": True})
        # the one column holding it counts only when no candidate is present, and never twice
        no_cand = {**d, "columns": {**d["columns"], "ownerColumn": ["EMP_NO"]}}
        self.assertEqual({k: fill(with_owner(["OWNER"]), no_cand, {})[k] for k in ("ownerColumn", "ownerMatched")}, {"ownerColumn": "OWNER", "ownerMatched": True})
        self.assertIsNone(fill(with_owner(["DAY"]), no_cand, {}))
        self.assertIsNone(fill(PROBE, {**d, "columns": {**d["columns"], "idColumn": ["STAT"]}}, {}))
        # a list still empty after opening (it may fill only after a search) is never settled
        self.assertIsNone(fill(with_owner(["OWNER"], rows=0), d, {}))
        self.assertEqual(fill(PROBE, d, {"guild": "1" * 18})["guild"], "1" * 18)
        self.assertIsNone(fill(PROBE, {**d, "columns": {**d["columns"], "dateColumn": ["WHEN"]}}, {}))
        self.assertIsNone(fill({**PROBE, "totals": PROBE["totals"] * 2}, d, {}))
        self.assertIsNone(fill(PROBE, {**d, "mapping": {"odd": "approved"}}, {}))
        self.assertIsNone(fill(PROBE, {**d, "guild": ""}, {}))

    def test_one_y_writes_the_prefilled_policy_and_n_falls_back_to_field_prompts(self):
        d = {"guild": "2" * 19, "menu": {"form": "work::ext_list.xfdl"}, "mapping": {"done": "completed"},
             "columns": {"ownerColumn": ["OWNER"], "idColumn": ["DOC"], "stateColumn": ["STAT"], "dateColumn": ["DAY"]}}
        with tempfile.TemporaryDirectory() as temp:
            target = Path(temp) / "mis-status.json"
            shown, asked, probed = [], [], []

            def run(answers, defaults=d, tree=TREE):
                replies = iter(answers)

                def ask(q):
                    asked.append(q)
                    return next(replies)
                return INSTALL["prefilled"](tree, lambda m: probed.append(m) or PROBE, defaults, "https://example.invalid/list",
                                            target, ask, lambda _: "self-value", shown.append, os.getgid())

            self.assertFalse(run(["n"]))
            self.assertFalse(target.exists())
            self.assertFalse(run([], defaults={**d, "guild": ""}))
            self.assertFalse(run([], defaults={**d, "menu": {"form": "nope.xfdl"}}))
            self.assertEqual(len(probed), 2)
            asked.clear()
            self.assertTrue(run([""]))
            self.assertEqual(asked, ["\uc774\ub300\ub85c? [Y/n] "])
            self.assertEqual(probed[-1], {"call": ["mainframe", "frame", "set_formurl"], "arg": "work::ext_list.xfdl", "label": "ext list"})
            self.assertEqual(target.stat().st_mode & 0o777, 0o640)
            self.assertEqual(json.loads(target.read_text()), {
                "guild": "2" * 19, "url": "https://example.invalid/list", "dataset": ["mainframe", "form", "ds_list"],
                "total": ["mainframe", "form", "cnt"], "ownerColumn": "OWNER", "idColumn": "DOC", "stateColumn": "STAT",
                "dateColumn": "DAY", "ownerValue": "self-value", "mapping": {"done": "completed"},
                "menu": {"call": ["mainframe", "frame", "set_formurl"], "arg": "work::ext_list.xfdl"}, "queries": {}})
            self.assertFalse(any("self-value" in line for line in shown))
            self.assertTrue(run(["Y"], tree={"menus": [], "calls": []}))
            self.assertNotIn("menu", json.loads(target.read_text()))

    def test_indexq_opens_the_program_the_defaults_name_by_its_target_with_no_menu(self):
        base = "https://mis.example.invalid/nxui/kimmis/indexQ.jsp"
        tree = {"menus": [{"path": ["_p_all", "gds_pgm"], "rows": [
            {"id": "act_2011M", "label": "대외활동", "form": "mis.act::act_2011M.xfdl"},
            {"id": "pur_1010M", "label": "구매요청", "form": "mis.pur::pur_1010M.xfdl"},
            {"id": "odd", "label": "구매 odd", "form": "mis.pur::odd.xfdl&targetParam=x"}]}], "calls": []}
        target = INSTALL["indexq_target"]
        # the defaults' form as the old menu table wrote it (no module prefix) still finds its program
        self.assertEqual(target(base, tree, {"menu": {"form": "act::act_2011M.xfdl", "label": "대외활동"}}, None, lambda _: None),
                         base + "?target=mis.act::act_2011M.xfdl")
        self.assertEqual(target(base, tree, {"menu": {"label": "구매"}}, None, lambda _: None), base + "?target=mis.pur::pur_1010M.xfdl")
        replies = iter(["", "1", "y"])
        self.assertEqual(target(base, tree, {}, lambda _: next(replies), lambda _: None), base + "?target=mis.pur::pur_1010M.xfdl")
        with self.assertRaisesRegex(RuntimeError, "program not confirmed"):
            replies = iter(["", "0", "n"])
            target(base, tree, None, lambda _: next(replies), lambda _: None)
        # the installer probes that URL with no menu call and writes it as the list URL; index.jsp keeps its menu path
        seen = []
        def vault_json(args, stage, name, stdin=b""):
            seen.append(args)
            return tree if args[0] == "--menu-tree" else PROBE
        def prefilled(t, probe, defaults, url, *rest):
            seen.append((t, url, probe(None)))
            return True
        with patch.dict(INSTALL["probe_and_policy"].__globals__, wait_ready=lambda _: True, vault_json=vault_json, prefilled=prefilled,
                        VAULT_UID=os.getuid()):
            INSTALL["probe_and_policy"](base, Path("/nonexistent"), {"menu": {"form": "act::act_2011M.xfdl"}})
            self.assertEqual(seen, [["--menu-tree", base], ["--probe", base + "?target=mis.act::act_2011M.xfdl"],
                                    ({"menus": [], "calls": []}, base + "?target=mis.act::act_2011M.xfdl", PROBE)])
            seen.clear()
            old = "https://mis.example.invalid/nxui/kimmis/index.jsp"
            INSTALL["probe_and_policy"](old, Path("/nonexistent"), {"menu": {"form": "act::act_2011M.xfdl"}})
            self.assertEqual((seen[0], seen[2][0], seen[2][1]), (["--menu-tree", old], tree, old))

    def test_a_staged_search_is_run_only_when_the_opened_form_offers_it(self):
        d = {"guild": "2" * 19, "menu": {"form": "work::ext_list.xfdl", "search": "mainframe.form.fn_search"},
             "mapping": {"done": "completed"},
             "columns": {"ownerColumn": ["OWNER"], "idColumn": ["DOC"], "stateColumn": ["STAT"], "dateColumn": ["DAY"]}}
        empty = {**PROBE, "datasets": [{**PROBE["datasets"][0], "rows": 0}]}
        with tempfile.TemporaryDirectory() as temp:
            target = Path(temp) / "mis-status.json"
            probed = []

            def run(defaults, opened=empty):
                def probe(menu):
                    probed.append(menu)
                    return PROBE if menu and "search" in menu else opened
                return INSTALL["prefilled"](TREE, probe, defaults, "https://example.invalid/list", target,
                                            lambda _: "", lambda _: "self-value", lambda _: None, os.getgid())

            self.assertTrue(run(d))
            self.assertEqual(probed[-1]["search"], ["mainframe", "form", "fn_search"])
            self.assertEqual(json.loads(target.read_text())["menu"]["search"], ["mainframe", "form", "fn_search"])
            probed.clear()
            self.assertFalse(run(d, opened={**empty, "calls": []}))
            self.assertEqual(len(probed), 1)
            self.assertFalse(run({**d, "menu": {"form": "work::ext_list.xfdl"}}))

    def test_staged_owner_value_is_used_only_when_the_probe_found_it(self):
        d = {"guild": "2" * 19, "ownerValue": "Fiction Owner", "mapping": {"done": "completed"},
             "columns": {"ownerColumn": ["OWNER"], "idColumn": ["DOC"], "stateColumn": ["STAT"], "dateColumn": ["DAY"]}}
        held = {**PROBE, "datasets": [{**PROBE["datasets"][0], "owner": ["OWNER"]}]}
        with tempfile.TemporaryDirectory() as temp:
            target = Path(temp) / "mis-status.json"
            shown, secrets = [], []

            def run(probe):
                def secret(q):
                    secrets.append(q)
                    return "typed-value"
                return INSTALL["prefilled"]({"menus": [], "calls": []}, lambda m: probe, d, "https://example.invalid/list",
                                            target, lambda _: "", secret, shown.append, os.getgid())

            self.assertTrue(run(held))
            self.assertEqual(secrets, [])
            self.assertEqual(json.loads(target.read_text())["ownerValue"], "Fiction Owner")
            self.assertTrue(run(PROBE))
            self.assertEqual(len(secrets), 1)
            self.assertEqual(json.loads(target.read_text())["ownerValue"], "typed-value")
            self.assertIn("the staged owner value was not found in this list", shown)
            self.assertFalse(any("Fiction Owner" in line or "typed-value" in line for line in shown))
            d["ownerValue"] = "  Fiction Owner "
            self.assertEqual(INSTALL["staged_owner"](d), "Fiction Owner")
            self.assertTrue(run(held))
            self.assertEqual(json.loads(target.read_text())["ownerValue"], "Fiction Owner")

    def test_defaults_file_is_a_root_only_json_object_named_safely(self):
        with tempfile.TemporaryDirectory() as temp:
            stage = Path(temp)
            load = INSTALL["load_defaults"]
            self.assertIsNone(load(stage, None, os.geteuid()))
            (stage / "mis-defaults.json").write_text(json.dumps({"guild": "2" * 19}))
            (stage / "mis-defaults.json").chmod(0o600)
            self.assertEqual(load(stage, "mis-defaults.json", os.geteuid()), {"guild": "2" * 19})
            for bad in ("../x.json", "mis-defaults", ".hidden.json", "a/b.json"):
                with self.assertRaises(ValueError):
                    load(stage, bad, os.geteuid())
            (stage / "mis-defaults.json").chmod(0o666)
            with self.assertRaises(ValueError):
                load(stage, "mis-defaults.json", os.geteuid())
            (stage / "list.json").write_text("[]")
            (stage / "list.json").chmod(0o600)
            with self.assertRaises(ValueError):
                load(stage, "list.json", os.geteuid())


class OnDemandReady(unittest.TestCase):
    def test_an_on_demand_keeper_is_not_waited_for_as_the_probe_asks_for_the_vpn_itself(self):
        with tempfile.TemporaryDirectory() as temp:
            cfg = Path(temp) / "vpn-keep.json"
            wait = INSTALL["wait_ready"]
            for on in (True, False):
                cfg.write_text(json.dumps({"onDemand": on}))
                with self.subTest(on=on), patch.dict(wait.__globals__, KEEP_CFG=str(cfg)):
                    self.assertIs(wait(0), on)

    def test_the_last_lines_an_on_demand_keeper_rests_on_count_as_idle(self):
        at = "2026-12-29T09:00:00.000Z "
        for line, idle in (("SSO_LOGIN OK", True), ("SSO_LOGIN OK already", True), ("GIVEUP 16 VPN logins today, the daily limit: no more until midnight", True),
                           ("RELOGIN OK", True), ("SSO_LOGIN FAIL", False), ("DOWN", False), ("RELOGIN_DIRECT OK", False)):
            with self.subTest(line=line):
                self.assertIs(bool(INSTALL["IDLE"].fullmatch(at + line)), idle)

    def test_a_probe_the_vpn_did_not_come_for_is_deferred_and_any_other_failure_is_not(self):
        run = INSTALL["probe_and_policy"]
        for why, error in (("menu-tree vpn_unavailable", SystemExit), ("menu-tree owner_auth_required", RuntimeError)):
            def vault_json(*_, why=why):
                raise RuntimeError(why)
            with self.subTest(why=why), patch.dict(run.__globals__, wait_ready=lambda _: True, vault_json=vault_json), self.assertRaises(error) as caught:
                run("https://mis.example.invalid/x", Path("/nonexistent"))
            self.assertEqual("probe deferred" in str(caught.exception), error is SystemExit)
