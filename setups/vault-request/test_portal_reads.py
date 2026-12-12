"""Offline owner-message binding, scratch-root v3 publication and policy writer tests."""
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
KEEP_SRC = HERE.parents[1] / "skills/dori-mode/setups/moodori-vpn-keep"
OWNER = runpy.run_path(str(HERE / "portal-owner-read"))
V3 = runpy.run_path(str(HERE / "root-vault-portal-reads-v3.py"))
V2 = runpy.run_path(str(HERE / V3["V2_NAME"]))
TABLES = {"mode": "table", "tables": [{"rows": 4, "head": 1, "cols": 4, "columns": [
    {"t": "number", "len": 1, "head": 2}, {"t": "text", "len": 20, "head": 5},
    {"t": "text", "len": 6, "head": 6}, {"t": "date", "len": 10, "head": 4}]}]}


class PortalReads(unittest.TestCase):
    def test_message_binds_request_and_source_and_is_consumed_once(self):
        with tempfile.TemporaryDirectory() as temp:
            d = Path(temp)
            ledger = d / "replay"
            ledger.touch(mode=0o600)
            ch, mid, ref, foreign, absent = "1" * 18, "2" * 18, "a" * 32, "b" * 32, "c" * 32
            profile = d / "portal-sources.json"
            profile.write_text(json.dumps({"guild": "g", "sources": {"board": {}, "iris": {}}, "queries": {
                ref: {"request": "portal.company.lookup", "source": "board", "owner_text": "board titles this week"},
                foreign: {"request": "portal.company.lookup", "source": "iris", "owner_text": "iris via company"},
                absent: {"request": "portal.company.lookup", "source": "library", "owner_text": "library not set up"}}}))
            policy = SimpleNamespace(owner_id="own", channel_ids={ch}, replay_ledger=ledger, token_env=None)
            msg = dict(id=mid, channel_id=ch, author={"id": "own"}, timestamp=dt.datetime.now(dt.timezone.utc).isoformat(),
                       edited_timestamp=None, content="board titles this week")
            api = runpy.run_path(str(HERE / "check-card-discord"))
            mis = runpy.run_path(str(HERE / "mis-owner-read"))
            client = Mock()
            client.get.side_effect = lambda path: msg if "/messages/" in path else {"guild_id": "g"}
            api.update(Policy=Mock(load=lambda _: policy), open_file=lambda *args: os.open(profile, os.O_RDONLY),
                       Discord=lambda _: client, read_token=lambda _: None)
            digest = hashlib.sha256(profile.read_bytes()).hexdigest()
            run = lambda p: api if p.endswith("check-card-discord") else mis  # noqa: E731
            with patch.object(runpy, "run_path", side_effect=run):
                self.assertFalse(OWNER["main"](["portal.iris.lookup", ref, f"{ch}/{mid}", digest]))
                msg["content"] = "iris via company"
                self.assertFalse(OWNER["main"](["portal.company.lookup", foreign, f"{ch}/{mid}", digest]))
                msg["content"] = "library not set up"
                self.assertFalse(OWNER["main"](["portal.company.lookup", absent, f"{ch}/{mid}", digest]))
                msg["content"] = "board titles this week"
                self.assertFalse(OWNER["main"](["portal.company.lookup", ref, f"{ch}/{mid}", "0" * 64]))
                self.assertEqual(ledger.read_bytes(), b"")
                self.assertTrue(OWNER["main"](["portal.company.lookup", ref, f"{ch}/{mid}", digest]))
                with self.assertRaises(api["Refused"]):
                    OWNER["main"](["portal.company.lookup", ref, f"{ch}/{mid}", digest])
            self.assertRegex(ledger.read_text(), "^" + mid + " [a-f0-9]{64}\n$")

    def scratch(self, temp):
        """A root as the v2 line leaves it, and a v3 stage."""
        root, stage = Path(temp) / "root", Path(temp) / "stage"
        stage.mkdir()
        keep, lib, cfg = root / V2["KEEP"], root / V2["LIB"], root / V2["CFG"]
        for d in (keep, lib, cfg.parent):
            d.mkdir(parents=True)
        for n, p in V2["paths"](root).items():
            p.write_bytes(((HERE if n == "mis-owner-read" else KEEP_SRC) / n).read_bytes())
        (lib / "check-card-discord").write_bytes((HERE / "check-card-discord").read_bytes())
        existing = {"requests": {"old.read": {"kind": "read"}, **json.loads((HERE / "mis-request.json").read_bytes())}, "extra": 1}
        cfg.write_text(json.dumps(existing))
        for n in (*V3["FILES"], "portal-request.json", "mis-request.json", V3["V2_NAME"]):
            (stage / n).write_bytes(((KEEP_SRC if n.endswith(".ts") else HERE) / n).read_bytes())
        for f in [root, *root.rglob("*"), *stage.iterdir()]:
            f.chmod(0o700 if f.is_dir() else 0o600)
        return root, stage, cfg, existing

    def test_scratch_install_requires_v2_state_and_keeps_every_request(self):
        with tempfile.TemporaryDirectory() as temp:
            root, stage, cfg, existing = self.scratch(temp)
            uid = os.geteuid()
            v2 = stage / V3["V2_NAME"]
            blob = v2.read_bytes()
            v2.write_bytes(blob + b"\n")
            with self.assertRaises(ValueError):
                V3["v2"](stage, uid)
            v2.write_bytes(blob)
            base = V3["v2"](stage, uid)
            files = V3["paths"](root, base)

            def refused_before_writes():
                with self.assertRaises((OSError, ValueError, KeyError)):
                    V3["apply"](root, stage, uid, base)
                self.assertEqual(json.loads(cfg.read_text()), existing)
                self.assertFalse((stage / "before-portal-reads").exists())
                self.assertFalse(any(p.exists() for p in files.values()))

            keep = root / base["KEEP"]
            for d in (keep, keep.parent, root / base["LIB"], cfg.parent):
                d.chmod(0o770)
                refused_before_writes()
                d.chmod(0o700)
            installed = base["paths"](root)["mis-status.ts"]
            good = installed.read_bytes()
            installed.write_bytes(good + b"// drift")
            refused_before_writes()
            installed.write_bytes(good)
            for name in (*V3["FILES"], "portal-request.json", "mis-request.json"):
                f = stage / name
                b = f.read_bytes()
                f.write_bytes(b + b" ")
                refused_before_writes()
                f.write_bytes(b)
            without_mis = {**existing, "requests": {"old.read": {"kind": "read"}}}
            cfg.write_text(json.dumps(without_mis))
            with self.assertRaises(ValueError):
                V3["apply"](root, stage, uid, base)
            cfg.write_text(json.dumps(existing))
            V3["apply"](root, stage, uid, base)
            conf = json.loads(cfg.read_text())
            self.assertEqual(conf["requests"].pop("portal.iris.lookup")["argv"][2], "iris")
            self.assertEqual(conf["requests"].pop("portal.company.lookup")["argv"][2], "company")
            self.assertEqual(conf, existing)
            self.assertEqual(files["portal-owner-read"].stat().st_mode & 0o777, 0o755)
            self.assertEqual(files["portal-read.ts"].stat().st_mode & 0o777, 0o644)
            with self.assertRaises(ValueError):
                V3["apply"](root, stage, uid, base)
            V3["undo"](root, stage, base)
            self.assertEqual(json.loads(cfg.read_text()), existing)
            self.assertFalse(any(p.exists() for p in files.values()))
            self.assertEqual(installed.read_bytes(), good)

    def test_a_failed_check_stops_naming_its_step_and_check(self):
        with tempfile.TemporaryDirectory() as temp:
            root, stage, cfg, existing = self.scratch(temp)
            uid = os.geteuid()
            base = V3["v2"](stage, uid)
            (stage / "portal-read.ts").write_bytes(b"drift")
            with self.assertRaises(base["Stopped"]) as stop, base["step"]("apply"):
                V3["apply"](root, stage, uid, base)
            self.assertEqual(str(stop.exception), "apply: staged release files must match the installer's pins")
            self.assertEqual(json.loads(cfg.read_text()), existing)
        # the entry point's own stop line before the MIS base loads (not root, or not a /root stage)
        run = subprocess.run([sys.executable, "-I", str(HERE / "root-vault-portal-reads-v3.py"), "--install"],
                             capture_output=True, text=True, timeout=60)
        self.assertEqual((run.returncode, run.stdout), (1, ""))
        self.assertEqual(run.stderr, "portal reads v3 stopped at start: run as root from a fresh root-owned 0700 stage under /root\n")

    def test_policy_is_written_only_after_y_from_masked_probe_choices(self):
        base = V2
        with tempfile.TemporaryDirectory() as temp:
            target = Path(temp) / "portal-sources.json"
            target.write_text(json.dumps({"guild": "1" * 18, "sources": {"iris": {"kept": True}}, "queries": {"a" * 32: {"x": 1}}}))
            shown = []

            def run(probe, name, answers, owner="self-value"):
                replies = iter(answers)
                return V3["write_source"](probe, name, "https://example.invalid/board", target, lambda _: next(replies),
                                          lambda _: owner, shown.append, os.getgid(), base)

            before = target.read_bytes()
            self.assertFalse(run(TABLES, "board", ["0", "", "", "1", "3", "", "", "n"]))
            self.assertEqual(target.read_bytes(), before)
            for bad in (["0", "", "", "9"], ["0", "", "", "1", ""], ["0", "", "", "x"], ["1"], ["0", "", "x" * 201]):
                with self.assertRaises((ValueError, StopIteration)):
                    run(TABLES, "board", bad)
            self.assertEqual(target.read_bytes(), before)
            self.assertTrue(run(TABLES, "board", ["0", "", "  No   posts found. ", "1", "3", "0", "2", "y"]))
            self.assertEqual(target.stat().st_mode & 0o777, 0o640)
            self.assertEqual(json.loads(target.read_text()), {"guild": "1" * 18, "queries": {"a" * 32: {"x": 1}}, "sources": {
                "iris": {"kept": True},
                "board": {"url": "https://example.invalid/board", "mode": "table", "table": 0, "skip": 1, "cols": 4,
                          "empty": "No posts found.", "columns": {"title": 1, "date": 3}, "key": 0,
                          "owner": {"column": 2, "value": "self-value"}}}})
            self.assertFalse(any("self-value" in line for line in shown))
            nexacro = {"mode": "nexacro", "nexacro": {
                "datasets": [{"path": ["mainframe", "form", "ds"], "rows": 2, "columns": [
                    {"id": c, "type": "STRING", "size": 32, "first": {"t": "string", "len": 8}} for c in ("PJT", "PRD", "EVL")]}],
                "grids": [], "totals": [{"path": ["mainframe", "form", "cnt"], "rows_of": [0]}]}}
            answers = ["0", "0", "", "PRD", "PRD", "", "EVL", "", "", "PJT", "", "  on \t going ", "in_progress", "", "y"]
            self.assertTrue(run(nexacro, "iris", answers))
            iris = json.loads(target.read_text())["sources"]["iris"]
            self.assertEqual(iris["columns"], {"start": "PRD", "end": "PRD", "evaluation": "EVL"})
            self.assertEqual(iris["mapping"], {"on going": "in_progress"})
            one = {"mode": "table", "tables": [{"rows": 2, "head": 1, "cols": 1, "columns": [{"t": "text", "len": 9, "head": 5}]}]}
            replies = iter(["0", "", "0", "0", "", "", "y"])  # no no-results question for one column
            self.assertTrue(V3["write_source"](one, "library", "https://example.invalid/one", target, lambda _: next(replies),
                                               lambda _: "", shown.append, os.getgid(), base))
            self.assertNotIn("empty", json.loads(target.read_text())["sources"]["library"])
            with self.assertRaises(ValueError):
                run(nexacro, "iris", ["0", "0", "", "PRD", "PRD", "", "EVL", "", "", "", "", "ongoing", "approved"])
            # One bad answer drops only that source; the next one is still offered and written.
            after_iris = json.loads(target.read_text())
            replies = iter(["x", "0", "", "", "1", "3", "", "", "y"])
            shown.clear()
            written = V3["write_sources"]({"board": (TABLES, "https://example.invalid/b"), "library": (TABLES, "https://example.invalid/l")},
                                          target, lambda _: next(replies), lambda _: "", shown.append, os.getgid(), base)
            self.assertEqual(written, ["library"])
            self.assertIn("board: policy not written", shown)
            now = json.loads(target.read_text())
            self.assertEqual(now["sources"]["board"], after_iris["sources"]["board"])
            self.assertEqual(now["sources"]["library"]["url"], "https://example.invalid/l")


