import hashlib
import importlib.machinery
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
market = importlib.machinery.SourceFileLoader("market", str(HERE/"market-fetch")).load_module()


class MarketTests(unittest.TestCase):
    def test_supported_routes(self):
        for stem, start in market.ECOS.items():
            host, route, fields = market.route("ecos", stem+"/"+start)
            self.assertEqual(host, "ecos.bok.or.kr")
            self.assertIn("/StatisticSearch/{key}/", route)
            self.assertEqual(fields, ("TIME", "DATA_VALUE"))
        for endpoint in market.KRX:
            self.assertEqual(market.route("krx", endpoint+"/20261120")[:2],
                             ("data-dbg.krx.co.kr", "/svc/apis/"+endpoint+"?basDd=20261120"))
        for arg in ("../20261120", "https://localhost/20261120", "idx/kospi_dd_trd/20260230",
                    "idx/kospi_dd_trd/20261120?extra=1", "idx/new/20261120"):
            with self.assertRaises(ValueError):
                market.route("krx", arg)

    def test_projection_rejects_echo_in_retained_field(self):
        fields = market.KRX["idx/kospi_dd_trd"]
        for column in ("IDX_NM", "debug"):
            data = json.dumps({"OutBlock_1":[{column:"echo-marker-0001", "MKTCAP":"10"}]}).encode()
            if column == "IDX_NM":
                with self.assertRaises(ValueError):
                    market.result("krx", data, fields, "echo-marker-0001")
            else:
                self.assertEqual(json.loads(market.result("krx", data, fields, "echo-marker-0001")),
                                 {"OutBlock_1":[{"MKTCAP":"10"}]})

    def test_http_boundary(self):
        with tempfile.TemporaryDirectory() as home:
            h = Path(home)
            (h/"keys/geumdori").mkdir(parents=True)
            (h/"state").mkdir()
            source = h/"keys/geumdori/krx"
            source.write_text("VALUE=" + os.urandom(16).hex() + "\n")
            source.chmod(0o600)
            with patch.object(market,"HOME",h), patch.object(market.http.client,"HTTPSConnection") as client, \
                    patch.object(market.time,"monotonic",side_effect=[100,100,20,21]):
                conn = client.return_value
                reply = conn.getresponse.return_value
                reply.status = 302
                with patch("sys.stdout", new_callable=io.StringIO) as out:
                    self.assertEqual(market.main("krx","idx/kospi_dd_trd/20261120"), 1)
                    self.assertEqual(out.getvalue(),"http 302\n")
                reply.read.assert_not_called()
                self.assertEqual(client.call_count,1)
                reply.status = 200
                reply.read.return_value = b" "*(market.LIMIT+1)
                with self.assertRaises(ValueError), patch.object(market.time,"sleep") as pause:
                    market.main("krx","idx/kospi_dd_trd/20261120")
                    # Prior failed HTTP call consumed its slot too.
                pause.assert_called_once_with(1)
                reply.read.assert_called_once_with(market.LIMIT+1)


class PrefixTests(unittest.TestCase):
    @unittest.skipIf(os.geteuid() == 0, "prefix runs as an ordinary lane")
    def test_transaction(self):
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp)
            lib = p/"usr/local/libexec/dori-vault"
            cfg = p/"etc/dori-vault/dori-vault.json"
            market_src = p/"home/oriclaw/Documents/geumdori-pension/.runtime-secrets"
            mood = p/"home/moodori/.dori"
            vault = p/"var/lib/dori-vault"
            for d in (lib,cfg.parent,market_src,mood,vault/"keys/geumdori",vault/"keys/moodori",
                      vault/"state",p/"usr/local/bin"):
                d.mkdir(parents=True)
            for d in p.rglob("*"):
                d.chmod(0o755)
            for d in (vault,vault/"keys",vault/"keys/geumdori",vault/"keys/moodori",vault/"state"):
                d.chmod(0o700)
            for src,dst in [(HERE/"vault-request",p/"usr/local/bin/vault-request"),
                            (HERE/"check-card-discord",lib/"check-card-discord")]:
                shutil.copyfile(src,dst); dst.chmod(0o755)
            before = (HERE/"bootstrap-policy.fixture").read_bytes()
            cfg.write_bytes(before); cfg.chmod(0o644)
            shutil.copyfile(HERE/"qa-runuser.fixture",p/"qa-runuser")
            (p/"qa-runuser").chmod(0o700)
            schema = ("secret",)
            fixture = dict.fromkeys(schema, os.urandom(16).hex())
            for dst, raw in [(market_src/n, os.urandom(16).hex()) for n in ("ecos","krx")] + [
                    (mood/"vpn-keep.json", json.dumps({"motpFile":"~/.dori/fixture.json"})),
                    (mood/"fixture.json", json.dumps(fixture))]:
                dst.write_text(raw); dst.chmod(0o600)
            def invoke(*args):
                cmd = ["bash",str(HERE/"root-vault-keys-1.sh"),*args,"--prefix",str(p)]
                proc = subprocess.run(cmd, capture_output=True,text=True)
                print("argv",cmd,"rc",proc.returncode,flush=True)
                print(proc.stdout, end="")
                print(proc.stderr, end="")
                return proc.returncode
            self.assertEqual(invoke(),0)
            self.assertIn("market.fetch", json.loads(cfg.read_bytes())["requests"])
            for n in ("ecos","krx"):
                dst = vault/"keys/geumdori"/n
                self.assertEqual(dst.read_bytes(), b"VALUE="+(market_src/n).read_bytes()+b"\n")
                self.assertEqual(dst.stat().st_mode & 0o777,0o600)
            self.assertEqual(invoke(),1)
            self.assertEqual(invoke("--rollback"),0)
            self.assertEqual(cfg.read_bytes(),before)
            (p/"fail-readiness").touch()
            self.assertEqual(invoke(),1)
            self.assertEqual(cfg.read_bytes(),before)
            self.assertFalse((lib/"market-fetch").exists())
            (p/"fail-readiness").unlink()
            lib.chmod(0o555)
            try:
                self.assertEqual(invoke(),1)
                self.assertFalse((p/"var/lib/dori-vault-keys-1").exists())
                self.assertFalse(any((vault/"keys/geumdori").iterdir()))
                self.assertFalse(any((vault/"keys/moodori").iterdir()))
                self.assertEqual(cfg.read_bytes(),before)
            finally:
                lib.chmod(0o755)

if __name__ == "__main__":
    unittest.main()
