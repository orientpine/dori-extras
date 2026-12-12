import os
from pathlib import Path
import subprocess
import tempfile
import unittest


class ObserverTest(unittest.TestCase):
    def test_transport_boundary(self):
        with tempfile.TemporaryDirectory() as temp:
            folder = Path(temp)
            fake = folder / "ssh"
            fake.write_text(
                '#!/bin/bash\nprintf "%s\\n" "$@" > "$TRACE"\n'
                'printf "%b" "$REPLY"\nprintf "not for caller\\n" >&2\nexit "$RC"\n'
            )
            fake.chmod(0o700)
            reader = folder / "reader.sh"
            source = Path(__file__).with_name("vpn-tunnel-status.sh").read_text()
            self.assertEqual(source.count("/usr/bin/ssh "), 1)
            reader.write_text(source.replace("/usr/bin/ssh ", f'"{fake}" '))
            trace = folder / "trace"
            env = dict(os.environ, TRACE=str(trace), REPLY="", RC="0")

            def invoke(*args):
                return subprocess.run(["bash", str(reader), *args], env=env, capture_output=True)

            self.assertEqual(invoke("--dry-run").returncode, 0)
            self.assertEqual(invoke("status", "extra").returncode, 2)
            self.assertFalse(trace.exists())
            for body, rc, expected, code in [
                ("UP\\r\\n", 0, "UP", 0), ("DOWN\\n", 0, "DOWN", 1),
                ("UP\\n", 255, "UNKNOWN", 2), ("UNKNOWN", 0, "UNKNOWN", 2),
                ("UP\\nextra", 0, "UNKNOWN", 2), ("U\\0P", 0, "UNKNOWN", 2),
                ("", 0, "UNKNOWN", 2), ("x" * 256, 0, "UNKNOWN", 2),
            ]:
                with self.subTest(body=body, rc=rc):
                    env.update(REPLY=body, RC=str(rc))
                    p = invoke("status")
                    self.assertEqual((p.returncode, p.stdout, p.stderr),
                                     (code, f"tunnel={expected}\n".encode(), b""))
            self.assertEqual(trace.read_text().splitlines(), [
                "-nT", "-F", "/etc/dori-vault/vpn-observe.ssh",
                "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes",
                "-o", "ClearAllForwardings=yes", "-o", "ForwardAgent=no",
                "-o", "ControlMaster=no", "-o", "ControlPath=none",
                "-o", "IdentityAgent=none", "-o", "IdentitiesOnly=yes",
                "vpn-observe", "status",
            ])