def col(match, t="text"):
    return {"t": t, "len": 5, "head": 2, "match": match}


BOARD_PAGE = {"mode": "table", "tables": [
    {"rows": 3, "head": 1, "cols": 2, "columns": [col(None), col(None)]},
    {"rows": 9, "head": 1, "cols": 4, "columns": [col(None, "number"), col("title"), col(None), col("date", "date")]}]}
# a mixed-owner roster: the probe saw the staged owner value in column 4 only
EDU_PAGE = {"mode": "table", "tables": [
    {"rows": 3, "head": 1, "cols": 5, "owner": [4], "columns": [col("title"), col("required_hours"), col("done_hours"), col("state"), col(None)]}]}
PJT = {"path": ["app", "form", "ds_pjt"], "rows": 2, "owner": ["OWN_ID"],
       "columns": [{"id": c} for c in ("PJT_NO", "PJT_NM", "PJT_FR_DT", "PJT_TO_DT", "RPT_STAT_NM", "OWN_ID")]}
IRIS_PAGE = {"mode": "nexacro", "nexacro": {
    "datasets": [{"path": ["app", "ds_menu"], "rows": 4, "columns": [{"id": "MENU_NM"}]}, PJT],
    "grids": [], "totals": [{"path": ["app", "form", "cnt"], "rows_of": [1]}]}}
