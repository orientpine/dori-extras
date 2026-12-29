"""keeper.sso: its vault-request entry and the scratch-root install."""
import json
import os
import re
import runpy
import stat
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
KEEP_SRC = HERE.parents[1] / "skills/dori-mode/setups/moodori-vpn-keep"
INST = runpy.run_path(str(HERE / "root-vault-keeper-sso.py"))
V2 = runpy.run_path(str(HERE / INST["V2_NAME"]))
WRAPPER = runpy.run_path(str(HERE / "vault-request"))
SPEC = json.loads((HERE / "keeper-sso-request.json").read_text())


EDGE = HERE.parents[1] / "skills/dori-mode/setups/moodori-vpn-keep/vault-edge.ts"
SSO_WAIT_S = int(re.search(r"SSO_WAIT_MS = ([0-9_]+)", EDGE.read_text())[1].replace("_", "")) // 1000


class KeeperSso(unittest.TestCase):
    def test_the_request_takes_no_argument_and_waits_past_the_keepers_sso_wait(self):
        r = WRAPPER["prepare"](SPEC["keeper.sso"], [])
        self.assertEqual(r.argv, ["/opt/dori-vault-keeper/bin/bun", "/opt/dori-vault-keeper/src/skills/dori-mode/setups/moodori-vpn-keep/keeper-sso.ts"])
        self.assertGreaterEqual(r.timeout, SSO_WAIT_S + 20)
        with self.assertRaises(WRAPPER["Refusal"]):
            WRAPPER["prepare"](SPEC["keeper.sso"], ["x"])

    def test_scratch_install_publishes_the_file_and_the_request_and_keeps_every_other_request(self):
        with tempfile.TemporaryDirectory() as temp:
            root, stage = Path(temp) / "root", Path(temp) / "stage"
            stage.mkdir()
            cfg = root / V2["CFG"]
            for d in (root / V2["KEEP"], root / V2["LIB"], cfg.parent):
                d.mkdir(parents=True)
            for n, p in V2["paths"](root).items():
                p.write_bytes(((HERE if n == "mis-owner-read" else KEEP_SRC) / n).read_bytes())
            existing = {"requests": {"old.read": {"kind": "read"}}, "extra": 1}
            cfg.write_text(json.dumps(existing))
            for n in (*INST["PINS"], INST["V2_NAME"]):
                (stage / n).write_bytes(((KEEP_SRC if n.endswith(".ts") else HERE) / n).read_bytes())
            for f in [root, *root.rglob("*"), *stage.iterdir()]:
                f.chmod(0o755 if f.is_dir() else 0o600)
            uid = os.geteuid()
            base = INST["v2"](stage, uid)
            target = root / V2["KEEP"] / "keeper-sso.ts"
            installed = base["paths"](root)["vault-edge.ts"]
            good = installed.read_bytes()
            installed.write_bytes(good + b"// drift")
            with self.assertRaises(ValueError):
                INST["apply"](root, stage, uid, base)
            self.assertEqual((json.loads(cfg.read_text()), target.exists()), (existing, False))
            installed.write_bytes(good)
            INST["apply"](root, stage, uid, base)
            conf = json.loads(cfg.read_text())
            self.assertEqual(conf["requests"].pop("keeper.sso"), SPEC["keeper.sso"])
            self.assertEqual(conf, existing)
            self.assertEqual((target.read_bytes(), stat.S_IMODE(target.stat().st_mode)), ((KEEP_SRC / "keeper-sso.ts").read_bytes(), 0o644))
            with self.assertRaises(ValueError):
                INST["apply"](root, stage, uid, base)
            # MIS v2.1's rollback refuses while keeper.sso needs its files; keeper.sso's own rollback goes first
            with self.assertRaisesRegex(ValueError, "^keeper.sso is still registered"):
                base["without_mis"]({**json.loads(cfg.read_text()), "requests": {**conf["requests"], "keeper.sso": {}}})
            INST["remove"](root, uid, base)
            self.assertEqual((json.loads(cfg.read_text()), target.exists()), (existing, False))
            base["without_mis"](json.loads(cfg.read_text()))

    def test_install_over_an_existing_mis_refreshes_its_rollback_stage_so_that_rollback_waits_for_keeper_sso(self):
        with tempfile.TemporaryDirectory() as temp:
            root, stage = Path(temp) / "root", Path(temp) / "stage"
            stage.mkdir()
            cfg = root / V2["CFG"]
            for d in (root / V2["KEEP"], root / V2["LIB"], cfg.parent):
                d.mkdir(parents=True)
            for n, p in V2["paths"](root).items():
                p.write_bytes(((HERE if n == "mis-owner-read" else KEEP_SRC) / n).read_bytes())
            cfg.write_text(json.dumps({"requests": {}}))
            for n in (*INST["PINS"], INST["V2_NAME"]):
                (stage / n).write_bytes(((KEEP_SRC if n.endswith(".ts") else HERE) / n).read_bytes())
            # the MIS install's own stage, its installer from before the keeper.sso guard, and its keep.ts snapshot
            guarded = (HERE / INST["V2_NAME"]).read_text()
            mis = root / "root" / "mis-status.abc"
            (mis / "before-mis-status").mkdir(parents=True)
            (mis / "before-mis-status" / "keep.ts").write_bytes(b"the #605 keeper")
            old = "".join(l for l in guarded.splitlines(keepends=True) if "keeper.sso is still registered" not in l)
            (mis / INST["V2_NAME"]).write_text(old)
            other = root / "root" / "mis-status.old"
            for f in [root, *root.rglob("*"), *stage.iterdir()]:
                f.chmod(0o755 if f.is_dir() else 0o600)
            for d in (root / "root", mis):
                d.chmod(0o700)
            uid = os.geteuid()
            base = INST["v2"](stage, uid)
            # an earlier release's stage (r2) whose own rollback refuses on these keeper files is left as it is
            r2 = root / "root" / "mis-status.r2"
            (r2 / "before-mis-status").mkdir(parents=True, mode=0o700)
            r2.chmod(0o700)
            (r2 / INST["V2_NAME"]).write_text("# an earlier MIS v2.1 installer\n")
            (r2 / INST["V2_NAME"]).chmod(0o600)
            known = patch.dict(INST["mis_stages"].__globals__, PRIOR_V2=frozenset({V2["digest"](old.encode())}),
                               OLDER_V2=frozenset({V2["digest"](b"# an earlier MIS v2.1 installer\n")}))
            # a stage installer that is neither the guarded one nor a known earlier one refuses the install, unexecuted
            (other / "before-mis-status").mkdir(parents=True, mode=0o700)
            other.chmod(0o700)
            (other / INST["V2_NAME"]).write_text("raise SystemExit('executed')\n")
            (other / INST["V2_NAME"]).chmod(0o600)
            with known, self.assertRaisesRegex(ValueError, "another release"):
                INST["apply"](root, stage, uid, base)
            self.assertEqual(((mis / INST["V2_NAME"]).read_text(), json.loads(cfg.read_text())), (old, {"requests": {}}))
            (other / INST["V2_NAME"]).unlink()
            (other / "before-mis-status").rmdir()
            other.rmdir()
            (stage / INST["BACKUP"] / "requests.json").unlink(missing_ok=True)
            if (stage / INST["BACKUP"]).exists():
                (stage / INST["BACKUP"]).rmdir()
            with known:
                INST["apply"](root, stage, uid, base)
            self.assertEqual(((mis / INST["V2_NAME"]).read_text(), (r2 / INST["V2_NAME"]).read_text()), (guarded, "# an earlier MIS v2.1 installer\n"))
            self.assertEqual((mis / "before-mis-status" / "keep.ts").read_bytes(), b"the #605 keeper")
            refreshed = runpy.run_path(str(mis / INST["V2_NAME"]))
            with self.assertRaisesRegex(ValueError, "^keeper.sso is still registered"):
                refreshed["without_mis"](json.loads(cfg.read_text()))

    def test_a_failed_write_puts_back_only_what_was_changed(self):
        with tempfile.TemporaryDirectory() as temp:
            root, stage = Path(temp) / "root", Path(temp) / "stage"
            stage.mkdir()
            cfg = root / V2["CFG"]
            for d in (root / V2["KEEP"], root / V2["LIB"], cfg.parent):
                d.mkdir(parents=True)
            for n, p in V2["paths"](root).items():
                p.write_bytes(((HERE if n == "mis-owner-read" else KEEP_SRC) / n).read_bytes())
            cfg.write_text(json.dumps({"requests": {}}))
            for n in (*INST["PINS"], INST["V2_NAME"]):
                (stage / n).write_bytes(((KEEP_SRC if n.endswith(".ts") else HERE) / n).read_bytes())
            for f in [root, *root.rglob("*"), *stage.iterdir()]:
                f.chmod(0o755 if f.is_dir() else 0o600)
            uid = os.geteuid()
            base = INST["v2"](stage, uid)
            target = root / V2["KEEP"] / "keeper-sso.ts"
            real = base["replace"]
            for failing in (cfg, target):
                def replace(p, *a, failing=failing):
                    if p == failing:
                        raise OSError(28, "No space left on device")
                    return real(p, *a)
                with patch.dict(base, replace=replace), self.assertRaises(OSError):
                    INST["apply"](root, stage, uid, base)
                self.assertEqual((json.loads(cfg.read_text()), target.exists()), ({"requests": {}}, False))
                (stage / INST["BACKUP"] / "requests.json").unlink()
                (stage / INST["BACKUP"]).rmdir()
            cfg.write_text(json.dumps({"requests": []}))
            with self.assertRaisesRegex(ValueError, "^dori-vault.json must hold a requests object$"):
                INST["apply"](root, stage, uid, base)
            with self.assertRaisesRegex(ValueError, "^dori-vault.json must hold a requests object$"):
                target.write_bytes((KEEP_SRC / "keeper-sso.ts").read_bytes())
                target.chmod(0o600)
                INST["remove"](root, uid, base)

    def test_the_installer_is_executable_and_knows_the_prior_mis_installer(self):
        self.assertTrue(os.access(HERE / "root-vault-keeper-sso.py", os.X_OK))
        self.assertEqual(INST["PRIOR_V2"], frozenset())
        self.assertEqual(len(INST["OLDER_V2"]), 12)
        self.assertFalse(INST["OLDER_V2"] & (INST["PRIOR_V2"] | {INST["V2_PIN"]}))

    def test_pins_match_the_release_files(self):
        listed = {n: h for h, n in (line.split("  ") for line in (HERE / "keeper-sso.sha256").read_text().splitlines())}
        for name, pin in INST["PINS"].items():
            self.assertEqual((V2["digest"](((KEEP_SRC if name.endswith(".ts") else HERE) / name).read_bytes()), listed[name]), (pin, pin), name)
        self.assertEqual((listed[INST["V2_NAME"]], INST["V2_PIN"]), (V2["digest"]((HERE / INST["V2_NAME"]).read_bytes()), INST["V2_PIN"]))
        self.assertEqual(listed["root-vault-keeper-sso.py"], V2["digest"]((HERE / "root-vault-keeper-sso.py").read_bytes()))


if __name__ == "__main__":
    unittest.main()
