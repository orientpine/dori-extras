"""keeper.open and keeper.close: their vault-request entries and the scratch-root install and rollback."""
import json
import os
import runpy
import stat
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
KEEP_SRC = HERE.parents[1] / "skills/dori-mode/setups/moodori-vpn-keep"
INST = runpy.run_path(str(HERE / "root-vault-keeper-open.py"))
V2 = runpy.run_path(str(HERE / INST["V2_NAME"]))
WRAPPER = runpy.run_path(str(HERE / "vault-request"))
SPEC = json.loads((HERE / "keeper-open-request.json").read_text())
READ = "/opt/dori-vault-keeper/src/skills/dori-mode/setups/moodori-vpn-keep/keeper-open.ts"
LINK = "https://discord.com/channels/111111111111111111/222222222222222222/1580551105988005970"


class KeeperOpen(unittest.TestCase):
    def test_open_takes_minutes_and_the_owner_message_link_and_close_takes_nothing(self):
        self.assertEqual(WRAPPER["prepare"](SPEC["keeper.open"], ["60", LINK]).argv[1:], [READ, "open", "60", LINK])
        self.assertEqual(WRAPPER["prepare"](SPEC["keeper.close"], []).argv[1:], [READ, "close"])
        three = " ".join([LINK] * 3)
        self.assertEqual(WRAPPER["prepare"](SPEC["keeper.open"], ["5", three]).argv[1:], [READ, "open", "5", three])
        for words in (["0", LINK], ["100", LINK], ["60"], ["60", LINK + "?x"], ["60", "https://discord.com/channels/1/2/3"], ["60", "-x"], ["60", " ".join([LINK] * 4)],
                      ["60", LINK + "  " + LINK], ["60", LINK + " "]):
            with self.assertRaises(WRAPPER["Refusal"]):
                WRAPPER["prepare"](SPEC["keeper.open"], words)
        with self.assertRaises(WRAPPER["Refusal"]):
            WRAPPER["prepare"](SPEC["keeper.close"], ["x"])

    def test_scratch_install_registers_both_requests_and_rollback_takes_them_out(self):
        with tempfile.TemporaryDirectory() as temp:
            root, stage = Path(temp) / "root", Path(temp) / "stage"
            stage.mkdir()
            cfg = root / V2["CFG"]
            for d in (root / V2["KEEP"], root / V2["LIB"], cfg.parent):
                d.mkdir(parents=True)
            for n, p in V2["paths"](root).items():
                p.write_bytes(((HERE if n == "mis-owner-read" else KEEP_SRC) / n).read_bytes())
            existing = {"requests": {"old.read": {"kind": "read"}, "keeper.sso": {"kind": "read"}}, "extra": 1}
            cfg.write_text(json.dumps(existing))
            for n in (*INST["PINS"], INST["V2_NAME"]):
                (stage / n).write_bytes(((KEEP_SRC if n.endswith(".ts") else HERE) / n).read_bytes())
            for f in [root, *root.rglob("*"), *stage.iterdir()]:
                f.chmod(0o755 if f.is_dir() else 0o600)
            uid = os.geteuid()
            base = INST["v2"](stage, uid)
            target = root / V2["KEEP"] / "keeper-open.ts"
            installed = base["paths"](root)["vault-edge.ts"]
            good = installed.read_bytes()
            installed.write_bytes(good + b"// drift")
            with self.assertRaises(ValueError):
                INST["apply"](root, stage, uid, base)
            self.assertEqual((json.loads(cfg.read_text()), target.exists()), (existing, False))
            installed.write_bytes(good)
            INST["apply"](root, stage, uid, base)
            conf = json.loads(cfg.read_text())
            self.assertEqual({n: conf["requests"].pop(n) for n in INST["NAMES"]}, SPEC)
            self.assertEqual(conf, existing)
            self.assertEqual((target.read_bytes(), stat.S_IMODE(target.stat().st_mode)), ((KEEP_SRC / "keeper-open.ts").read_bytes(), 0o644))
            with self.assertRaises(ValueError):
                INST["apply"](root, stage, uid, base)
            with self.assertRaisesRegex(ValueError, "^keeper.open is still registered"):
                conf = json.loads(cfg.read_text())
                base["without_mis"]({**conf, "requests": {k: v for k, v in conf["requests"].items() if k != "keeper.sso"}})
            INST["remove"](root, uid, base)
            self.assertEqual((json.loads(cfg.read_text()), target.exists()), (existing, False))

    def test_the_installer_is_executable_and_its_pins_match_the_release_files(self):
        self.assertTrue(os.access(HERE / "root-vault-keeper-open.py", os.X_OK))
        listed = {n: h for h, n in (line.split("  ") for line in (HERE / "keeper-open.sha256").read_text().splitlines())}
        for name, pin in INST["PINS"].items():
            self.assertEqual((V2["digest"](((KEEP_SRC if name.endswith(".ts") else HERE) / name).read_bytes()), listed[name]), (pin, pin), name)
        self.assertEqual((listed[INST["V2_NAME"]], INST["V2_SHA256"]), (V2["digest"]((HERE / INST["V2_NAME"]).read_bytes()), INST["V2_SHA256"]))
        self.assertEqual(listed["root-vault-keeper-open.py"], V2["digest"]((HERE / "root-vault-keeper-open.py").read_bytes()))


if __name__ == "__main__":
    unittest.main()
