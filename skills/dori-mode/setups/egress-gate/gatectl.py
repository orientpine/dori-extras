#!/usr/bin/env python3
"""Administrative CLI; authorization comes from the connecting Linux uid."""
import argparse
import http.client
import json
from pathlib import Path
import pwd
import socket
import sys
import time
from urllib.parse import quote, urlencode


def peer_uid(connection: socket.socket, seconds: float = 5) -> int | None:
    """The account at the other end of this very connection. Who listens on the port now may be somebody else.

    The kernel names the account once the other side has taken the connection, so this waits a moment for it."""
    server, client = (f"0100007F:{end[1]:04X}" for end in (connection.getpeername(), connection.getsockname()))
    deadline = time.monotonic() + seconds
    while True:
        with open("/proc/net/tcp", encoding="ascii") as stream:
            for cells in map(str.split, stream):
                # An inode says that a program holds the socket; before that the account column reads 0.
                if len(cells) > 9 and cells[1] == server and cells[2] == client and cells[9] != "0":
                    return int(cells[7])
        if time.monotonic() >= deadline:
            return None
        time.sleep(0.02)


def request(port: int, gate_user: str, method: str, path: str, data=None, proof=None):
    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=180)
    headers = {"Content-Type": "application/json"}
    if proof:
        headers["X-Dori-Owner-Message"] = proof
    try:
        connection.connect()
        # Any account may open this port while the gate is down. A program in its place could show the owner a consent
        # page of its own or take the mail, so nothing is sent before the other end is known to be the gate.
        if peer_uid(connection.sock) != pwd.getpwnam(gate_user).pw_uid:
            raise SystemExit(f"port {port} is not held by {gate_user}; nothing was sent. Stop that program, then restart the gate")
        connection.request(method, path, json.dumps(data).encode() if data is not None else b"", headers)
        response = connection.getresponse()
        body = response.read()
        if not 200 <= response.status < 300:
            raise SystemExit(f"gate returned HTTP {response.status}: {body.decode()}")
        return json.loads(body)
    finally:
        connection.close()


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=3129)
    parser.add_argument("--gate-user", default="dori-gate", help="the account the gate runs as")
    sub = parser.add_subparsers(dest="command", required=True)
    for name in ("status", "tokeninfo"):
        sub.add_parser(name)
    start = sub.add_parser("auth-url")
    start.add_argument("--grant", help="a named grant from the config (night-job tokens); default: the reverse API's")
    finish = sub.add_parser("auth-finish")
    finish.add_argument("redirect", nargs="?", help="leave out to paste it: other accounts can read a command line")
    finish.add_argument("--grant", help="must match the grant auth-url was started for")
    changes = sub.add_parser("changes")
    changes.add_argument("--since", default="24h")
    mail = sub.add_parser("mail", help="ask for a mail; it goes only when the owner presses the card")
    mail.add_argument("--to", action="append", required=True)
    mail.add_argument("--cc", action="append", default=[])
    mail.add_argument("--bcc", action="append", default=[])
    mail.add_argument("--subject", required=True)
    mail.add_argument("--text-file", required=True, help="the body as UTF-8 text; - reads standard input")
    mail.add_argument("--owner-message")
    restore = sub.add_parser("restore")
    restore.add_argument("id")
    restore.add_argument("--owner-message")
    args = parser.parse_args()
    if args.command == "changes":
        result = request(args.port, args.gate_user, "GET", "/_gate/changes?" + urlencode({"since": args.since}))
    elif args.command == "mail":
        source = sys.stdin.buffer.read() if args.text_file == "-" else Path(args.text_file).read_bytes()
        text = source.decode("utf-8").replace("\r\n", "\n")
        result = request(args.port, args.gate_user, "POST", "/_gate/mail", dict(to=args.to, cc=args.cc, bcc=args.bcc,
                                                               subject=args.subject, text=text), args.owner_message)
    elif args.command == "restore":
        result = request(args.port, args.gate_user, "POST", "/_gate/restore/" + quote(args.id, safe=""),
                         proof=args.owner_message)
    elif args.command.startswith("auth-"):
        data = {}
        if args.command == "auth-finish":
            if args.redirect is None:
                print("동의가 끝난 화면의 주소를 붙여 넣고 Enter를 누르세요.", file=sys.stderr, flush=True)
            data["redirect"] = args.redirect or sys.stdin.readline().strip()
        if args.grant:
            data["grant"] = args.grant
        result = request(args.port, args.gate_user, "POST", "/_admin/" + args.command, data)
    else:
        result = request(args.port, args.gate_user, "GET", "/_admin/" + args.command)
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
