"""Render the optional socket pair from the same config snapshot install.sh installs."""
import json
import pwd
import re
import sys
from pathlib import Path


def render(dest, templates):
    proof = json.loads((dest / "config.json").read_bytes()).get("owner_proof", {})
    if not proof.get("ask_clients"):
        return
    values = {"ASK_SOCKET": proof["ask_socket"]}
    for key in ("intake_user", "intake_home", "tools_dir", "bun_dir", "dori_home", "dori_tools_state", "dori_upstream_cli"):
        values[key.upper()] = proof["ask_worker"][key]
    # The hc core the lead's terminal is in; a unit does not inherit it. Left out: the default core.
    core = proof["ask_worker"].get("hc_session")
    if "hc_session" in proof["ask_worker"] and not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}", core):
        raise ValueError("expected an hc core's name: hc_session")
    for key, value in values.items():
        if key == "INTAKE_USER":
            if not re.fullmatch(r"[a-z_][a-z0-9_-]*", value) or value == "dori-gate" or not pwd.getpwnam(value).pw_uid:
                raise ValueError("expected an unprivileged intake user")
        elif not re.fullmatch(r"/(?:[A-Za-z0-9._-]+/)*[A-Za-z0-9._-]+", value) or ".." in Path(value).parts:
            raise ValueError("expected literal absolute path: " + key)
    for unit in ("dori-gate-answer@.service", "dori-gate-answer.socket"):
        template = (templates / unit).read_text()
        if not core:
            template = template.replace("Environment=HC_SESSION=@HC_SESSION@\n", "")
        text = re.sub(r"@([A-Z_]+)@", lambda match: {**values, "HC_SESSION": core}[match[1]], template)
        if unit.endswith(".socket") and [s for s in text.splitlines() if s.startswith("ListenStream=")] != [
            "ListenStream=" + proof["ask_socket"]
        ]:
            raise ValueError("ListenStream differs from owner_proof.ask_socket")
        (dest / unit).write_text(text)


if __name__ == "__main__":
    try:
        render(*(Path(arg) for arg in sys.argv[1:]))
    except (KeyError, TypeError, ValueError, OSError):
        sys.exit("GATE_INSTALL_FAIL invalid ask_socket, ask_worker, or answer unit template")