DEFAULTS = {"guild": "2" * 19, "sources": {
    "board": {"url": "https://intra.example.invalid/board", "empty": "  No   posts. ", "ownerOnly": True},
    "education": {"url": "https://edu.example.invalid/list"},
    "iris": {"url": "https://iris.example.invalid/list", "key": ["PJT_NO"], "mapping": {" 제출   완료 ": "submitted", "x": "bogus"},
             "owner": ["OWN_ID", "EMP_NO"],
             "columns": {"title": ["PJT_NM"], "start": ["PJT_FR_DT"], "end": ["PJT_TO_DT"], "report": ["RPT_STAT_NM"]}},
    "library": {"url": "http://not-https.example.invalid/"}}}
OWNER_VALUE = "Fiction Owner"


def nexacro_with(**pjt):
    return {"mode": "nexacro", "nexacro": {**IRIS_PAGE["nexacro"], "datasets": [IRIS_PAGE["nexacro"]["datasets"][0], {**PJT, **pjt}]}}


def edu_with(**table):
    return {"mode": "table", "tables": [{**EDU_PAGE["tables"][0], **table}]}


class PortalPrefill(unittest.TestCase):
    def test_each_source_settles_only_on_one_best_list_with_its_owner_filter(self):
        def fill(name, page, defaults=DEFAULTS, owner=OWNER_VALUE):
            return V3["prefill_source"](name, f"https://{name}.example.invalid/", page, defaults, owner)
        self.assertEqual(fill("board", BOARD_PAGE), {
            "url": "https://board.example.invalid/", "mode": "table", "table": 1, "skip": 1, "cols": 4, "empty": "No posts.",
            "columns": {"title": 1, "date": 3}, "key": 1})
        edu = fill("education", EDU_PAGE)
        self.assertEqual(edu["columns"], {"title": 0, "required_hours": 1, "done_hours": 2, "state": 3})
        self.assertEqual(edu["owner"], {"column": 4, "value": OWNER_VALUE})
        self.assertEqual(edu["mapping"], V3["STATE_WORDS"])
        self.assertNotIn("empty", edu)
        self.assertEqual(fill("iris", IRIS_PAGE), {
            "url": "https://iris.example.invalid/", "mode": "nexacro", "dataset": ["app", "form", "ds_pjt"],
            "total": ["app", "form", "cnt"], "key": "PJT_NO", "mapping": {"제출 완료": "submitted"},
            "owner": {"column": "OWN_ID", "value": OWNER_VALUE},
            "columns": {"title": "PJT_NM", "start": "PJT_FR_DT", "end": "PJT_TO_DT", "report": "RPT_STAT_NM"}})
        # a list that may mix people settles only with a column holding the owner value
        self.assertIsNone(fill("education", edu_with(owner=[])))
        self.assertIsNone(fill("education", edu_with(owner=[0])))
        self.assertEqual(fill("education", edu_with(owner=[2, 4]))["owner"]["column"], 4)
        wide = edu_with(owner=[4, 5], cols=6, columns=[*EDU_PAGE["tables"][0]["columns"], col(None)])
        self.assertIsNone(fill("education", wide))
        self.assertIsNone(fill("education", EDU_PAGE, owner=""))
        self.assertIsNone(fill("iris", nexacro_with(owner=[])))
        self.assertIsNone(fill("iris", nexacro_with(owner=["PJT_NM"])))
        # a header that matched the owner candidates wins over another column holding the value
        two = edu_with(owner=[0, 4], columns=[*EDU_PAGE["tables"][0]["columns"][:4], col("owner")])
        self.assertEqual(fill("education", two)["owner"]["column"], 4)
        self.assertIsNone(fill("library", EDU_PAGE))
        self.assertIsNone(fill("board", {"mode": "table", "tables": [BOARD_PAGE["tables"][1]] * 2}))
        # state labels are normalised like the read; none usable left is unsettled
        bad_map = {**DEFAULTS, "sources": {**DEFAULTS["sources"], "iris": {**DEFAULTS["sources"]["iris"], "mapping": {"  ": "submitted", "x": "bogus"}}}}
        self.assertIsNone(fill("iris", IRIS_PAGE, bad_map))
        self.assertIsNone(fill("iris", nexacro_with(rows=0)))
        self.assertIsNone(fill("iris", {"mode": "nexacro", "nexacro": {**IRIS_PAGE["nexacro"], "totals": []}}))
        self.assertIsNone(fill("iris", IRIS_PAGE, {}))
        self.assertEqual(V3["probe_labels"]("iris", DEFAULTS)["owner"], ["OWN_ID", "EMP_NO"])

    def test_one_y_writes_every_settled_source_and_n_writes_nothing(self):
        with tempfile.TemporaryDirectory() as temp:
            target = Path(temp) / "portal-sources.json"
            target.write_text(json.dumps({"sources": {"kept": {"x": 1}}, "queries": {"a" * 32: {"q": 1}}}))
            target.chmod(0o600)
            urls = V3["default_urls"](DEFAULTS)
            self.assertEqual(set(urls), {"board", "education", "iris"})
            probes = {"board": (BOARD_PAGE, urls["board"]), "iris": (IRIS_PAGE, urls["iris"]),
                      "education": (edu_with(owner=[]), urls["education"])}
            shown, asked = [], []

            def run(answer, defaults=DEFAULTS):
                def ask(q):
                    asked.append(q)
                    return answer
                return V3["prefilled"](urls, probes, defaults, target, ask, shown.append, os.getgid(), V2, None, OWNER_VALUE)

            before = target.read_bytes()
            self.assertEqual(run("n"), set())
            self.assertEqual(run("", {**DEFAULTS, "guild": ""}), set())
            self.assertEqual(target.read_bytes(), before)
            asked.clear()
            shown.clear()
            self.assertEqual(run(""), {"board", "iris"})
            self.assertEqual(asked, ["\uc774\ub300\ub85c? [Y/n] "])
            pol = json.loads(target.read_text())
            self.assertEqual(pol["guild"], "2" * 19)
            self.assertEqual(set(pol["sources"]), {"kept", "board", "iris"})
            self.assertEqual(pol["sources"]["iris"]["owner"], {"column": "OWN_ID", "value": OWNER_VALUE})
            self.assertEqual(pol["queries"], {"a" * 32: {"q": 1}})
            self.assertEqual(target.stat().st_mode & 0o777, 0o640)
            self.assertTrue(any(l.startswith("  iris ") and l.endswith("owner filter=column OWN_ID (value hidden)") for l in shown))
            self.assertTrue(any(l.startswith("  board ") and l.endswith("owner filter=no (owner-only page)") for l in shown))
            self.assertIn("  education  skipped (list or owner column not recognised; asked field by field after Y)", shown)
            self.assertIn("  library    skipped (no address found)", shown)
            self.assertFalse(any(OWNER_VALUE in l for l in shown))

    def test_staged_pages_only_never_ask_an_address_and_unsettled_ones_go_field_by_field(self):
        g = V3["probe_and_policies"].__globals__
        with tempfile.TemporaryDirectory() as temp:
            d = Path(temp)
            mis = d / "mis-status.json"
            mis.write_text(json.dumps({"guild": "2" * 19, "ownerValue": f"  {OWNER_VALUE} "}))
            target = d / "portal-sources.json"
            probed, shown, manual = [], [], []

            def run(pages):
                def fake_probe(url, stage, name, base, labels=None, owner=""):
                    probed.append((name, owner, "owner" in (labels or {})))
                    if url not in pages:
                        raise RuntimeError(f"{name} probe unavailable")
                    return pages[url]

                def no_ask(*_):
                    raise AssertionError("an address was asked for")
                with patch.dict(g, {"probe": fake_probe, "ask_urls": no_ask, "MIS_POLICY": mis, "POLICY": target,
                                    "pwd": SimpleNamespace(getpwuid=lambda _: SimpleNamespace(pw_gid=os.getgid())),
                                    "input": lambda _: "", "print": lambda *a, **_: shown.append(" ".join(map(str, a))),
                                    "write_sources": lambda probes, *_a, **_k: manual.append(set(probes))}):
                    V3["probe_and_policies"]({}, d, {**V2, "wait_ready": lambda _: True}, DEFAULTS)

            run({})
            self.assertEqual({p[0] for p in probed}, {"board", "education", "iris"})
            self.assertIn("no page could be probed; nothing written (run the probe line later)", shown)
            self.assertFalse(target.exists())
            self.assertEqual(manual, [])
            probed.clear()
            run({"https://edu.example.invalid/list": EDU_PAGE, "https://iris.example.invalid/list": nexacro_with(owner=[])})
            self.assertEqual({(n, o, has) for n, o, has in probed},
                             {("board", OWNER_VALUE, False), ("education", OWNER_VALUE, False), ("iris", OWNER_VALUE, True)})
            pol = json.loads(target.read_text())
            self.assertEqual(set(pol["sources"]), {"education"})
            self.assertEqual(pol["sources"]["education"]["owner"], {"column": 4, "value": OWNER_VALUE})
            self.assertEqual(manual, [{"iris"}])
            self.assertFalse(any(OWNER_VALUE in l for l in shown))


class PortalArgs(unittest.TestCase):
    def test_urls_come_from_arguments_or_the_owner(self):
        self.assertEqual(V3["parse"](["--install"]), ("--install", {}, None))
        self.assertEqual(V3["parse"](["--probe", "--board", "https://x.example.invalid/b"]),
                         ("--probe", {"board": "https://x.example.invalid/b"}, None))
        self.assertEqual(V3["parse"](["--install", "--defaults", "portal-defaults.json"]),
                         ("--install", {}, "portal-defaults.json"))
        for bad in ([], ["--install", "--board"], ["--rollback"], ["--probe", "--payroll", "https://x.example.invalid/"],
                    ["--probe", "--board", "http://x.example.invalid/"], ["--install", "--defaults", "a.json", "--defaults", "b.json"]):
            with self.assertRaises(ValueError):
                V3["parse"](bad)
        shown = []
        replies = iter(["https://x.example.invalid/iris", "", "ftp://nope", " https://x.example.invalid/edu "])
        self.assertEqual(V3["ask_urls"](lambda _: next(replies), shown.append),
                         {"iris": "https://x.example.invalid/iris", "education": "https://x.example.invalid/edu"})
        self.assertEqual(shown, ["library: URL not accepted, skipped"])


if __name__ == "__main__":
    unittest.main()
