"""Wire-level tests: local fake upstreams only; no Google/Discord connections."""
from __future__ import annotations

import asyncio
import base64
import contextlib
import datetime as dt
import email.header
import email.parser
import email.policy
import hashlib
import importlib.util
import io
import json
import subprocess
import os
import pwd
from pathlib import Path
import re
import shutil
import socket
import ssl
import sys
import tempfile
import threading
import time
import unittest
from types import SimpleNamespace
from urllib.parse import parse_qs, quote, urlencode, urlsplit
from unittest.mock import AsyncMock, patch

# The synthetic owner number 010-2345-6789 in any form it could be written (010-2345-6789, 01023456789,
# +82 10-2345-6789, +821023456789, 82 10 2345 6789). Records also hold time-based digits (ids, ts, snowflakes), so a
# check for a bare "2345" fails by chance; this looks for the number itself.
OWNER_PHONE = re.compile(r"(?:\+?82[\s-]*|0)?10[\s-]*2345[\s-]*6789")
TODO = "pb-0123456789ab-1"  # a dashboard todo id: its proposal id and the todo's place in it


def load(name):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(name + ".py"))
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


gate = load("gate")



def snowflake(ago: dt.timedelta) -> str:
    """A Discord message id made at that moment (its top bits are milliseconds since 2015)."""
    moment = dt.datetime.now(dt.timezone.utc) - ago
    return str((int(moment.timestamp() * 1000) - 1420070400000) << 22)


CARD = snowflake(dt.timedelta(minutes=50))  # Q13's card, posted 50 minutes before the tests run


def client_hello(name: str | None, records: int = 1) -> bytes:
    """A TLS ClientHello (server_name only when name is given), its handshake cut over that many TLS records."""
    extensions = b""
    if name is not None:
        entry = b"\x00" + len(name).to_bytes(2, "big") + name.encode()
        names = len(entry).to_bytes(2, "big") + entry
        extensions += b"\x00\x00" + len(names).to_bytes(2, "big") + names
    extensions += b"\x00\x0b\x00\x02\x01\x00"  # ec_point_formats
    body = (b"\x03\x03" + bytes(32) + b"\x00" + b"\x00\x02\x13\x01" + b"\x01\x00"
            + len(extensions).to_bytes(2, "big") + extensions)
    handshake = b"\x01" + len(body).to_bytes(3, "big") + body
    size = -(-len(handshake) // records)
    pieces = [handshake[at:at + size] for at in range(0, len(handshake), size)]
    return b"".join(b"\x16\x03\x01" + len(piece).to_bytes(2, "big") + piece for piece in pieces)


def padded_hello(name: str, pad: int) -> bytes:
    """A ClientHello for name grown past one TLS record with a padding extension (RFC 7685) and split into records."""
    entry = b"\x00" + len(name).to_bytes(2, "big") + name.encode()
    names = len(entry).to_bytes(2, "big") + entry
    extensions = (b"\x00\x00" + len(names).to_bytes(2, "big") + names + b"\x00\x0b\x00\x02\x01\x00"
                  + b"\x00\x15" + pad.to_bytes(2, "big") + bytes(pad))
    body = (b"\x03\x03" + bytes(32) + b"\x00" + b"\x00\x02\x13\x01" + b"\x01\x00"
            + len(extensions).to_bytes(2, "big") + extensions)
    handshake = b"\x01" + len(body).to_bytes(3, "big") + body
    return b"".join(b"\x16\x03\x01" + len(handshake[at:at + 16384]).to_bytes(2, "big") + handshake[at:at + 16384]
                    for at in range(0, len(handshake), 16384))


def server_hello(hrr: bool = False) -> bytes:
    """A framed ServerHello, with the RFC 8446 retry random when requested."""
    random = (bytes.fromhex("cf21ad74e59a6111be1d8c021e65b891c2a211167abb8c5e079e09e2c8a8339c")
              if hrr else bytes(32))
    body = b"\x03\x03" + random + b"\x00\x13\x01\x00\x00\x06\x00\x2b\x00\x02\x03\x04"
    message = b"\x02" + len(body).to_bytes(3, "big") + body
    return b"\x16\x03\x03" + len(message).to_bytes(2, "big") + message


def tls_records(data: bytes) -> list[bytes]:
    """Split a completed wire capture without interpreting encrypted payloads."""
    records = []
    while data:
        if len(data) < 5:
            raise AssertionError("incomplete TLS record header")
        size = 5 + int.from_bytes(data[3:5], "big")
        if len(data) < size:
            raise AssertionError("incomplete TLS record body")
        records.append(data[:size])
        data = data[size:]
    return records


# What an install copies to a host. Other owners run these files, so no value of one install may stand in them.
SHIPPED = ("gate.py", "gatectl.py", "gate-answer-handoff.mjs", "omo-web-window.js", "render-answer-units.py", "install.sh",
           "config.example.json", "nft/*", "systemd/**/*")
OWN_VALUES = {
    "Discord id": re.compile(r"(?<![0-9A-Za-z])[0-9]{17,20}(?![0-9A-Za-z])"),
    "home path": re.compile(r"/home/[a-z_][a-z0-9_-]*"),
    "private address": re.compile(r"(?<![0-9.])(?:10\.[0-9]+|192\.168|172\.(?:1[6-9]|2[0-9]|3[01])|100\.(?:6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7]))"
                                  r"\.[0-9]+\.[0-9]+"),
    "mail address": re.compile(r"[A-Za-z0-9._+-]+@(?!(?:[a-z0-9-]+\.)*example\.(?:com|net|org)\b)[A-Za-z0-9-]+\.(?!service|socket|timer)[A-Za-z.]{2,}"),
}


def private_terms():
    """Names one owner wants kept out, a line each, from a file outside this public repository; none when it is not set."""
    listed = os.environ.get("PUBLIC_GATE_DENYLIST")
    lines = Path(listed).read_text().splitlines() if listed else []
    return [line.strip().lower() for line in lines if line.strip() and not line.startswith("#")]


class ShippedFileTests(unittest.TestCase):
    def test_files_an_install_copies_hold_no_value_of_one_owner(self):
        here = Path(__file__).parent
        matched = {pattern: [path for path in here.glob(pattern) if path.is_file()] for pattern in SHIPPED}
        self.assertEqual([pattern for pattern, paths in matched.items() if not paths], [])
        files = sorted({path for paths in matched.values() for path in paths})
        example = json.loads((here / "config.example.json").read_text())
        self.assertEqual((example["clients"], example["admins"]), ([], []))  # a UID there would serve a stranger
        found = [f"{path.relative_to(here)}:{number}: {rule}" for path in files
                 for number, line in enumerate(path.read_text().splitlines(), 1)
                 for rule, found in ((rule, pattern.search(line)) for rule, pattern in OWN_VALUES.items()) if found]
        terms = private_terms()
        found += [f"{path.relative_to(here)}:{number}: a listed private name" for path in files if terms
                  for number, line in enumerate(path.read_text().lower().splitlines(), 1) if any(term in line for term in terms)]
        self.assertEqual(found, [])

    def test_the_check_sees_each_kind_of_value(self):
        for rule, text in (("Discord id", '"owner_id": "' + "1" * 18 + '"'), ("home path", "/home/" + "someone/x"),
                           ("private address", "192.168." + "1.2"), ("mail address", "someone@" + "mail.test")):
            with self.subTest(rule=rule):
                self.assertTrue(OWN_VALUES[rule].search(text))
        with tempfile.NamedTemporaryFile("w", suffix=".txt") as listed:
            listed.write("# a note\n\nSomeone\n")
            listed.flush()
            with patch.dict(os.environ, PUBLIC_GATE_DENYLIST=listed.name):
                self.assertEqual(private_terms(), ["someone"])
        with patch.dict(os.environ):
            os.environ.pop("PUBLIC_GATE_DENYLIST", None)
            self.assertEqual(private_terms(), [])


class SlowAnswer:
    """A service's long answer that waits for its reader to be told to go on."""

    status = 200
    getheader = staticmethod(lambda name, default=None: default)
    getheaders = staticmethod(lambda: [(f"X-H{n}", "v") for n in range(20)])

    def __init__(self):
        self.reading, self.hung_up, self.left = threading.Event(), threading.Event(), 20

    def read(self, size):
        self.reading.set()
        self.hung_up.wait(5)
        self.left -= 1
        return b"x" * size if self.left > 0 else b""


async def hang_up(service, port, path, answer):
    """A caller that asks and leaves while the service is still answering; back once the gate is done with it."""
    _, writer = await asyncio.open_connection("127.0.0.1", port)
    writer.write(f"GET {path} HTTP/1.1\r\nHost: x\r\nAuthorization: Bot x\r\n\r\n".encode())
    await asyncio.to_thread(answer.reading.wait, 5)
    writer.close()
    await writer.wait_closed()
    answer.hung_up.set()
    await asyncio.wait_for(asyncio.gather(*service.connections, return_exceptions=True), 5)


class GateTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="dori-gate-test-")
        self.addCleanup(self.temporary.cleanup)
        self.state = Path(self.temporary.name)
        self.seen = []
        self.cards = {}
        self.card_files = {}  # message id -> the files Discord says it holds
        self.card_channels = {}
        self.reactions = {}
        self.threads = {"555"}
        self.created_threads = []
        self.thread_names = []
        self.thread_meta = {}
        self.thread_patches = []
        self.thread_history = {}
        self.on_card_post = None  # awaited when a card message is posted, before the fake answers
        self.author = "1"
        self.webhook = None
        self.proof_time = gate.utc()
        self.card_answers = {}  # message id -> a question card as Discord returns it (answer_card)
        self.callback_status = 200  # what the fake Discord answers an interaction callback
        self.calendar_role = "owner"
        self.calendar_public = False
        self.file_owned = True
        self.file_public = False
        self.shared_drive = False
        self.foreign_files = set()  # Drive ids the fake answers as not the owner's
        self.file_mime = "application/vnd.google-apps.document"
        self.file_published = False
        self.file_parents = []
        self.move_lands = True  # a Drive move PATCH changes file_parents
        self.write_delay = 0  # seconds the fake Google takes before it answers a write
        self.event = {"id": "e", "summary": "Before", "organizer": {"self": True},
                      "attendees": [{"email": "owner@example.com"}], "etag": "old", "iCalUID": "old"}
        self.response_status = 200
        self.order = {"number": 17, "created_at": gate.utc(), "via": "owner-device", "device": "nPHONE11CNTRL",
                      "created_by": "Owner@Example.com", "body_sha256": "a" * 64, "status": "받음", "uses": 0}
        self.order_reply = None
        self.use_reply = None
        self.todo = {"todo_id": TODO, "proposal_id": TODO[:-2], "project": "연구", "status": "열림",
                     "approved_at": gate.utc(), "auto_applied": False, "card": {"channel_id": "30", "message_id": "3001"},
                     "title_sha256": "b" * 64, "uses": 0, "first_used_at": ""}
        self.todo_reply = None
        self.todo_use_reply = None
        self.reactions[("3001", quote("✅"))] = [{"id": "7", "bot": True}, {"id": "1", "bot": False}]
        self.scope = "openid"
        self.owner_text = "이거 정리해 줘 <https://example.net/page>"
        self.search_queries = []
        self.ddg_requests = []
        self.ddg_page = (
            '<div class="result results_links web-result"><h2 class="result__title">'
            '<a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fother.example%2Ffound&amp;rut=abc">'
            '<b>Found</b> page</a></h2><a class="result__snippet" href="x">a <b>snippet</b> &amp; more</a></div>'
            '<div class="result results_links web-result"><h2 class="result__title">'
            '<a rel="nofollow" class="result__a" href="https://arxiv.org/abs/2401.00001">Direct paper</a></h2>'
            '<a class="result__snippet" href="https://arxiv.org/abs/2401.00001">direct snippet</a></div>'
            '<div class="result result--ad"><h2 class="result__title"><a rel="nofollow" class="result__a" '
            'href="https://ads.example/buy">Ad</a></h2>'
            '<a class="result__snippet" href="y">buy</a></div>')
        self.pages = {}
        self.web_seen = []
        self.dns = {"example.net": "93.184.216.34", "arxiv.org": "93.184.216.35", "other.example": "93.184.216.36",
                    "internal.example": "10.0.0.1"}
        self.web_fake = await asyncio.start_server(self.web_request, "127.0.0.1", 0)
        self.addAsyncCleanup(self.web_fake.wait_closed)
        self.addCleanup(self.web_fake.close)
        web_port = self.web_fake.sockets[0].getsockname()[1]
        loop = asyncio.get_running_loop()
        original_getaddrinfo = loop.getaddrinfo

        async def resolve(host, port, *args, **kwargs):
            if host in self.dns:
                return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (self.dns[host], port))]
            return await original_getaddrinfo(host, port, *args, **kwargs)
        resolver = patch.object(loop, "getaddrinfo", side_effect=resolve)
        resolver.start()
        self.addCleanup(resolver.stop)
        (self.state / "search-key").write_text("search-secret\n")
        self.fake = await asyncio.start_server(self.fake_request, "127.0.0.1", 0)
        self.addAsyncCleanup(self.close_fake)
        self.base = "http://127.0.0.1:" + str(self.fake.sockets[0].getsockname()[1])
        (self.state / "bot").write_text("MTIz.fake.fake")
        (self.state / "bot").chmod(0o600)
        (self.state / "dashboard").write_text("dashboard-secret\n")
        (self.state / "client_secret.json").write_text(json.dumps({"installed": {
            "client_id": "client", "client_secret": "secret", "token_uri": self.base + "/token",
            "auth_uri": self.base + "/authorize"}}))
        (self.state / "google-token.json").write_text('{"refresh_token":"refresh-secret"}')
        self.config = {
            "state": str(self.state), "listen": dict(connect=0, google=0, discord=0),
            "clients": [os.getuid()], "admins": [], "owner_id": "1", "owner_guild": "10",
            "owner_emails": ["owner@example.com"],
            "owner_proof": {"token_file": str(self.state / "bot"), "max_age_hours": 24, "gateway_url": "",
                            "tap_wait_seconds": 0.2, "card_wait_read_seconds": 0.2},
            "owner_order": {"api_base": self.base, "token_file": str(self.state / "dashboard"),
                            "owner_logins": ["owner@example.com"], "max_age_hours": 24},
            "owner_todo": {"api_base": self.base, "token_file": str(self.state / "dashboard"), "max_age_hours": 24},
            "google_scopes": ["openid", "https://www.googleapis.com/auth/gmail.readonly"],
            "connect_allow": ["example.com", {"host": "*.example.org", "ports": [443]}],
            "upstreams": {host: self.base for host in gate.GOOGLE_HOSTS | set(gate.MCP_READS)},
            "discord_api_base": self.base + "/api/v10", "tokeninfo_url": self.base + "/tokeninfo",
            "web": {"public_sites": ["arxiv.org"], "max_opens_per_task": 6, "max_searches_per_task": 3,
                    "max_bytes": 4096, "owner_names": ["Owner Person"],
                    "search": {"provider": "brave", "key_file": str(self.state / "search-key"),
                               "endpoint": self.base + "/brave/res/v1/web/search"},
                    "dial": {ip: ["127.0.0.1", web_port] for ip in self.dns.values()}},
        }
        self.config["listen"]["web"] = 0
        self.service = gate.Gate(self.config)
        await self.service.start()
        self.addAsyncCleanup(self.service.close)
        self.ports = {name: server.sockets[0].getsockname()[1] for name, server in self.service.servers.items()}

    token_reply = None  # (status, body) the fake Google answers a token request with instead of a token

    async def close_fake(self):
        self.fake.close()
        await self.fake.wait_closed()

    async def fake_request(self, reader, writer):
        try:
            method, target, headers, body = await gate.read_request(reader)
            self.seen.append((method, target, headers, body))
            path = urlsplit(target).path
            data = {}
            status = 200
            if path == "/token" and getattr(self, "token_reply", None):  # NodeGateTests borrows this fake
                await gate.reply(writer, *self.token_reply)
                return
            if path == "/token":
                data = {"access_token": "access-secret", "expires_in": 3600,
                        "refresh_token": "refresh-new", "scope": self.scope}
            elif path.startswith("/api/orders/"):
                asked = "/api/orders/" + str(self.order.get("asked_as", self.order["number"]))
                if headers.get("x-pb-gate-token") != "dashboard-secret":
                    status = 403
                elif method == "POST" and path == asked + "/use":
                    if self.use_reply is not None:
                        await gate.reply(writer, *self.use_reply)
                        return
                    self.order = {**self.order, "uses": self.order["uses"] + 1}
                    data = self.order
                elif self.order_reply is not None:
                    await gate.reply(writer, *self.order_reply)
                    return
                elif method == "GET" and path == asked:
                    data = self.order
                else:
                    status = 404
            elif path.startswith("/api/todos/"):
                asked = "/api/todos/" + self.todo.get("asked_as", self.todo["todo_id"])
                if headers.get("x-pb-gate-token") != "dashboard-secret":
                    status = 403
                elif method == "POST" and path == asked + "/use":
                    if self.todo_use_reply is not None:
                        await gate.reply(writer, *self.todo_use_reply)
                        return
                    self.todo = {**self.todo, "uses": self.todo["uses"] + 1}
                    data = self.todo
                elif self.todo_reply is not None:
                    await gate.reply(writer, *self.todo_reply)
                    return
                elif method == "GET" and path == asked:
                    data = self.todo
                else:
                    status = 404
            elif path == "/ddg/html/":
                self.ddg_requests.append((method, headers, body))
                await gate.reply(writer, 200, self.ddg_page.encode(), {"content-type": "text/html; charset=utf-8"})
                return
            elif path.startswith("/brave/"):
                if headers.get("x-subscription-token") != "search-secret":
                    status = 401
                else:
                    self.search_queries.append(parse_qs(urlsplit(target).query)["q"][0])
                    data = {"web": {"results": [{"title": "<strong>Found</strong> page", "url": "https://other.example/found",
                                                  "description": "a <strong>snippet</strong>"}]}}
            elif path == "/v1/people/me/connections":
                data = {"connections": [{"names": [{"displayName": "홍길동"}],
                                         "emailAddresses": [{"value": "friend@example.org"}],
                                         "phoneNumbers": [{"value": "+82 10-2345-6789"}]},
                                        {"names": [{"displayName": "Ada Lovelace"}]}]}
            elif path == "/v1/otherContacts":
                data = {"otherContacts": [{"emailAddresses": [{"value": "someone@example.com"}]}]}
            elif path.startswith("/kat/call-history/"):
                group = parse_qs(urlsplit(target).query).get("groupId")
                self.kat_requests.append((path, group, headers.get("x-api-key")))
                found = self.kat_calls.get(path.rsplit("/", 1)[1]) if headers.get("x-api-key") == "kat-secret" else None
                if group != ["7"]:  # KAT requires the key's own group as an integer (live: 400 GL002 without it)
                    status, data = 400, {"status": 400, "code": "GL002", "message": "정수여야 합니다."}
                elif found is None:
                    status, data = 404, {"status": 404, "code": "CH404", "message": "no such call"}
                else:
                    data = {"code": "0", "message": "Success", "result": found}
            elif path == "/tokeninfo":
                data = {"scope": self.scope, "email": "owner@example.com", "expires_in": 3000,
                        "access_token": "must-not-return"}
            elif path.startswith("/api/v10/"):
                route = path[len("/api/v10"):]
                parts = route.split("/")
                if route.startswith("/interactions/"):
                    status = self.callback_status
                elif route == "/users/@me" and method == "GET":
                    data = {"id": getattr(self, "bot_id", "7"), "bot": True}
                elif route.endswith("/threads") and method == "POST" and "messages" in parts and parts[4] in self.thread_meta:
                    status, data = 400, {"code": 160004, "message": "A thread has already been created for this message"}
                elif route.endswith("/threads") and method == "POST":
                    self.created_threads.append(route)
                    self.thread_names.append(json.loads(body)["name"])
                    data = {"id": parts[4] if "messages" in parts else str(776 + len(self.created_threads))}
                    self.thread_meta[data["id"]] = {"id": data["id"], "type": 11, "parent_id": parts[2],
                                                    "name": json.loads(body)["name"]}
                elif route == "/guilds/10/threads/active":
                    data = {"threads": list(self.thread_meta.values())}
                elif route.endswith("/messages") and method == "GET" and parts[2] in self.thread_history:
                    data = self.thread_history[parts[2]]
                elif route.endswith("/messages") and method == "GET":
                    data = [{"id": m, "content": c, "author": {"bot": True}}
                            for m, c in sorted(self.cards.items(), reverse=True) if self.card_channels.get(m) == parts[2]]
                elif (parts[1] == "channels" and len(parts) == 3 and parts[2] in self.thread_meta and method == "PATCH"
                      and getattr(self, "patch_failures", None)):
                    status, data = self.patch_failures.pop(0), {"message": "You are being rate limited.", "retry_after": 5}
                elif (parts[1] == "channels" and len(parts) == 3 and parts[2] in self.thread_meta and method == "PATCH"
                      and "name" in json.loads(body) and json.loads(body).get("archived") is not False
                      and (self.thread_meta[parts[2]].get("thread_metadata") or {}).get("archived")):
                    status, data = 400, {"code": 50083, "message": "Thread is archived"}  # Discord: unarchive to rename
                elif parts[1] == "channels" and len(parts) == 3 and parts[2] in self.thread_meta:
                    if method == "PATCH":
                        self.thread_patches.append((parts[2], json.loads(body)))
                        self.thread_meta[parts[2]].update(json.loads(body))
                    data = self.thread_meta[parts[2]]
                elif len(parts) >= 5 and parts[1] == "channels" and parts[3] == "messages":
                    message = parts[4]
                    if len(parts) >= 7 and parts[5] == "reactions":
                        if method == "GET":
                            data = self.reactions.get((message, parts[6]), [])
                        else:
                            data = {}
                    elif method == "GET":
                        if message == "100":
                            data = {"id": message, "author": {"id": self.author}, "timestamp": self.proof_time,
                                    "content": self.owner_text}
                            if self.webhook:
                                data["webhook_id"] = self.webhook
                        elif message in self.card_answers:
                            data = self.card_answers[message]
                        elif message in self.cards:
                            data = {"id": message, "content": self.cards[message],
                                    "attachments": self.card_files.get(message, [])}
                        else:
                            status = 404
                    elif method == "PATCH":
                        self.cards[message] = json.loads(body).get("content", "")
                elif route.endswith("/messages") and method == "POST":
                    if self.on_card_post:
                        await self.on_card_post()
                    if parts[2] in self.thread_meta and "thread_metadata" in self.thread_meta[parts[2]]:
                        self.thread_meta[parts[2]]["thread_metadata"]["archived"] = False  # Discord reopens
                    message = str(1000 + len(self.cards))
                    if headers.get("content-type", "").startswith("multipart/form-data"):
                        form = email.parser.BytesParser(policy=email.policy.default).parsebytes(
                            b"Content-Type: " + headers["content-type"].encode() + b"\r\nMIME-Version: 1.0\r\n\r\n" + body)
                        fields = {part.get_param("name", header="content-disposition"): part for part in form.iter_parts()}
                        self.cards[message] = json.loads(fields["payload_json"].get_payload(decode=True)).get("content", "")
                        self.card_files[message] = [{"id": "f" + message, "size": len(fields["files[0]"].get_payload(decode=True) or b"")}
                                                    ] if "files[0]" in fields else []
                    else:
                        self.cards[message] = json.loads(body).get("content", "") if body.startswith(b"{") else ""
                    self.card_channels[message] = parts[2]
                    data = {"id": message, "content": self.cards[message], "attachments": self.card_files.get(message, [])}
                    if getattr(self, "bot_id", None) and json.loads(body).get("flags") == 32768:
                        data = {**json.loads(body), "id": CARD, "channel_id": parts[2], "author": {"id": self.bot_id, "bot": True}}
                        self.card_answers[CARD] = data
                    if getattr(self, "handoff_author", None) and json.loads(body).get("flags") == 4:
                        data = {**json.loads(body), "id": str(int(snowflake(dt.timedelta(0))) + len(self.cards)),
                                "channel_id": parts[2], "author": {"id": self.handoff_author, "bot": True}}
                        self.card_answers[data["id"]] = data
                elif parts[1] == "channels" and len(parts) == 3:
                    channel = parts[2]
                    data = ({"id": channel, "type": 1, "recipients": [{"id": "1" if channel == "21" else "2"}]}
                            if channel in {"21", "22"} else
                            {"id": channel, "type": 11, "parent_id": "20", "guild_id": "10"} if channel in self.threads
                            else {"id": channel, "guild_id": "99" if channel == "99" else "10"})
            elif method in {"GET", "HEAD"}:
                if "/calendarList/" in path:
                    data = {"accessRole": self.calendar_role}
                elif path.endswith("/acl"):
                    data = {"items": [{"scope": {"type": "default"},
                                       "role": "reader" if self.calendar_public else "none"}]}
                elif "/events/" in path:
                    data = self.event
                elif path.endswith("/permissions"):
                    data = {"permissions": [{"type": "anyone" if self.file_public else "user", "role": "reader"}]}
                    if self.file_published and "includePermissionsForView=published" in target:
                        data["permissions"].append({"type": "anyone", "role": "reader", "view": "published"})
                elif "/permissions/" in path:
                    data = {"type": "user", "emailAddress": "other@example.com"}
                elif "/drive/v3/files/" in path:
                    data = {"id": "rootid" if path.endswith("/files/root") else "f", "ownedByMe": self.file_owned and not any(path.endswith("/files/" + i) for i in self.foreign_files), "mimeType": self.file_mime,
                            "trashed": False, "name": "Before", "description": "old", "parents": self.file_parents}
                    if self.shared_drive:
                        data["driveId"] = "shared"
                elif path.startswith("/v1/documents/"):
                    data = {"revisionId": "revision", "title": "Before"}
                elif path.startswith("/v1/forms/"):
                    data = {"formId": "f", "info": {"title": "Seminar"}, "items": [{"itemId": "qr", "title": "QR"}]}
                elif path.startswith("/tasks/v1/"):
                    data = {"id": "t", "title": "Before", "notes": "old"}
                else:
                    data = {"id": "r", "name": "read"}
            else:
                moved = parse_qs(urlsplit(target).query)
                if method == "PATCH" and "addParents" in moved and self.move_lands:
                    removed = {"rootid" if p == "root" else p for p in moved.get("removeParents", [""])[0].split(",")}
                    self.file_parents = [p for p in self.file_parents if p not in removed] + moved["addParents"][0].split(",")
                if self.write_delay:
                    await asyncio.sleep(self.write_delay)
                status = self.response_status
                title_key = ("summary" if path.startswith("/calendar/") else
                             "title" if path.startswith(("/tasks/", "/v1/documents")) else "name")
                data = {"id": "new", title_key: "Changed", "htmlLink": "https://example.invalid/resource"}
                if body and headers.get("content-type", "").startswith("application/json"):
                    data.update(json.loads(body))
                if moved.get("fields") == ["id"]:
                    data = {"id": data["id"]}  # Google answers with the asked fields only
            await gate.reply(writer, status, gate.json_bytes(data))
        finally:
            writer.close()
            await writer.wait_closed()

    async def web_request(self, reader, writer):
        try:
            method, target, headers, body = await gate.read_request(reader)
            self.web_seen.append((headers.get("host"), method, target, headers, body))
            status, extra, content = self.pages.get((headers.get("host"), target),
                                                    (404, {"content-type": "text/plain"}, b"missing"))
            await gate.reply(writer, status, content, extra)
        finally:
            writer.close()
            await writer.wait_closed()

    def page(self, host, target, content, status=200, content_type="text/html; charset=utf-8", **extra):
        self.pages[(host, target)] = (status, {"content-type": content_type, **extra},
                                      content.encode() if isinstance(content, str) else content)

    async def web(self, path, proof=True, origin="20/100", headers=None, method="GET"):
        return await self.request(method, path, proof=proof, port="web", origin=origin, raw=b"", headers=headers)

    async def request(self, method="POST", path="/www.googleapis.com/calendar/v3/calendars/primary/events",
                      data=None, proof=True, port="google", headers=None, raw=None, origin="20/100"):
        reader, writer = await asyncio.open_connection("127.0.0.1", self.ports[port])
        try:
            body = gate.json_bytes(data or {}) if raw is None else raw
            values = {"host": "ignored.invalid", "content-type": "application/json", **(headers or {})}
            if proof:
                values["x-dori-owner-message"] = origin
            values["content-length"] = str(len(body))
            request = f"{method} {path} HTTP/1.1\r\n".encode()
            request += "".join(f"{k}: {v}\r\n" for k, v in values.items()).encode()
            writer.write(request + b"\r\n" + body)
            await writer.drain()
            response = await asyncio.wait_for(reader.read(), 5)
            head, _, content = response.partition(b"\r\n\r\n")
            return int(head.split()[1]), content
        finally:
            writer.close()
            await writer.wait_closed()

    async def basis(self, origin="20/100", proof=True, headers=None, **_request):
        """What the gate makes of a cited basis, through its real proof(): the web window needs one that holds, and a
        write keeps one that holds in its journal row (owner Q850: a write in his own accounts needs none)."""
        values = {**({"x-dori-owner-message": origin} if proof else {}), **{k.lower(): v for k, v in (headers or {}).items()}}
        try:
            return 200, (await self.service.proof(values)).encode()
        except gate.Refused as error:
            return error.status, gate.json_bytes({"error": error.reason})

    def approval(self):
        self.config["approval"] = {"channel_id": "20", "poll_seconds": 20}

    def writes(self):
        return [r for r in self.seen if r[0] not in gate.READS and
                not r[1].startswith(("/api/v10", "/token", "/api/orders/", "/api/todos/"))]

    def changes(self):
        return self.service.records()

    def approve(self, owner="1", emoji="✅"):
        entry = self.service.pending()[0]
        self.reactions[(entry["message"], quote(emoji))] = [{"id": owner, "bot": False}]
        return entry

    async def test_google_read_injects_gate_token(self):
        status, _ = await self.request("GET", "/www.googleapis.com/drive/v3/files/f",
                                       headers={"authorization": "Bearer caller-secret"}, proof=False)
        self.assertEqual(status, 200)
        self.assertEqual(self.seen[-1][2]["authorization"], "Bearer access-secret")

    async def test_google_drops_method_override_and_query_credentials(self):
        status, _ = await self.request("GET", "/www.googleapis.com/drive/v3/files/f?access_token=foreign&key=foreign",
            headers={"x-http-method-override": "DELETE", "authorization": "Bearer foreign"}, proof=False)
        self.assertEqual(status, 200)
        self.assertNotIn("x-http-method-override", self.seen[-1][2])
        self.assertNotIn("foreign", self.seen[-1][1])
        self.assertEqual(self.seen[-1][2]["authorization"], "Bearer access-secret")

    async def test_a_write_in_the_owners_accounts_needs_no_owner_command(self):
        # Owner Q850 pick 2 (2026-12-09, "근거 없이 짱돌 판단으로 쓰기(바깥 발송만 카드)"): no owner message, or
        # one that does not hold, and the write still goes, journaled with who, what and when, never its body.
        self.author = "2"
        for name, proof in (("no basis cited", False), ("a basis that does not hold", True)):
            with self.subTest(name):
                status, _ = await self.request(proof=proof, data={"summary": "Seminar", "description": "fixture-body-words"})
                self.assertEqual(status, 200)
        self.assertEqual(len(self.writes()), 2)
        rows = self.changes()
        self.assertEqual([(r["uid"], r["op"], r["owner_message"]) for r in rows],
                         [(os.getuid(), "events.insert", gate.WRITE_WITHOUT_COMMAND)] * 2)
        self.assertTrue(all(r["ts"] and r["path"] for r in rows))
        self.assertNotIn("fixture-body-words", (self.state / "changes.jsonl").read_text())

    async def test_outbound_writes_still_park_on_their_card_without_an_owner_command(self):
        # Owner ledger approval-two-only / outbound-all-cards: what reaches outside people waits for his card.
        self.approval()
        for name, path, data in (
                ("an outside invite", "/www.googleapis.com/calendar/v3/calendars/primary/events",
                 {"attendees": [{"email": "outside@example.net"}]}),
                ("a new share", "/www.googleapis.com/drive/v3/files/f/permissions",
                 {"type": "user", "role": "reader", "emailAddress": "outside@example.net"})):
            with self.subTest(name):
                status, body = await self.request(path=path, data=data, proof=False)
                self.assertEqual((status, json.loads(body)["status"]), (202, "pending_approval"))
        self.assertEqual(self.writes(), [])
        self.assertEqual([p["owner_message"] for p in self.service.pending()], [gate.WRITE_WITHOUT_COMMAND] * 2)
        status, body = await self.request("POST", "/gmail.googleapis.com/gmail/v1/users/me/messages/send", proof=False)
        self.assertEqual((status, json.loads(body)["error"]), (403, "mail-send-not-here"))
        self.assertEqual(self.writes(), [])

    async def test_foreign_author_proof_is_refused(self):
        self.author = "2"
        status, _ = await self.basis()
        self.assertEqual(status, 403)
        self.assertFalse(self.writes())

    async def kakao_attestor(self):
        """A real abstract peer with this process's UID; replies contain only synthetic message metadata."""
        name = "dori-gate-test-" + os.urandom(12).hex()
        self.kakao_reply = {}
        self.kakao_requests = []
        self.kakao_sent_at = time.time() - 60

        async def attest(reader, writer):
            try:
                raw = await reader.readline()
                if raw:
                    request = json.loads(raw)
                    self.kakao_requests.append(request)
                    row = dict(found=True, chat=request["chat"], log=request["log"], author_id="42",
                               author_kind="owner", sent_at=self.kakao_sent_at, quoted=True)
                    row.update(self.kakao_reply)
                    writer.write(gate.json_bytes(row) + b"\n")
                    await writer.drain()
            finally:
                writer.close()
                await writer.wait_closed()
        server = await asyncio.start_unix_server(attest, path="\0" + name)
        self.addAsyncCleanup(server.wait_closed)
        self.addCleanup(server.close)
        relay_user = next(user.pw_name for user in pwd.getpwall() if user.pw_uid != os.getuid())
        self.config["owner_proof"]["kakao_relay"] = dict(
            bot_id="7", owner_ids=["42"], watcher_user=pwd.getpwuid(os.getuid()).pw_name, relay_user=relay_user, socket=name)
        relay = dict(id=CARD, channel_id="20", author={"id": "7", "bot": True},
                     content="> synthetic owner request\n-# 카톡 근거 kakao:100/6")
        self.card_answers[CARD] = relay
        return relay

    async def test_kakao_relay_records_verified_references_without_text_and_uses_oldest_age(self):
        relay = await self.kakao_attestor()
        relay["content"] += "\n-# 카톡 근거 kakao:100/7\n-# 카톡 근거 kakao:100/6"
        self.kakao_sent_at = time.time() - 86400 + 90
        status, _ = await self.request(origin="20/" + CARD)
        self.assertEqual(status, 200)
        row = self.changes()[0]
        self.assertEqual(row["owner_message"], f"https://discord.com/channels/10/20/{CARD}")
        self.assertEqual(row["owner_kakao"], {"kakao": [
            {"chat": "100", "log": "6", "sent_at": self.kakao_sent_at},
            {"chat": "100", "log": "7", "sent_at": self.kakao_sent_at}]})
        self.assertEqual([r["log"] for r in self.kakao_requests], ["6", "7"])
        remaining = self.service.cache[("proof", "20/" + CARD)][0] - time.monotonic()
        self.assertTrue(0 < remaining <= 90)

    async def test_kakao_relay_refuses_unverified_author_quote_time_peer_and_coordinates(self):
        relay = await self.kakao_attestor()
        settings = dict(self.config["owner_proof"]["kakao_relay"])
        original = dict(relay)
        other_user = next(user.pw_name for user in pwd.getpwall() if user.pw_uid != os.getuid())
        for case, message, reply, config in [
            ("other bot", {"author": {"id": "8", "bot": True}}, {}, settings),
            ("not bot", {"author": {"id": "7", "bot": False}}, {}, settings),
            ("webhook", {"webhook_id": "7"}, {}, settings),
            ("member", {}, {"author_kind": "member"}, settings),
            ("foreign author", {}, {"author_id": "43"}, settings),
            ("forged quote", {}, {"quoted": False}, settings),
            ("missing", {}, {"found": False}, settings),
            ("old kakao", {}, {"sent_at": time.time() - 86401}, settings),
            ("future kakao", {}, {"sent_at": time.time() + 60}, settings),
            ("bad timestamp", {}, {"sent_at": "now"}, settings),
            ("old relay", {"id": snowflake(dt.timedelta(hours=25))}, {}, settings),
            ("no refs", {"content": "no citation"}, {}, settings),
            ("six refs", {"content": " ".join(f"kakao:100/{i}" for i in range(6))}, {}, settings),
            ("wrong echo", {}, {"log": "9"}, settings),
            ("wrong coordinates", {"channel_id": "99"}, {}, settings),
            ("peer mismatch", {}, {}, {**settings, "watcher_user": other_user}),
            # The socket is served by the relay Dori's own account while the watcher runs elsewhere.
            ("agent-owned replacement", {}, {}, {**settings, "watcher_user": other_user,
                                                  "relay_user": pwd.getpwuid(os.getuid()).pw_name}),
            # Watcher and relay Dori share one account, so the agent could replace the watcher: off.
            ("same account", {}, {}, {**settings, "relay_user": settings["watcher_user"]}),
            ("no relay user", {}, {}, {k: v for k, v in settings.items() if k != "relay_user"}),
            ("off", {}, {}, None),
        ]:
            with self.subTest(case=case):
                relay.clear()
                relay.update({**original, **message})
                self.kakao_reply = reply
                self.service.cache.clear()
                if config is None:
                    self.config["owner_proof"].pop("kakao_relay", None)
                else:
                    self.config["owner_proof"]["kakao_relay"] = config
                identity = relay["id"]
                self.card_answers[identity] = relay
                status, body = await self.basis(origin="20/" + identity)
                self.assertEqual((status, json.loads(body)["error"]), (403, "owner-message-required"))
                self.assertFalse(self.writes())

    async def test_kakao_relay_still_parks_outbound_writes_and_keeps_refs_after_approval(self):
        await self.kakao_attestor()
        self.approval()
        status, _ = await self.request(origin="20/" + CARD, data={"attendees": [{"email": "guest@example.net"}]})
        self.assertEqual(status, 202)
        entry = self.approve()
        facts = entry["owner_kakao"]
        self.service.kakao_facts.clear()  # a restart before the owner taps must not lose the reference record
        await self.service.poll_approvals()
        self.assertEqual(self.changes()[0]["owner_kakao"], facts)

    async def test_kakao_relay_is_a_basis_but_opens_no_url_on_the_web_window(self):
        # The bot writes the relay post around the attested quote, so no URL in it counts as owner-written.
        relay = await self.kakao_attestor()
        self.page("example.net", "/page", "page", content_type="text/plain")
        relay["content"] = "> synthetic owner request https://example.net/page\n-# 카톡 근거 kakao:100/6"
        status, body = await self.web("/fetch?url=" + quote("https://example.net/page", safe=""), origin="20/" + CARD)
        self.assertEqual((status, json.loads(body)["error"]), (403, "url-without-source"))
        self.assertFalse(self.web_seen)
        self.assertEqual(len(self.kakao_requests), 1)  # the relay itself was verified as a basis first

    def phone_call(self, inbound=True, number="+82 10-2345-6789", **call):
        """The voice bot's (id 9) handoff post of KAT call c-1 in channel 20, and KAT's record of that call: a media
        stream call between group 7's 070 line and number, two minutes old and still going. Numbers are synthetic."""
        (self.state / "kat.env").write_text('KAT_API_KEY="kat-secret"\nOWNER\\_PHONE=010-2345-6789\n')
        self.kat_requests = []
        started = (dt.datetime.now(dt.timezone.utc) - dt.timedelta(minutes=2)).strftime("%Y-%m-%dT%H:%M:%S.000Z")
        self.kat_calls = {"c-1": {"callHistoryId": "c-1", "fromNumber": number if inbound else "07011112222",
                                  "toNumber": "07011112222" if inbound else number, "isInbound": inbound,
                                  "connection": "STREAM", "callPhase": "TALKING", "duration": 0, "createdAt": started,
                                  **call}}
        self.config["owner_proof"]["owner_call"] = [dict(bot_id="9", channels=["20"], kat_file=str(self.state / "kat.env"),
                                                        group_id=7, api_base=self.base + "/kat")]
        post = dict(id=snowflake(dt.timedelta(minutes=1)), channel_id="20", author={"id": "9", "bot": True},
                    content="형 통화 지시: 내일 일정에 치과 넣어 줘\n(형 번호 통화 c-1)")
        self.card_answers[post["id"]] = post
        return post

    async def test_owner_phone_call_is_a_basis_when_kat_shows_his_number_on_that_call(self):
        for inbound, call in [(True, {}), (False, {}), (True, {"callPhase": "ANSWERED", "duration": 300}),
                              (False, {"callPhase": "AI_TALKING"})]:
            with self.subTest(inbound=inbound, call=call):
                post = self.phone_call(inbound=inbound, **call)
                self.service.cache.clear()
                status, _ = await self.request(origin="20/" + post["id"])
                self.assertEqual(status, 200)
                row = self.changes()[-1]
                self.assertEqual(row["owner_message"], f"https://discord.com/channels/10/20/{post['id']}")
                self.assertEqual(row["owner_call"], {"kat": "c-1", "direction": "inbound" if inbound else "outbound",
                                                      "call_at": self.kat_calls["c-1"]["createdAt"]})
                self.assertEqual(self.kat_requests, [("/kat/call-history/c-1", ["7"], "kat-secret")])
        self.assertNotRegex((self.state / "changes.jsonl").read_text(), OWNER_PHONE)  # no phone number on record

    async def test_owner_phone_call_takes_the_phone_reply_mark_the_bot_adds_during_the_call(self):
        post = self.phone_call()
        post.update(content="형 통화 지시 (전화로 알림): 내일 일정에 치과 넣어 줘\n(형 번호 통화 c-1)",
                    edited_timestamp=dt.datetime.now(dt.timezone.utc).isoformat())
        status, _ = await self.request(origin="20/" + post["id"])
        self.assertEqual(status, 200)

    async def test_owner_phone_call_is_checked_again_after_a_pass_so_a_later_edit_is_refused(self):
        started = (dt.datetime.now(dt.timezone.utc) - dt.timedelta(minutes=3)).strftime("%Y-%m-%dT%H:%M:%S.000Z")
        post = self.phone_call(callPhase="ANSWERED", duration=30, createdAt=started)
        status, _ = await self.request(origin="20/" + post["id"])
        self.assertEqual(status, 200)
        post["edited_timestamp"] = dt.datetime.now(dt.timezone.utc).isoformat()  # after the call, cache kept
        status, body = await self.basis(origin="20/" + post["id"])
        self.assertEqual((status, json.loads(body)["error"]), (403, "owner-message-required"))
        self.assertEqual(len(self.kat_requests), 2)

    async def test_owner_phone_call_takes_a_second_relay_for_a_voice_bot_on_another_dori(self):
        post = self.phone_call()
        relay = self.config["owner_proof"]["owner_call"][0]
        self.config["owner_proof"]["owner_call"].append({**relay, "bot_id": "11", "channels": ["30"]})
        post.update(channel_id="30", author={"id": "11", "bot": True})
        status, _ = await self.request(origin="30/" + post["id"])
        self.assertEqual(status, 200)
        self.assertEqual(self.changes()[-1]["owner_call"]["kat"], "c-1")

    async def test_owner_phone_call_refuses_other_numbers_unmarked_posts_and_unverified_calls(self):
        ago = lambda **delta: (dt.datetime.now(dt.timezone.utc) - dt.timedelta(**delta)).strftime(  # noqa: E731
            "%Y-%m-%dT%H:%M:%S.000Z")
        head = "형 통화 지시: 내일 일정에 치과 넣어 줘\n"
        for case, message, call, setup in [
            ("no call mark", {"content": "형 통화 지시: 내일 일정에 치과 넣어 줘"}, {}, None),
            ("two call marks", {"content": head + "(형 번호 통화 c-1)\n(형 번호 통화 c-2)"}, {}, None),
            ("mark not the last line", {"content": head + "(형 번호 통화 c-1)\n덧붙인 말"}, {}, None),
            ("test post", {"content": "[시험] " + head + "(형 번호 통화 c-1)"}, {}, None),
            ("dictation", {"content": "형 통화 받아쓰기: 메모\n(형 번호 통화 c-1)"}, {}, None),
            ("other bot", {"author": {"id": "8", "bot": True}}, {}, None),
            ("person, not the owner", {"author": {"id": "2"}}, {}, None),
            ("webhook", {"webhook_id": "9"}, {}, None),
            ("other channel", {}, {}, lambda c: c[0].update(channels=["21"])),
            # A second relay (the voice bot moved to another Dori) speaks only for its own bot in its own channel.
            ("relays crossed", {}, {}, lambda c: c.__setitem__(0, {**c[0], "bot_id": "11"}) or c.append(
                {**c[0], "bot_id": "9", "channels": ["30"]})),
            ("other caller", {}, {"fromNumber": "010-9999-0000"}, None),
            ("other callee", {}, {"isInbound": False, "fromNumber": "07011112222", "toNumber": "010-9999-0000"}, None),
            ("owner only on our side", {}, {"fromNumber": "010-9999-0000", "toNumber": "010-2345-6789"}, None),
            ("not the bridge's stream", {}, {"connection": None}, None),
            # A dialled call he never picked up is MISSED, though its legacy status reads ANSWERED.
            ("missed", {}, {"isInbound": False, "fromNumber": "07011112222", "toNumber": "010-2345-6789",
                            "callPhase": "MISSED", "status": "ANSWERED"}, None),
            ("ringing", {}, {"callPhase": "RINGING"}, None),
            ("rejected", {}, {"callPhase": "REJECTED"}, None),
            ("failed", {}, {"callPhase": "FAILED"}, None),
            ("no phase", {}, {"callPhase": None}, None),
            ("ended with no length, post past the grace", {}, {"callPhase": "ANSWERED", "createdAt": ago(minutes=5)},
             None),
            # A post of that call turned into an order after the call ended (its id still dates it inside the call).
            ("edited after the call", {"edited_timestamp": ago(seconds=0)},
             {"callPhase": "ANSWERED", "duration": 30, "createdAt": ago(minutes=3)}, None),
            ("no KAT group", {}, {}, lambda c: c[0].pop("group_id")),
            ("KAT group as text", {}, {}, lambda c: c[0].update(group_id="7")),
            ("other KAT group", {}, {}, lambda c: c[0].update(group_id=8)),
            ("KAT has no such call", {}, {"callHistoryId": "c-2"}, None),
            ("post before the call", {}, {"createdAt": ago(minutes=-5)}, None),
            ("post after the call", {}, {"createdAt": ago(hours=2), "duration": 60}, None),
            ("call past its limit", {}, {"createdAt": ago(minutes=30)}, None),
            ("old post", {"id": snowflake(dt.timedelta(hours=25))}, {"createdAt": ago(hours=25, minutes=1)}, None),
            ("owner number not a mobile", {}, {}, lambda c: (self.state / "kat.env").write_text(
                'KAT_API_KEY="kat-secret"\nOWNER_PHONE=070-1111-2222\n')),
            ("wrong KAT key", {}, {}, lambda c: (self.state / "kat.env").write_text(
                'KAT_API_KEY="other"\nOWNER_PHONE=010-2345-6789\n')),
            ("off", {}, {}, lambda c: self.config["owner_proof"].pop("owner_call")),
        ]:
            with self.subTest(case=case):
                post = self.phone_call()
                post.update(message)
                self.card_answers[post["id"]] = post
                if case == "KAT has no such call":
                    self.kat_calls = {"c-2": self.kat_calls["c-1"]}
                self.kat_calls.get("c-1", {}).update(call)
                if setup:
                    setup(self.config["owner_proof"].get("owner_call"))
                self.service.cache.clear()
                status, body = await self.basis(origin="20/" + post["id"])
                self.assertEqual((status, json.loads(body)["error"]), (403, "owner-message-required"))
                self.assertFalse(self.writes())

    async def test_owner_phone_call_still_parks_outbound_writes_and_keeps_the_call_after_approval(self):
        post = self.phone_call()
        self.approval()
        status, _ = await self.request(origin="20/" + post["id"], data={"attendees": [{"email": "guest@example.net"}]})
        self.assertEqual(status, 202)
        self.assertFalse(self.writes())
        entry = self.approve()
        facts = entry["owner_call"]
        self.assertEqual(facts["kat"], "c-1")
        self.service.call_facts.clear()  # a restart before the owner taps must not lose the call record
        await self.service.poll_approvals()
        self.assertEqual(self.changes()[0]["owner_call"], facts)

    HANDOFF = {"call_id": "c-1", "text": "내일 일정에 치과 넣어 줘", "phone_mark": False}

    def gate_handoff(self, **settings):
        """Call c-1 as in phone_call, with the gate's own handoff on: the phone bridge's UID 4242 (out of the lead's reach)
        asks the gate bot (7) to post it in channel 20. The voice bot's relay (bot 9) stays configured."""
        self.phone_call()
        relay = self.config["owner_proof"]["owner_call"][0]
        key = self.state / "receipt-key.pem"
        if not key.exists():
            subprocess.run(["openssl", "genpkey", "-algorithm", "ed25519", "-out", str(key)], check=True, capture_output=True)
        self.config["owner_proof"].update(release_receipt_key=str(key), handoff_clients=[4242], receipt_clients=[4243],
                                          lead_uid=4244, phone_handoff=dict(on=True, channel="20", kat_file=relay["kat_file"], group_id=7,
                                          api_base=relay["api_base"], **settings))
        self.handoff_author = "7"

    async def handoff(self, body=None, uid=4242, method="POST", path="/_gate/handoff"):
        with patch.object(gate, "caller_uid", return_value=uid):
            status, raw = await self.request(method, path, port="discord", proof=False,
                                             raw=gate.json_bytes(self.HANDOFF if body is None else body))
        return status, json.loads(raw)

    def handoff_posts(self):
        return [(m, p) for m, p, _, _ in self.seen if p.startswith("/api/v10/channels/") and m in ("POST", "PATCH")]

    async def test_gate_phone_handoff_posts_once_signs_a_receipt_and_is_the_basis(self):
        self.gate_handoff()
        status, body = await self.handoff()
        self.assertEqual(status, 200)
        message = body["message_id"]
        post = self.card_answers[message]
        self.assertEqual(post["content"], "형 통화 지시: 내일 일정에 치과 넣어 줘\n(형 번호 통화 c-1)")
        self.assertEqual((post["flags"], post["allowed_mentions"]), (4, {"parse": []}))
        self.assertEqual(self.handoff_posts(), [("POST", "/api/v10/channels/20/messages")])  # never edited
        self.assertEqual(self.kat_requests, [("/kat/call-history/c-1", ["7"], "kat-secret")])

        with patch.object(gate, "caller_uid", return_value=4243):
            status, raw = await self.request("GET", f"/_gate/handoff-receipt?message={message}", port="discord",
                                             proof=False, raw=b"")
        self.assertEqual(status, 200)
        signed = json.loads(raw)
        receipt = json.loads(signed["receipt"])
        self.assertEqual(receipt, dict(v=1, kind="dori-gate/phone-handoff", message=message, channel="20", guild="10",
                                       app="7", call="c-1", direction="inbound",
                                       call_at=self.kat_calls["c-1"]["createdAt"], mark=False,
                                       text_sha256=hashlib.sha256(self.HANDOFF["text"].encode()).hexdigest(),
                                       ts=receipt["ts"]))
        public = self.state / "receipt-pub.pem"
        subprocess.run(["openssl", "pkey", "-in", str(self.state / "receipt-key.pem"), "-pubout", "-out", str(public)],
                       check=True, capture_output=True)
        (self.state / "m").write_bytes(signed["receipt"].encode())
        (self.state / "s").write_bytes(base64.b64decode(signed["signature"]))
        verify = ["openssl", "pkeyutl", "-verify", "-pubin", "-inkey", str(public), "-rawin", "-in", str(self.state / "m"),
                  "-sigfile", str(self.state / "s")]
        self.assertEqual(subprocess.run(verify, capture_output=True).returncode, 0)
        # A handoff receipt is no release receipt: the release path reads only release-ask card receipts.
        with patch.object(gate, "caller_uid", return_value=4243):
            status, raw = await self.request("GET", f"/_gate/ask-receipt?message={message}", port="discord",
                                             proof=False, raw=b"")
        self.assertEqual((status, json.loads(raw)), (404, {"error": "receipt-unknown"}))

        status, _ = await self.request(origin="20/" + message)
        self.assertEqual(status, 200)
        self.assertEqual(self.changes()[-1]["owner_call"], {"kat": "c-1", "direction": "inbound",
                                                            "call_at": self.kat_calls["c-1"]["createdAt"]})
        self.assertNotRegex((self.state / "handoff-receipts.jsonl").read_text(), OWNER_PHONE)  # no phone number on record

        status, body = await self.handoff({**self.HANDOFF, "phone_mark": True})
        self.assertEqual(status, 200)
        self.assertTrue(self.card_answers[body["message_id"]]["content"].startswith("형 통화 지시 (전화로 알림): "))
        self.assertEqual((await self.basis(origin="20/" + body["message_id"]))[0], 200)
        # The longest handoff, 1500 Korean characters, fits the body cap even escaped as \uXXXX (9000 bytes).
        status, body = await self.handoff({**self.HANDOFF, "text": "가" * 1500})
        self.assertEqual(status, 200)
        self.assertEqual((await self.basis(origin="20/" + body["message_id"]))[0], 200)

    async def test_gate_phone_handoff_refuses_before_posting(self):
        ago = lambda **delta: (dt.datetime.now(dt.timezone.utc) - dt.timedelta(**delta)).strftime(  # noqa: E731
            "%Y-%m-%dT%H:%M:%S.000Z")
        proof = lambda **values: lambda: self.config["owner_proof"].update(values)  # noqa: E731
        refused = (403, "handoff-client-required")
        unverified = (403, "handoff-call-unverified")
        invalid = (400, "invalid-handoff")
        for case, setup, body, uid, expected in [
            ("uid not listed", None, None, 4244, refused),
            ("default: no handoff clients", lambda: self.config["owner_proof"].pop("handoff_clients"), None, 4242, refused),
            # No built-in lead account: a host that does not name its lead has no handoff, whatever else it lists.
            ("lead-uid-missing: absent", lambda: self.config["owner_proof"].pop("lead_uid"), None, 4242, refused),
            ("lead-uid-missing: only the accounts it can sudo into", lambda: (
                self.config["owner_proof"].pop("lead_uid"), proof(lead_reachable_uids=[4243])()), None, 4242, refused),
            ("lead-uid-missing: a name", proof(lead_uid="lead"), None, 4242, refused),
            ("no handoff clients and a list for lead_uid", proof(handoff_clients=[], lead_uid=[1]), None, 4242, refused),
            ("lead-uid-missing: a boolean", proof(lead_uid=True), None, 4242, refused),
            ("overlap: the lead's own uid", proof(lead_uid=4242), None, 4242, refused),
            ("overlap: a lead-reachable uid", proof(lead_reachable_uids=[4242]), None, 4242, refused),
            ("overlap: a gate client", lambda: self.config["clients"].append(4242), None, 4242, refused),
            ("overlap: an admin", lambda: self.config["admins"].append(4242), None, 4242, refused),
            ("overlap: an ask client", proof(ask_clients=[4242]), None, 4242, refused),
            ("overlap: a receipt client", proof(receipt_clients=[4242]), None, 4242, refused),
            ("overlap: one of two", proof(handoff_clients=[4242, 4243]), None, 4242, refused),
            ("overlap: a token client", lambda: self.config.update(token_clients=[4242]), None, 4242, refused),
            ("overlap: a pick client", proof(pick_clients=[4242]), None, 4242, refused),
            ("invalid: uid as text", proof(handoff_clients=["4242"]), None, 4242, refused),
            ("invalid: uid as a boolean", proof(handoff_clients=[True]), None, 1, refused),  # True == 1 in Python
            # A reach the gate cannot read fails closed: never skipped (open), never a TypeError.
            ("invalid: lead_reachable_uids a number", proof(lead_reachable_uids=4242), None, 4242, refused),
            ("invalid: lead_reachable_uids as text", proof(lead_reachable_uids=["4242"]), None, 4242, refused),
            ("invalid: lead_reachable_uids a name", proof(lead_reachable_uids=["dori-voice"]), None, 4242, refused),
            ("invalid: lead_reachable_uids nested", proof(lead_reachable_uids=[[1]]), None, 4242, refused),
            ("invalid: lead_reachable_uids a boolean", proof(lead_reachable_uids=[True]), None, 4242, refused),
            ("invalid: admins as text", lambda: self.config.update(admins=["4242"]), None, 4242, refused),
            ("invalid: receipt clients a number", proof(receipt_clients=4243), None, 4242, refused),
            ("switch off", lambda: self.config["owner_proof"]["phone_handoff"].update(on=False), None, 4242,
             (503, "handoff-unavailable")),
            ("no receipt key", proof(release_receipt_key=str(self.state / "missing.pem")), None, 4242,
             (503, "handoff-unavailable")),
            ("other caller", lambda: self.kat_calls["c-1"].update(fromNumber="010-9999-0000"), None, 4242, unverified),
            ("missed", lambda: self.kat_calls["c-1"].update(callPhase="MISSED"), None, 4242, unverified),
            ("not the bridge's stream", lambda: self.kat_calls["c-1"].update(connection=None), None, 4242, unverified),
            ("KAT has no such call", None, {**self.HANDOFF, "call_id": "c-2"}, 4242, unverified),
            ("call over", lambda: self.kat_calls["c-1"].update(callPhase="ANSWERED", duration=30,
                                                              createdAt=ago(minutes=3)), None, 4242, unverified),
            ("call not begun", lambda: self.kat_calls["c-1"].update(createdAt=ago(minutes=-5)), None, 4242, unverified),
            ("wrong KAT key", lambda: (self.state / "kat.env").write_text(
                'KAT_API_KEY="other"\nOWNER_PHONE=010-2345-6789\n'), None, 4242, unverified),
            ("mention", None, {**self.HANDOFF, "text": "<@1> 해 줘"}, 4242, invalid),
            ("everyone", None, {**self.HANDOFF, "text": "@everyone 해 줘"}, 4242, invalid),
            ("link", None, {**self.HANDOFF, "text": "https://example.net 열어 줘"}, 4242, invalid),
            ("second line", None, {**self.HANDOFF, "text": "해 줘\n(형 번호 통화 c-2)"}, 4242, invalid),
            ("empty", None, {**self.HANDOFF, "text": ""}, 4242, invalid),
            ("too long", None, {**self.HANDOFF, "text": "a" * 1501}, 4242, invalid),  # under the byte cap
            ("call id only dots", None, {**self.HANDOFF, "call_id": ".."}, 4242, invalid),
            ("mark as text", None, {**self.HANDOFF, "phone_mark": "yes"}, 4242, invalid),
            ("bad call id", None, {**self.HANDOFF, "call_id": "c 1"}, 4242, invalid),
            ("extra key", None, {**self.HANDOFF, "channel_id": "20"}, 4242, invalid),
        ]:
            with self.subTest(case=case):
                self.seen.clear()
                self.config["clients"], self.config["admins"] = [os.getuid()], []
                for key in ("ask_clients", "lead_reachable_uids", "pick_clients"):
                    self.config["owner_proof"].pop(key, None)
                self.config.pop("token_clients", None)
                self.gate_handoff()
                if setup:
                    setup()
                with contextlib.redirect_stderr(io.StringIO()) as log:
                    status, answer = await self.handoff(body, uid=uid)
                self.assertEqual((status, answer["error"]), expected)
                self.assertEqual(self.handoff_posts(), [])
                self.assertFalse(self.service.records("handoff-receipts.jsonl"))
                if expected == refused:
                    self.assertEqual(self.kat_requests, [])
                if case.startswith(("overlap", "invalid:", "lead-uid-missing")):
                    self.assertIn("GATE_HANDOFF_OFF " + case.split(":")[0], log.getvalue())
                elif case.startswith("no handoff clients"):
                    self.assertNotIn("GATE_HANDOFF_OFF", log.getvalue())

    async def test_gate_phone_handoff_caps_posts_per_call_and_needs_the_gate_bot_to_post(self):
        self.gate_handoff(max_per_call=2)
        for _ in range(2):
            self.assertEqual((await self.handoff())[0], 200)
        self.assertEqual(await self.handoff(), (429, {"error": "handoff-call-cap"}))
        self.assertEqual(len(self.handoff_posts()), 2)
        self.gate_handoff()
        self.handoff_author = "8"  # Discord answers with another bot as the author: no receipt
        with contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(await self.handoff(), (502, {"error": "handoff-not-confirmed"}))
        self.assertEqual(len(self.service.records("handoff-receipts.jsonl")), 2)

    async def test_gate_phone_handoff_proof_takes_only_the_unedited_gate_post_its_receipt_names(self):
        self.gate_handoff()
        self.config["owner_proof"]["card_bots"] = ["8"]  # ZzangDori's app
        status, body = await self.handoff()
        self.assertEqual(status, 200)
        message = body["message_id"]
        original = dict(self.card_answers[message])
        rows = (self.state / "handoff-receipts.jsonl").read_text()
        relay = self.phone_call()  # the voice bot's relay post of the same call, valid while the switch is off
        self.gate_handoff()
        for case, change in [
            ("edited", lambda p: p.update(edited_timestamp=dt.datetime.now(dt.timezone.utc).isoformat())),
            ("text differs from its hash", lambda p: p.update(content="형 통화 지시: 내일 일정 지워 줘\n(형 번호 통화 c-1)")),
            ("mark added", lambda p: p.update(content="형 통화 지시 (전화로 알림): 내일 일정에 치과 넣어 줘\n(형 번호 통화 c-1)")),
            ("other call", lambda p: p.update(content="형 통화 지시: 내일 일정에 치과 넣어 줘\n(형 번호 통화 c-2)")),
            ("ZzangDori's post", lambda p: p.update(author={"id": "8", "bot": True})),
            ("the voice bot's post", lambda p: p.update(author={"id": "9", "bot": True})),
            ("webhook", lambda p: p.update(webhook_id="7")),
            # A field no other check reads, so only the signature notices the change.
            ("receipt changed after signing", lambda p: (self.state / "handoff-receipts.jsonl").write_text(
                rows.replace(r'\"direction\":\"inbound\"', r'\"direction\":\"outbound\"'))),
            ("receipt for another channel", lambda p: (self.state / "handoff-receipts.jsonl").write_text(
                rows.replace('"channel":"20"', '"channel":"21"', 1))),
            ("no receipt", lambda p: (self.state / "handoff-receipts.jsonl").unlink()),
            # Receipts signed by this gate's key but naming another guild, another app, or v as a boolean.
            ("re-signed for another guild", lambda p: self.resign(rows, guild="99")),
            ("re-signed for another app", lambda p: self.resign(rows, app="8")),
            ("re-signed with v true", lambda p: self.resign(rows, v=True)),
            # Post and receipt agree on ZzangDori as the app: only the gate-bot check refuses it.
            ("ZzangDori's post with a receipt naming it", lambda p: (p.update(author={"id": "8", "bot": True}),
                                                                    self.resign(rows, app="8"))),
        ]:
            with self.subTest(case=case):
                post = dict(original)
                self.card_answers[message] = post
                (self.state / "handoff-receipts.jsonl").write_text(rows)
                change(post)
                self.service.cache.clear()
                status, answer = await self.basis(origin="20/" + message)
                self.assertEqual(status, 403)
                self.assertEqual(json.loads(answer)["error"], "owner-message-required")
        # With the switch on, the voice bot's relay post no longer counts either, KAT or not.
        self.card_answers[message] = original
        self.resign(rows)  # the control: re-signing alone changes nothing
        self.service.cache.clear()
        self.assertEqual((await self.basis(origin="20/" + message))[0], 200)
        (self.state / "handoff-receipts.jsonl").write_text(rows)
        self.assertEqual((await self.basis(origin="20/" + relay["id"]))[0], 403)
        self.assertEqual((await self.basis(origin="20/" + message))[0], 200)

    def resign(self, rows, **changes):
        """Rewrite the one receipt row with its receipt changed and signed again by the gate's key."""
        row = json.loads(rows)
        receipt = {**json.loads(row["receipt"]), **changes}
        signed = json.dumps(receipt, sort_keys=True, separators=(",", ":"), ensure_ascii=True).encode()
        (self.state / "m").write_bytes(signed)
        signature = subprocess.run(["openssl", "pkeyutl", "-sign", "-rawin", "-inkey", str(self.state / "receipt-key.pem"),
                                    "-in", str(self.state / "m")], check=True, capture_output=True).stdout
        row.update(receipt=signed.decode(), signature=base64.b64encode(signature).decode())
        (self.state / "handoff-receipts.jsonl").write_text(json.dumps(row) + "\n")

    async def test_gate_phone_handoff_receipt_reads_unavailable_posts_and_route_isolation(self):
        self.gate_handoff()
        status, body = await self.handoff()
        self.assertEqual(status, 200)
        message = body["message_id"]

        async def read(route, uid=4243):
            with patch.object(gate, "caller_uid", return_value=uid):
                status, raw = await self.request("GET", route, port="discord", proof=False, raw=b"")
            return status, json.loads(raw)
        self.assertEqual((await read(f"/_gate/handoff-receipt?message={message}"))[0], 200)
        self.assertEqual(await read(f"/_gate/handoff-receipt?message={message}", uid=4242),
                         (403, {"error": "receipt-client-required"}))
        for route in ("/_gate/handoff-receipt", f"/_gate/handoff-receipt?message={message}&x=1",
                      "/_gate/handoff-receipt?message=0", f"/_gate/handoff-receipt?card={message}"):
            self.assertEqual(await read(route), (400, {"error": "invalid-receipt-query"}), route)
        self.assertEqual(await read("/_gate/handoff-receipt?message=1234"), (404, {"error": "receipt-unknown"}))
        self.config["owner_proof"]["phone_handoff"]["on"] = False
        self.assertEqual(await read(f"/_gate/handoff-receipt?message={message}"), (404, {"error": "receipt-unknown"}))
        self.config["owner_proof"]["phone_handoff"]["on"] = True
        self.assertEqual((await self.handoff(method="GET"))[0], 404)

        # A channel outside the owner guild: KAT checked, nothing posted.
        self.seen.clear()
        with patch.object(self.service, "channel_allowed", AsyncMock(return_value=False)):
            self.assertEqual(await self.handoff(), (503, {"error": "handoff-unavailable"}))
        self.assertEqual(self.handoff_posts(), [])
        # Signing fails after the post: the post stands without a receipt and is never a basis.
        with patch.object(self.service, "sign_receipt", AsyncMock(side_effect=gate.Refused("release-receipt-unavailable", 503))), \
                contextlib.redirect_stderr(io.StringIO()) as log:
            self.assertEqual(await self.handoff(), (503, {"error": "handoff-unavailable"}))
        [(_, path)] = self.handoff_posts()
        unsigned = max(self.card_answers, key=int)
        self.assertIn("GATE_HANDOFF unsigned " + unsigned, log.getvalue())
        self.assertEqual([row["message"] for row in self.service.records("handoff-receipts.jsonl")], [message])
        self.service.cache.clear()
        self.assertEqual((await self.basis(origin="20/" + unsigned))[0], 403)

        # A handoff client is no gate client: the proxy and the other gate routes refuse it.
        for method, route, error in [("GET", "/api/v10/users/@me", "client-uid-required"),
                                     ("POST", "/_gate/ask", "ask-client-required")]:
            with patch.object(gate, "caller_uid", return_value=4242):
                status, raw = await self.request(method, route, port="discord", proof=False, raw=b"{}")
            self.assertEqual((status, json.loads(raw)["error"]), (403, error), route)

    async def test_an_overlapping_handoff_client_is_logged_at_start(self):
        config = {**self.config, "state": str(self.state / "second"), "listen": dict(discord=0),
                  "owner_proof": {**self.config["owner_proof"], "handoff_clients": [os.getuid()],
                                  "lead_uid": 4244}}
        second = gate.Gate(config)
        with contextlib.redirect_stderr(io.StringIO()) as log:
            await second.start()
            await second.close()
        self.assertIn("GATE_HANDOFF_OFF overlap", log.getvalue())

    async def test_gate_phone_handoff_off_keeps_the_voice_bot_relay_and_ignores_gate_posts(self):
        self.gate_handoff()
        status, body = await self.handoff()
        self.assertEqual(status, 200)
        relay = self.phone_call()
        for off in (lambda: self.config["owner_proof"]["phone_handoff"].update(on=False),
                    lambda: self.config["owner_proof"].pop("phone_handoff")):
            off()
            self.service.cache.clear()
            self.assertEqual((await self.basis(origin="20/" + relay["id"]))[0], 200)
            self.assertEqual((await self.basis(origin="20/" + body["message_id"]))[0], 403)
            self.assertEqual(await self.handoff(), (503, {"error": "handoff-unavailable"}))

    async def test_old_proof_is_refused(self):
        self.proof_time = (dt.datetime.now(dt.timezone.utc) - dt.timedelta(hours=25)).isoformat()
        self.assertEqual((await self.basis())[0], 403)

    async def test_foreign_guild_proof_is_refused(self):
        original = self.service.channel_allowed
        async def foreign(channel, authorization, dm=True):
            return False if not dm else await original(channel, authorization, dm)
        with patch.object(self.service, "channel_allowed", foreign):
            self.assertEqual((await self.basis())[0], 403)

    def owner_webhook(self, posted_by="77"):
        """Webhook 77 is registered for channel 20; the proof message came from posted_by."""
        self.config["owner_proof"].update(owner_webhook_id="77", owner_webhook_channel="20")
        self.author = self.webhook = posted_by

    async def test_the_registered_webhook_is_owner_proof_in_its_channel(self):
        self.owner_webhook()
        status, _ = await self.request()
        self.assertEqual(status, 200)
        self.assertEqual(len(self.writes()), 1)
        self.assertEqual(self.changes()[0]["owner_message"], "https://discord.com/channels/10/20/100")

    async def test_another_webhook_is_refused(self):
        self.owner_webhook(posted_by="78")
        self.assertEqual((await self.basis())[0], 403)
        self.assertFalse(self.writes())

    async def test_the_registered_webhook_is_refused_in_another_channel(self):
        self.owner_webhook()
        self.assertEqual((await self.basis(origin="23/100"))[0], 403)
        self.assertFalse(self.writes())

    async def test_the_registered_webhook_is_refused_after_24_hours(self):
        self.owner_webhook()
        self.proof_time = (dt.datetime.now(dt.timezone.utc) - dt.timedelta(hours=25)).isoformat()
        self.assertEqual((await self.basis())[0], 403)
        self.assertFalse(self.writes())

    async def test_an_author_with_the_webhook_id_but_no_webhook_mark_is_refused(self):
        # Given: a bot or user whose author id equals the registered id, and the reverse mismatch.
        for author, webhook in (("77", None), ("2", "77")):
            with self.subTest(author=author, webhook=webhook):
                self.owner_webhook()
                self.author, self.webhook = author, webhook
                self.assertEqual((await self.basis())[0], 403)
        self.assertFalse(self.writes())

    async def test_a_webhook_is_refused_without_the_full_registration(self):
        for settings in ({}, {"owner_webhook_id": "", "owner_webhook_channel": "20"},
                         {"owner_webhook_id": "77"}):
            with self.subTest(settings=settings):
                self.config["owner_proof"].pop("owner_webhook_id", None)
                self.config["owner_proof"].pop("owner_webhook_channel", None)
                self.config["owner_proof"].update(settings)
                self.author = self.webhook = "77"
                self.assertEqual((await self.basis())[0], 403)
        self.assertFalse(self.writes())

    async def test_the_owner_still_counts_with_a_webhook_registered(self):
        self.owner_webhook(posted_by="1")
        self.webhook = None
        self.assertEqual((await self.request(origin="23/100"))[0], 200)

    async def test_the_registered_webhook_keeps_the_write_limit_and_the_outbound_card(self):
        self.approval()
        self.owner_webhook()
        self.config["limits"] = {"writes_per_owner_message": 1}
        self.assertEqual((await self.request())[0], 200)
        status, body = await self.request()
        self.assertEqual((status, json.loads(body)["status"]), (202, "pending_approval"))
        self.assertEqual(len(self.writes()), 1)
        self.config["limits"] = {}
        status, body = await self.request(data={"attendees": [{"email": "outside@example.net"}]})
        self.assertEqual((status, json.loads(body)["status"]), (202, "pending_approval"))
        self.assertEqual(len(self.writes()), 1)

    async def test_a_card_reaction_from_the_registered_webhook_is_no_approval(self):
        self.approval()
        self.owner_webhook()
        status, _ = await self.request(data={"attendees": [{"email": "outside@example.net"}]})
        self.assertEqual(status, 202)
        self.approve(owner="77")
        await self.service.poll_approvals()
        self.assertFalse(self.writes())

    ANSWER = "✅ **Q13** 착수회의가 두 개 있어. 하나 지울까?\n→ **오늘 생긴 메모 없는 걸 휴지통으로**\n-# 버튼 · 11. 7. 13:47"

    def receipt(self, message=CARD, answer="\uc624\ub298 \uc0dd\uae34 \uba54\ubaa8 \uc5c6\ub294 \uac78 \ud734\uc9c0\ud1b5\uc73c\ub85c", channel="20"):
        """The receipt the gate keeps when its gateway session saw the owner tap that card and Discord took the fold."""
        self.service.append("card-receipts.jsonl", {"ts": gate.utc(), "channel": channel, "message": message,
                                                    "qid": "Q13", "answer": answer, "user": "1"})

    def answer_card(self, message=CARD, text=ANSWER, receipt=True, **fields):
        """A question card as Discord returns it after the owner's tap: the gate bot's (7) own components-v2 message,
        one container holding one text, edited when the tap folded it (the shape of YooDori's real Q13 card), with the
        gate's receipt of that tap unless receipt=False."""
        if receipt:
            self.receipt(message, gate.card_answers(text)[0]["answer"])
        now = dt.datetime.now(dt.timezone.utc)
        self.card_answers[message] = {
            "id": message, "channel_id": "20", "author": {"id": "7", "bot": True}, "content": "", "flags": 32768,
            "timestamp": (now - dt.timedelta(minutes=50)).isoformat(), "edited_timestamp": now.isoformat(),
            "components": [{"type": 17, "id": 1, "accent_color": 5744499,
                            "components": [{"type": 10, "id": 2, "content": text}]}], **fields}

    async def test_the_owners_button_answer_on_the_gates_own_question_card_is_owner_proof(self):
        # Owner Q523 (2026-11-07 13:53 KST "응, 문지기도 버튼 답 받게 (추천)"): the Q13 tap deletes the duplicate event.
        self.answer_card()
        status, _ = await self.request("DELETE", "/www.googleapis.com/calendar/v3/calendars/primary/events/e",
                                       origin=f"20/{CARD}")
        self.assertEqual(status, 200)
        self.assertEqual([w[0] for w in self.writes()], ["DELETE"])
        self.assertEqual(self.changes()[0]["owner_message"], f"https://discord.com/channels/10/20/{CARD}")

    async def test_a_forged_or_unanswered_question_card_is_refused(self):
        now = dt.datetime.now(dt.timezone.utc)
        text = self.ANSWER
        open_card = [{"type": 17, "components": [
            {"type": 10, "content": "<@1> **Q13** 하나 지울까?"},
            {"type": 9, "components": [{"type": 10, "content": "**1.** 오늘 생긴 메모 없는 걸 휴지통으로"}],
             "accessory": {"type": 2, "style": 1, "label": "1번 (추천)", "custom_id": "q:Q13:0"}}]}]
        container = lambda *texts: [{"type": 17, "components": [{"type": 10, "content": t} for t in texts]}]
        for name, fields in (
                ("another person", {"author": {"id": "2", "bot": False}}),
                ("another bot", {"author": {"id": "8", "bot": True}}),
                ("the gate bot unmarked as a bot", {"author": {"id": "7"}}),
                ("an open card, no answer chosen", {"components": open_card}),
                ("an empty answer", {"components": container(text.replace("오늘 생긴 메모 없는 걸 휴지통으로", ""))}),
                ("answered in a message, not a tap", {"components": container(text.replace("버튼", "답글"))}),
                ("a typed answer", {"components": container(text.replace("버튼", "직접 씀"))}),
                ("no question id", {"components": container(text.replace("**Q13** ", ""))}),
                ("a second text in the card", {"components": container(text, "덧붙인 글")}),
                ("two containers", {"components": container(text) * 2}),
                ("the text outside components v2", {"flags": 0}),
                ("the text as plain content", {"components": [], "content": text}),
                ("never edited by a tap", {"edited_timestamp": None}),
                ("another card's coordinates", {"id": "3006"}),
                ("another channel's card", {"channel_id": "21"})):
            with self.subTest(name):
                self.seen.clear()
                self.service.cache.clear()
                self.answer_card(receipt=False, **fields)
                status, body = await self.basis(origin=f"20/{CARD}")
                self.assertEqual((status, json.loads(body)["error"]), (403, "owner-message-required"))
                self.assertFalse(self.writes())
        # Review 6 of #370 / challenge: the card's text proves nothing; only the gate's own receipt of the owner's tap.
        for name, setup in (("a perfect answered card with no tap receipt", lambda: None),
                            ("a receipt for another card", lambda: self.receipt("3006")),
                            ("a receipt for the same message id in another channel", lambda: self.receipt(channel="21"))):
            with self.subTest(name):
                (self.service.state / "card-receipts.jsonl").unlink(missing_ok=True)
                self.service.cache.clear()
                self.answer_card(receipt=False)
                setup()
                status, body = await self.basis(origin=f"20/{CARD}")
                self.assertEqual((status, json.loads(body)["error"]), (403, "owner-message-required"))

    async def test_a_question_card_outside_the_owners_guild_is_refused(self):
        self.answer_card(channel_id="99")
        self.assertEqual((await self.basis(origin=f"99/{CARD}"))[0], 403)
        self.assertFalse(self.writes())

    async def test_a_card_answer_keeps_the_outbound_card_and_the_write_limit(self):
        self.approval()
        self.answer_card()
        status, body = await self.request(data={"attendees": [{"email": "outside@example.net"}]}, origin=f"20/{CARD}")
        self.assertEqual((status, json.loads(body)["status"]), (202, "pending_approval"))
        self.assertEqual(self.service.pending()[0]["owner_message"], f"https://discord.com/channels/10/20/{CARD}")
        self.config["limits"] = {"writes_per_owner_message": 2}  # the parked card counts as one
        self.assertEqual((await self.request(origin=f"20/{CARD}"))[0], 200)
        status, body = await self.request(origin=f"20/{CARD}")
        self.assertEqual((status, json.loads(body)["status"]), (202, "pending_approval"))
        self.assertEqual(len(self.writes()), 1)

    async def test_the_dori_cannot_hand_make_an_answered_button_card(self):
        # Only a tap makes an answered card: Discord takes an interaction callback only for a real press, so the gate
        # lets a tapped answer through as the callback's UPDATE_MESSAGE and refuses it on every other Discord write.
        card = {"flags": 32768, "components": [{"type": 17, "components": [{"type": 10, "content": self.ANSWER}]}]}
        boundary = "b0undary"
        multipart = (f"--{boundary}\r\nContent-Disposition: form-data; name=\"payload_json\"\r\n"
                     f"Content-Type: application/json\r\n\r\n{json.dumps(card)}\r\n--{boundary}--\r\n").encode()
        bot = {"authorization": "Bot MTIz.fake.fake"}
        for name, method, path, data, headers in (
                ("a new message", "POST", "/channels/20/messages", card, {}),
                ("an edit of a card", "PATCH", f"/channels/20/messages/{CARD}", card, {}),
                ("plain content", "POST", "/channels/20/messages", {"content": self.ANSWER}, {}),
                ("spacing changed", "POST", "/channels/20/messages",
                 {"content": self.ANSWER.replace("-# 버튼 ·", "  -#   버튼   ·")}, {}),
                ("the interaction's webhook", "PATCH", "/webhooks/123/token/messages/@original", card, {}),
                ("a callback that posts a new message", "POST", "/interactions/555/token/callback",
                 {"type": 4, "data": card}, {}),
                ("a multipart message", "POST", "/channels/20/messages", None,
                 {"content-type": f"multipart/form-data; boundary={boundary}"})):
            with self.subTest(name):
                status, body = await self.request(method, "/api/v10" + path, data=data, port="discord",
                                                  headers={**bot, **headers}, proof=False,
                                                  raw=multipart if data is None else None)
                self.assertEqual((status, json.loads(body)["error"]), (403, "card-answer-forged"))
        for name, method, path, data in (
                ("a card folded after a reply", "PATCH", f"/channels/20/messages/{CARD}",
                 {"components": [{"type": 17, "components": [{"type": 10,
                                                              "content": self.ANSWER.replace("버튼", "답글")}]}]}),
                ("an open question card", "POST", "/channels/20/messages",
                 {"flags": 32768, "components": [{"type": 17, "components": [
                     {"type": 10, "content": "<@1> **Q14** 버튼으로 골라 줘"}]}]})):
            with self.subTest(name):
                status, _ = await self.request(method, "/api/v10" + path, data=data, port="discord", headers=bot,
                                               proof=False)
                self.assertEqual(status, 200)

    def open_card(self, message="3010"):
        """Q13 still open, as the fork posts it: the question, then one section per option with its pick button."""
        self.card_answers[message] = {"id": message, "channel_id": "20", "author": {"id": "7", "bot": True},
                                      "flags": 32768, "components": [{"type": 17, "components": [
            {"type": 10, "content": "<@1> **Q13** 착수회의가 두 개 있어. 하나 지울까?"},
            {"type": 9, "components": [{"type": 10, "content": "**1.** 오늘 생긴 메모 없는 걸 휴지통으로"}],
             "accessory": {"type": 2, "style": 1, "label": "1번 (추천)", "custom_id": "q:Q13:0"}},
            {"type": 9, "components": [{"type": 10, "content": "**2.** 둘 다 둔다"}],
             "accessory": {"type": 2, "style": 2, "label": "2번", "custom_id": "q:Q13:1"}},
            {"type": 1, "components": [{"type": 2, "style": 2, "label": "직접 쓰기", "custom_id": "q:Q13:other"}]}]}]}

    async def tap_update(self, text=ANSWER, interaction="555"):
        card = {"components": [{"type": 17, "components": [{"type": 10, "content": text}]}]}
        return await self.request("POST", f"/api/v10/interactions/{interaction}/token/callback",
                                  data={"type": 7, "data": card}, port="discord", proof=False,
                                  headers={"authorization": "Bot MTIz.fake.fake"})

    def press(self, user="1", custom_id="q:Q13:0", message="3010", kind=3, component=2, interaction="555"):
        """The gate's gateway session sees a press, with the card as Discord attaches it (a copy taken now)."""
        self.service.saw_interaction({
            "id": interaction, "type": kind, "channel_id": "20", "member": {"user": {"id": user}},
            "message": json.loads(json.dumps(self.card_answers[message])),
            "data": {"custom_id": custom_id, **({"component_type": component} if component else {})}})

    async def test_only_the_owners_own_tap_folds_a_card_into_a_button_answer(self):
        # Review 1 of #370: an interaction callback proves a press, not whose; the gate's own gateway session tells.
        self.open_card()
        self.press()
        self.assertEqual((await self.tap_update())[0], 200)
        other = self.ANSWER.replace("오늘 생긴 메모 없는 걸 휴지통으로", "둘 다 둔다")

        def edited_after_press():
            # Review 2: the client edits the pressed option after the press; the press snapshot still decides.
            self.press()
            self.card_answers["3010"]["components"][0]["components"][1]["components"][0]["content"] = "**1.** 둘 다 둔다"

        def foreign_card():
            self.card_answers["3010"]["author"] = {"id": "8", "bot": True}
            self.press()
        for name, setup, text in (
                ("no tap seen by the gate", lambda: None, self.ANSWER),
                ("another member's tap", lambda: self.press(user="2"), self.ANSWER),
                ("the answer is not the tapped option", self.press, other),
                ("the tapped option is the other one", lambda: self.press(custom_id="q:Q13:1"), self.ANSWER),
                ("another question's id", self.press, self.ANSWER.replace("Q13", "Q14")),
                ("the write-my-own button", lambda: self.press(custom_id="q:Q13:other"), self.ANSWER),
                ("a modal submit named like a pick", lambda: self.press(kind=5, component=None), self.ANSWER),
                ("a select menu, not a button", lambda: self.press(component=3), self.ANSWER),
                ("the option edited after the press", edited_after_press, other),
                ("a card that is not this bot's", foreign_card, self.ANSWER)):
            with self.subTest(name):
                self.service.taps.clear()
                self.open_card()
                setup()
                status, body = await self.tap_update(text)
                self.assertEqual((status, json.loads(body)["error"]), (403, "card-answer-forged"))

    async def test_an_unverified_or_oversized_callback_is_refused_without_parsing_the_card(self):
        # Review 3 of #370: the owner's press is checked before any card text is parsed, and card text has a ceiling.
        malformed = "\u2705 **Q13** " + "\n\u2192 **x" * 20000 + "\n-# \ubc84\ud2bc \u00b7 11. 7. 13:47"
        parsed = []
        original = gate.card_answers
        def spy(text):
            parsed.append(len(text))
            return original(text)
        with patch.object(gate, "card_answers", spy):
            status, body = await self.tap_update(malformed)
            self.assertEqual((status, json.loads(body)["error"]), (403, "card-answer-forged"))
            self.assertEqual(parsed, [])
            self.open_card()
            self.press()
            status, body = await self.tap_update(malformed)
            self.assertEqual((status, json.loads(body)["error"]), (403, "card-answer-forged"))
            self.assertEqual(parsed, [])

    async def test_a_write_padded_with_blank_lines_is_still_checked_for_a_button_answer(self):
        padded = "\n" * 50000 + self.ANSWER.replace("\n-# ", "\n \t-#\t ")
        status, body = await self.request("POST", "/api/v10/channels/20/messages", data={"content": padded},
                                          port="discord", proof=False, headers={"authorization": "Bot MTIz.fake.fake"})
        self.assertEqual((status, json.loads(body)["error"]), (403, "card-answer-forged"))

    async def test_a_discord_write_in_a_body_encoding_the_gate_does_not_read_is_refused_before_it_is_sent(self):
        # Review 4 of #370: Discord also takes form-encoded bodies, which the gate did not decode, so a hand-made answered
        # card went through percent-encoded. Its clients write JSON or multipart only, so anything else is refused.
        card = {"flags": 32768, "components": [{"type": 17, "components": [{"type": 10, "content": self.ANSWER}]}]}
        bot = {"authorization": "Bot MTIz.fake.fake"}
        route = f"/api/v10/channels/20/messages/{CARD}"
        # A repeated key: Python's json keeps only the last, a reader that keeps the first would post the card.
        hidden = json.dumps(card)[:-1] + ', "components": []}'
        # Review 5: a multipart field Discord reads as JSON (components) with a repeated key, the card \u-escaped.
        field = lambda value: (b'--b\r\nContent-Disposition: form-data; name="components"\r\n\r\n' + value  # noqa: E731
                               + b"\r\n--b--\r\n")
        escaped = json.dumps(card["components"])  # ensure_ascii: the arrow and the footer only as \u escapes
        for name, content_type, raw in (
                ("the card under a repeated key", "application/json; charset=utf-8", hidden.encode()),
                ("a repeated key in a multipart components field", "multipart/form-data; boundary=b",
                 field(escaped.replace('{"type": 17', '{"type": 17, "type": 17', 1).encode())),
                ("a multipart field that opens as JSON and is none", "multipart/form-data; boundary=b",
                 field(escaped[:-1].encode())),
                ("a repeated key in a multipart payload_json", "multipart/form-data; boundary=b",
                 b'--b\r\nContent-Disposition: form-data; name="payload_json"\r\n\r\n' + hidden.encode() + b"\r\n--b--\r\n"),
                ("form-encoded payload_json", "application/x-www-form-urlencoded",
                 urlencode({"payload_json": json.dumps(card)}).encode()),
                ("form-encoded fields", "application/x-www-form-urlencoded",
                 urlencode({"flags": "32768", "components": json.dumps(card["components"])}).encode()),
                ("plain text", "text/plain", self.ANSWER.encode()),
                ("multipart that is not form-data", "multipart/mixed; boundary=b",
                 b"--b\r\nContent-Type: application/json\r\n\r\n" + json.dumps(card).encode() + b"\r\n--b--\r\n"),
                ("a JSON type that is no JSON", "application/json", b"components=" + json.dumps(card).encode()),
                # Review 6 and the lead's round 7: only the shapes our clients send, read strictly, then rebuilt.
                ("payload_json sent with a file name", "multipart/form-data; boundary=b",
                 b'--b\r\nContent-Disposition: form-data; name="payload_json"; filename="p.json"\r\n'
                 b"Content-Type: application/json\r\n\r\n" + json.dumps(card).encode() + b"\r\n--b--\r\n"),
                ("the card in a multipart components field", "multipart/form-data; boundary=b", field(escaped.encode())),
                ("a field our clients never send", "multipart/form-data; boundary=b",
                 b'--b\r\nContent-Disposition: form-data; name="content"\r\n\r\nhi\r\n--b--\r\n'),
                ("a structured message/rfc822 part", "multipart/form-data; boundary=b",
                 b'--b\r\nContent-Disposition: form-data; name="payload_json"\r\nContent-Type: message/rfc822\r\n\r\n'
                 b"Content-Type: application/json\r\n\r\n" + json.dumps(card).encode() + b"\r\n--b--\r\n"),
                ("a transfer-encoded part", "multipart/form-data; boundary=b",
                 b'--b\r\nContent-Disposition: form-data; name="payload_json"\r\nContent-Transfer-Encoding: base64\r\n\r\n'
                 + base64.b64encode(json.dumps(card).encode()) + b"\r\n--b--\r\n"),
                ("two payload_json parts", "multipart/form-data; boundary=b",
                 b'--b\r\nContent-Disposition: form-data; name="payload_json"\r\n\r\n{}\r\n'
                 b'--b\r\nContent-Disposition: form-data; name="payload_json"\r\n\r\n' + json.dumps(card).encode()
                 + b"\r\n--b--\r\n"),
                ("a file part without a file name", "multipart/form-data; boundary=b",
                 b'--b\r\nContent-Disposition: form-data; name="files[0]"\r\n\r\nx\r\n--b--\r\n'),
                ("JSON in UTF-16", "application/json", json.dumps(card).encode("utf-16")),
                ("NaN in JSON", "application/json", b'{"content": NaN}')):
            with self.subTest(name):
                self.seen.clear()
                status, body = await self.request("PATCH", route, port="discord", proof=False, raw=raw,
                                                  headers={**bot, "content-type": content_type})
                self.assertEqual((status, json.loads(body)["error"]), (415, "unsupported-body-encoding"))
                self.assertFalse([r for r in self.seen if r[1].startswith("/api/v10/channels/20/messages")])
        status, _ = await self.request("POST", "/api/v10/channels/20/messages", port="discord", proof=False,
                                       raw=json.dumps({"content": "hi"}).encode(),
                                       headers={**bot, "content-type": "application/json; charset=utf-8"})
        self.assertEqual(status, 200)

    async def test_the_forks_and_the_nodes_uploads_pass_and_go_out_as_the_gate_read_them(self):
        # The lead's round 7: every Discord write goes out as the gate rebuilt it from what it read, so Discord never
        # parses bytes the gate did not. The senders' real shapes must still pass: the fork's Bun FormData
        # (messenger/discord.ts, dori send --file: payload_json with no part type, files[n] with its blob type) and the
        # node's hand-built multipart (owner_notice.py, submission_transport.py: payload_json typed application/json).
        bot = {"authorization": "Bot MTIz.fake.fake"}
        payload = {"content": "hi", "attachments": [{"id": 0, "filename": "a.txt"}]}
        fork = ("------WebKitFormBoundaryf\r\nContent-Disposition: form-data; name=\"payload_json\"\r\n\r\n"
                f"{json.dumps(payload, separators=(',', ':'))}\r\n------WebKitFormBoundaryf\r\n"
                "Content-Disposition: form-data; name=\"files[0]\"; filename=\"a.txt\"\r\n"
                "Content-Type: text/plain;charset=utf-8\r\n\r\nhi\r\n------WebKitFormBoundaryf--\r\n").encode()
        node = ("--n\r\nContent-Disposition: form-data; name=\"payload_json\"\r\nContent-Type: application/json\r\n\r\n"
                f"{json.dumps(payload, ensure_ascii=False)}\r\n--n\r\nContent-Disposition: form-data; name=\"files[0]\"; "
                "filename=\"a.txt\"\r\nContent-Type: application/octet-stream\r\n\r\nhi\r\n--n--\r\n").encode()
        for name, content_type, raw, file_type in (
                ("the fork's FormData", "multipart/form-data; boundary=----WebKitFormBoundaryf", fork,
                 "text/plain"),
                ("the node's multipart", "multipart/form-data; boundary=n", node, "application/octet-stream")):
            with self.subTest(name):
                self.seen.clear()
                status, _ = await self.request("POST", "/api/v10/channels/20/messages", port="discord", proof=False,
                                               raw=raw, headers={**bot, "content-type": content_type})
                self.assertEqual(status, 200)
                sent = [r for r in self.seen if r[:2] == ("POST", "/api/v10/channels/20/messages")][-1]
                message = email.parser.BytesParser(policy=email.policy.default).parsebytes(
                    b"Content-Type: " + sent[2]["content-type"].encode() + b"\r\n\r\n" + sent[3])
                parts = list(message.iter_parts())
                self.assertEqual([p.get_param("name", header="content-disposition") for p in parts],
                                 ["payload_json", "files[0]"])
                self.assertEqual(json.loads(parts[0].get_payload(decode=True)), payload)
                self.assertEqual((parts[1].get_filename(), parts[1].get_content_type(),
                                  parts[1].get_payload(decode=True)), ("a.txt", file_type, b"hi"))
                self.assertNotIn(b"WebKitFormBoundaryf", sent[3])
        self.seen.clear()
        status, _ = await self.request("POST", "/api/v10/channels/20/messages", port="discord", proof=False,
                                       raw=b'{ "content" : "\\u00e9 hi" }', headers=bot)
        self.assertEqual(status, 200)
        self.assertEqual(self.seen[-1][3], '{"content":"\u00e9 hi"}'.encode())

    async def test_an_attached_mail_or_multipart_file_goes_out_as_its_bytes(self):
        # Review 7 of #370: Bun types a .eml file message/rfc822 (dori send discord --file mail.eml), which a MIME
        # parser opens as a nested message. A file is the Discord attachment's bytes, never read for structure.
        bot = {"authorization": "Bot MTIz.fake.fake"}
        payload = {"content": "mail", "attachments": [{"id": 0, "filename": "mail.eml"}]}
        for ctype, data in (("message/rfc822", b"From: a@example.com\r\nSubject: hi\r\nContent-Type: text/plain\r\n\r\nbody\r\n"),
                            ("multipart/mixed; boundary=inner",
                             b"--inner\r\nContent-Type: text/plain\r\n\r\nx\r\n--inner--\r\n")):
            with self.subTest(ctype):
                raw = ("------WebKitFormBoundaryf\r\nContent-Disposition: form-data; name=\"payload_json\"\r\n\r\n"
                       f"{json.dumps(payload)}\r\n------WebKitFormBoundaryf\r\nContent-Disposition: form-data; "
                       f"name=\"files[0]\"; filename=\"mail.eml\"\r\nContent-Type: {ctype}\r\n\r\n").encode() + data + (
                    b"\r\n------WebKitFormBoundaryf--\r\n")
                self.seen.clear()
                status, _ = await self.request("POST", "/api/v10/channels/20/messages", port="discord", proof=False,
                                               raw=raw, headers={**bot, "content-type":
                                                                 "multipart/form-data; boundary=----WebKitFormBoundaryf"})
                self.assertEqual(status, 200)
                sent = [r for r in self.seen if r[:2] == ("POST", "/api/v10/channels/20/messages")][-1]
                boundary = sent[2]["content-type"].split("boundary=", 1)[1].encode()
                file_part = sent[3].split(b"--" + boundary)[2]
                self.assertEqual(file_part, b'\r\nContent-Disposition: form-data; name="files[0]"; filename="mail.eml"\r\n'
                                 + f"Content-Type: {ctype.split(';')[0]}\r\n\r\n".encode() + data + b"\r\n")

    async def test_a_multipart_body_read_one_way_only(self):
        # A body whose parts a reader could split differently is refused: a closing delimiter before the end, a
        # delimiter line with trailing padding, a preamble, a folded header or one header twice.
        bot = {"authorization": "Bot MTIz.fake.fake"}
        part = b'--b\r\nContent-Disposition: form-data; name="payload_json"\r\n\r\n{"content":"hi"}\r\n'
        for name, raw in (("an early close", part + b"--b--\r\n" + part + b"--b--\r\n"),
                          ("a padded delimiter", part.replace(b"--b\r\n", b"--b \r\n") + b"--b--\r\n"),
                          ("a preamble", b"hello\r\n" + part + b"--b--\r\n"),
                          ("a folded header", part.replace(b'name="payload_json"', b'\r\n name="payload_json"') + b"--b--\r\n"),
                          ("a header twice", part.replace(b"\r\n\r\n", b"\r\nContent-Type: application/json\r\n"
                                                          b"Content-Type: application/json\r\n\r\n") + b"--b--\r\n"),
                          ("no close", part)):
            with self.subTest(name):
                self.seen.clear()
                status, _ = await self.request("POST", "/api/v10/channels/20/messages", port="discord", proof=False,
                                               raw=raw, headers={**bot, "content-type": "multipart/form-data; boundary=b"})
                self.assertEqual(status, 415)
                self.assertFalse([r for r in self.seen if r[0] == "POST"])

    async def test_a_tap_leaves_a_receipt_only_when_discord_took_the_fold_and_the_receipt_is_the_proof(self):
        # Review 6 of #370 and its challenge: the gate's own record of the owner's tap is the proof, never the card text.
        self.open_card(CARD)
        self.press(message=CARD)
        self.assertEqual((await self.tap_update())[0], 200)
        rows = self.service.records("card-receipts.jsonl")
        self.assertEqual([(r["channel"], r["message"], r["qid"], r["answer"]) for r in rows],
                         [("20", CARD, "Q13", "\uc624\ub298 \uc0dd\uae34 \uba54\ubaa8 \uc5c6\ub294 \uac78 \ud734\uc9c0\ud1b5\uc73c\ub85c")])
        status, _ = await self.request("DELETE", "/www.googleapis.com/calendar/v3/calendars/primary/events/e",
                                       origin=f"20/{CARD}")
        self.assertEqual(status, 200)
        other = snowflake(dt.timedelta(minutes=40))
        self.callback_status = 400  # Discord refused the fold (an expired interaction): no receipt, no proof
        self.open_card(other)
        self.press(message=other, interaction="557")
        self.assertEqual((await self.tap_update(interaction="557"))[0], 400)
        self.assertEqual([r["message"] for r in self.service.records("card-receipts.jsonl")], [CARD])
        self.answer_card(other, receipt=False)
        status, body = await self.basis(origin=f"20/{other}")
        self.assertEqual((status, json.loads(body)["error"]), (403, "owner-message-required"))

    async def test_calendar_insert_from_legacy_owner_card_receipt(self):
        # Pre-intake rows have no interaction field. Exercise the original on-disk schema, not a new writer.
        self.answer_card(receipt=False)
        self.assertEqual((await self.basis(origin=f"20/{CARD}"))[0], 403)
        row = dict(ts=gate.utc(), channel="20", message=CARD, qid="Q13", answer="fixture choice", user="1")
        (self.state / "card-receipts.jsonl").write_text(json.dumps(row) + "\n")
        status, _ = await self.request(origin=f"20/{CARD}")
        self.assertEqual(status, 200)
        self.assertEqual([(r[0], r[1].split("?")[0]) for r in self.writes()],
                         [("POST", "/calendar/v3/calendars/primary/events")])
        self.assertEqual(self.changes()[0]["owner_message"], f"https://discord.com/channels/10/20/{CARD}")

    def pick_clock(self):
        # Replace only the gate module's clock, not asyncio's scheduler or the fake HTTP server's clock.
        clock = self.enterContext(patch.object(gate, "time", wraps=time))
        clock.time.return_value = 1800000000
        clock.monotonic.return_value = 1000

        def dispatch(skew_ms=0):
            clock.time.return_value += 1
            clock.monotonic.return_value += 1
            return str((clock.time.return_value * 1000 + skew_ms - gate.DISCORD_EPOCH_MS) << 22)
        return dispatch

    async def test_intake_pick_basis(self):
        self.config["owner_proof"]["intake_picks"] = True
        self.open_card(CARD)
        dispatch = self.pick_clock()
        event = dict(application_id="7", type=3, guild_id="10", channel_id="20",
                     member={"user": {"id": "1"}}, message=self.card_answers[CARD], token="fixture-token",
                     data={"custom_id": "q:Q13:0", "component_type": 2})
        parts = event["message"]["components"][0]["components"]
        parts[0]["content"] = "<@1> **Q13** fixture question"
        parts[1]["components"][0]["content"] = "**1.** fixture choice"
        identity = dispatch(skew_ms=-5000)  # too late for an ACK, still a fresh proof
        event["id"] = identity
        status, body = await self.request("POST", "/_gate/fork-picks/" + identity, data=event, port="discord", proof=False)
        self.assertEqual((status, json.loads(body)["error"]), (404, "not-found"))
        with tempfile.TemporaryDirectory() as intake:
            fake = Path(intake, "fork-answers", "Q13.json")
            fake.parent.mkdir()
            fake.write_text(json.dumps(dict(id="Q13", messageId=CARD, channel="20", answer="forged")))
            with patch.dict(os.environ, DORI_TOOLS_STATE=intake):
                status, body = await self.basis(origin=f"20/{CARD}")
                self.assertEqual((status, json.loads(body)["error"]), (403, "owner-message-required"))
        for wrong in (dict(member={"user": {"id": "9"}}), dict(guild_id="11"), dict(application_id="8"),
                      dict(type=5), dict(data={"component_type": 2, "custom_id": "q:Q13:other"}),
                      dict(message={**event["message"], "webhook_id": "7"}),
                      dict(message={**event["message"], "channel_id": "22"})):
            self.service.saw_interaction({**event, **wrong, "id": dispatch()}, "7")
        self.assertFalse(self.service.records("card-receipts.jsonl"))
        self.assertFalse(self.writes())
        self.service.saw_interaction(event, "7")
        # Replay after process restart; another valid choice cannot replace the first.
        restarted = gate.Gate(self.config)
        restarted.saw_interaction(event, "7")
        restarted.saw_interaction({**event, "id": dispatch(), "data": {"custom_id": "q:Q13:1", "component_type": 2}}, "7")
        [row] = restarted.records("card-receipts.jsonl")
        self.assertEqual((row["interaction"], row["channel"], row["message"], row["custom_id"], row["user"], row["answer"]),
                         (identity, "20", CARD, "q:Q13:0", "1", "fixture choice"))
        self.assertNotIn("fixture-token", json.dumps(row))
        self.assertEqual((await self.request(origin=f"20/{CARD}"))[0], 200)
        self.assertFalse(any("/interactions/" in path for _, path, *_ in self.seen))

    async def test_any_owner_answer_on_a_card_is_recorded_and_only_its_text_needs_the_unedited_card(self):
        # Lead decision 2026-12-09: a button or form answer counts once the answering user is the owner. Option text
        # that the card no longer proves (edited, or naming an outside site) is kept out; the pick number stays.
        self.config["owner_proof"]["intake_picks"] = True
        dispatch = self.pick_clock()
        cases = (("an edited card", {"edited_timestamp": "2026-12-09T00:00:00+00:00"}, None, "q:Q13:0", "1"),
                 ("an outside link in the option", {}, "**1.** https://unapproved.example/test", "q:Q13:0", "1"),
                 ("the owner's form answer", {}, None, "m:Q13", "내일 오전에 https://example.net/x"))
        for number, (name, change, option, custom_id, answer) in enumerate(cases):
            with self.subTest(name):
                message = str(int(CARD) + number + 1)
                self.open_card(message)
                card = self.card_answers[message]
                card.update(change)
                if option:
                    card["components"][0]["components"][1]["components"][0]["content"] = option
                card["components"][0]["components"][0]["content"] = "<@1> **Q13** fixture question"
                form = [{"type": 1, "components": [{"type": 4, "custom_id": "answer", "value": " " + answer + " "}]}]
                event = dict(id=dispatch(), application_id="7", type=5 if custom_id[0] == "m" else 3, guild_id="10",
                             channel_id="20", member={"user": {"id": "1"}}, message=card,
                             data={"custom_id": custom_id, **({"components": form} if custom_id[0] == "m" else
                                                              {"component_type": 2})})
                self.service.saw_interaction({**event, "member": {"user": {"id": "9"}}}, "7")
                self.service.saw_interaction({**event, "id": dispatch()}, "7")
                row = self.service.records("card-receipts.jsonl")[-1]
                self.assertEqual((row["message"], row["user"], row["answer"]), (message, "1", answer))
        self.assertEqual(len(self.service.records("card-receipts.jsonl")), 3)

    async def test_a_card_bots_answer_message_from_the_owners_interaction_is_owner_basis(self):
        # Cards ZzangDori's app posts: Discord's own interaction_metadata names who answered; the bot cannot set it.
        # dori-tools #6: intake folds the card, then posts "형 답: <label>" as the interaction's follow-up.
        self.config["owner_proof"]["card_bots"] = ["55"]
        answer = snowflake(dt.timedelta(minutes=5))
        press = {"id": "9", "type": 3, "user": {"id": "1"}, "interacted_message_id": CARD}
        base = {"id": answer, "channel_id": "20", "author": {"id": "55", "bot": True}, "webhook_id": "55",
                "content": "형 답: 둘 다 둔다", "interaction_metadata": press}
        folded = {"flags": 32768, "components": [{"type": 17, "components": [
            {"type": 10, "content": "✅ **Q13** 하나 지울까?\n→ **2. 둘 다 둔다**"}]}]}

        def card(author="55", **fields):
            self.open_card(CARD)
            self.card_answers[CARD].update(author={"id": author, "bot": True}, **fields)
        accepted = (("a press on the card intake folded", lambda: card(**folded), {}),
                    ("a press on a plain-content card intake folded",
                     lambda: card(content="✅ **dc-1** 고를까?\n→ **2. B**", components=[]), {}),
                    ("a press on a card still open", card, {}),
                    ("a form submit from the card's other button", lambda: card(**folded),
                     {"interaction_metadata": {"id": "8", "type": 5, "user": {"id": "1"},
                                              "triggering_interaction_metadata": press}}),
                    ("the gate bot's own follow-up on its card", lambda: card("7", **folded),
                     {"author": {"id": "7", "bot": True}, "webhook_id": "7"}))
        for name, setup, change in accepted:
            with self.subTest(name):
                self.service.cache.clear()
                setup()
                self.card_answers[answer] = {**base, **change}
                self.thread_history["20"] = [self.card_answers[answer]]
                self.assertEqual(await self.basis(origin=f"20/{answer}"),
                                 (200, f"https://discord.com/channels/10/20/{answer}".encode()))
        todo = {"content": "할 일 42", "flags": 0, "components": [{"type": 1, "components": [{"type": 2, "custom_id": "todo:42"}]}]}
        refused = (("another user answered", lambda: card(**folded), {"interaction_metadata": {**press, "user": {"id": "2"}}}),
                   ("a slash command, not an answer", lambda: card(**folded), {"interaction_metadata": {**press, "type": 2}}),
                   ("no interaction metadata", lambda: card(**folded), {"interaction_metadata": None}),
                   ("a bot not listed", lambda: card("56", **folded), {"author": {"id": "56", "bot": True}, "webhook_id": "56"}),
                   ("a webhook that is not the app", lambda: card(**folded), {"webhook_id": "57"}),
                   ("not a bot", lambda: card(**folded), {"author": {"id": "55", "bot": False}}),
                   ("a dashboard todo button", lambda: card(**todo), {}),
                   ("a press on another bot's card", lambda: card("7", **folded), {}),
                   ("no pressed message named", lambda: card(**folded),
                    {"interaction_metadata": {k: v for k, v in press.items() if k != "interacted_message_id"}}),
                   ("the pressed card is gone", lambda: self.card_answers.pop(CARD, None), {}),
                   ("a follow-up the bot edited later", lambda: card(**folded), {"edited_timestamp": gate.utc()}),
                   ("a second follow-up of the same press", lambda: card(**folded), {"earlier": True}),
                   ("card answers off", lambda: card(**folded), {}))
        for name, setup, change in refused:
            with self.subTest(name):
                self.service.cache.clear()
                setup()
                earlier = change.pop("earlier", False)
                self.card_answers[answer] = {**base, **change}
                first = {**base, "id": str(int(answer) - 1), "content": "형 답: Yes"}
                self.thread_history["20"] = [self.card_answers[answer], *([first] if earlier else [])]
                self.config["owner_proof"]["card_answers"] = name != "card answers off"
                self.assertEqual(await self.basis(origin=f"20/{answer}"),
                                 (403, gate.json_bytes({"error": "owner-message-required"})))

    async def test_another_card_bots_open_card_is_refused_at_once_asking_for_its_follow_up(self):
        # Review of #612: no receipt ever reaches the gate for ZzangDori's card, so it must not be held for one.
        self.config["owner_proof"].update(intake_picks=True, card_wait_read_seconds=30, card_bots=["55"])
        self.open_card(CARD)
        self.card_answers[CARD]["author"] = {"id": "55", "bot": True}
        status, body = await asyncio.wait_for(self.basis(origin=f"20/{CARD}"), 5)
        self.assertEqual((status, json.loads(body)["error"]), (403, "cite-answer-followup"))
        self.assertEqual(self.service.receipt_waits, {})
        status, body = await self.web("/fetch?url=" + quote("https://example.net/page", safe=""), origin=f"20/{CARD}")
        self.assertEqual((status, json.loads(body)["error"]), (403, "cite-answer-followup"))
        self.assertIn("follow-up", json.loads(body)["message"])
        status, _ = await asyncio.wait_for(self.request(origin=f"20/{CARD}"), 5)  # a write needs no basis (Q850)
        self.assertEqual((status, self.changes()[-1]["owner_message"]), (200, gate.WRITE_WITHOUT_COMMAND))

    async def test_a_cited_open_card_is_held_until_the_owners_answer_arrives(self):
        # Lead decision 2026-12-09: a read citing the card waits for the receipt (card_wait_read_seconds), not
        # Discord's 3 s ACK. The gate bot's own card: its gateway session sees the owner's press and writes the receipt.
        self.config["owner_proof"].update(intake_picks=True, card_wait_read_seconds=30, card_bots=["55"])
        self.open_card(CARD)
        asking = asyncio.create_task(self.basis(origin=f"20/{CARD}"))

        async def held():
            while ("20", CARD) not in self.service.receipt_waits:
                await asyncio.sleep(0)
        await asyncio.wait_for(held(), 5)
        self.assertFalse(asking.done())
        press = {"id": snowflake(dt.timedelta(seconds=1)), "application_id": "7", "type": 3, "guild_id": "10",
                 "channel_id": "20", "member": {"user": {"id": "1"}}, "message": self.card_answers[CARD],
                 "data": {"component_type": 2, "custom_id": "q:Q13:0"}}
        with contextlib.redirect_stderr(io.StringIO()) as log:
            await self.run_dispatches([{"op": 0, "t": "READY", "d": {"application": {"id": "7"}, "user": {"id": "7"}}},
                                       {"op": 0, "t": "INTERACTION_CREATE", "d": {**press, "id": snowflake(dt.timedelta(seconds=2)),
                                                                                     "member": {"user": {"id": "2"}}}},
                                       {"op": 0, "t": "INTERACTION_CREATE", "d": press}])
        self.assertIn("GATE_PICK recorded", log.getvalue().splitlines())
        self.assertEqual(await asyncio.wait_for(asking, 5), (200, f"https://discord.com/channels/10/20/{CARD}".encode()))
        self.assertEqual(self.service.receipt_waits, {})

    async def test_writes_never_wait_on_an_open_card_and_read_waits_are_capped(self):
        # Reviews of #612 @23e2c91f and @fab0a063: a write needs no basis (Q850), so citing an open card never holds
        # it (a held write can time out the caller and run twice on a retry); a read waits card_wait_read_seconds, and
        # past CARD_WAITS_PER_CARD (or CARD_WAITS_TOTAL) held reads, more are refused at once.
        self.config["owner_proof"].update(intake_picks=True, card_wait_read_seconds=30)
        self.open_card(CARD)
        status, _ = await asyncio.wait_for(self.request(origin=f"20/{CARD}"), 5)
        self.assertEqual((status, self.changes()[-1]["owner_message"]), (200, gate.WRITE_WITHOUT_COMMAND))
        self.assertEqual(self.service.receipt_waits, {})

        async def held(count):
            while self.service.receipt_waits.get(("20", CARD), [None, 0])[1] < count:
                await asyncio.sleep(0.01)
        with patch.object(gate, "CARD_WAITS_PER_CARD", 3):
            readers = [asyncio.create_task(self.basis(origin=f"20/{CARD}")) for _ in range(3)]
            await asyncio.wait_for(held(3), 5)
            self.assertFalse(any(r.done() for r in readers))
            status, body = await asyncio.wait_for(self.basis(origin=f"20/{CARD}"), 5)
            self.assertEqual((status, json.loads(body)["error"]), (429, "card-wait-busy"))
        other = snowflake(dt.timedelta(minutes=20))
        self.open_card(other)
        with patch.object(gate, "CARD_WAITS_TOTAL", 3):
            status, body = await asyncio.wait_for(self.basis(origin=f"20/{other}"), 5)
            self.assertEqual((status, json.loads(body)["error"]), (429, "card-wait-busy"))
        self.assertNotIn(("20", other), self.service.receipt_waits)
        self.service.card_receipt(dict(channel="20", message=CARD, qid="Q13", answer="fixture choice", user="1"))
        link = f"https://discord.com/channels/10/20/{CARD}".encode()
        self.assertEqual(await asyncio.wait_for(asyncio.gather(*readers), 5), [(200, link)] * 3)
        self.assertEqual(self.service.receipt_waits, {})

    async def test_unrelated_outbound_writes_without_a_basis_get_their_own_threads(self):
        # Review of #612 @23e2c91f: the no-basis sentinel is no owner message; its cards neither share a thread nor
        # supersede each other (owner Q474 groups the cards of one owner message only).
        self.approval()
        for guest in ("one@example.net", "two@example.net"):
            status, body = await self.request(data={"summary": "Sync", "attendees": [{"email": guest}]}, proof=False)
            self.assertEqual((status, json.loads(body)["status"]), (202, "pending_approval"))
        cards = self.service.pending()
        self.assertEqual([c["status"] for c in cards], ["pending", "pending"])
        self.assertEqual(len({c["thread"] for c in cards}), 2)
        self.assertFalse(any("새 판으로 대체됨" in text for text in self.cards.values()))

    async def test_a_batch_without_a_basis_merges_no_waiting_card(self):
        # The batch side of the same review finding: only cards of one owner message merge into its batch.
        self.approval()
        self.config["limits"] = {"writes_per_owner_message": 1}
        self.assertEqual((await self.request(path="/tasks.googleapis.com/tasks/v1/lists/l/tasks"))[0], 200)
        self.assertEqual(await self.legacy_limit_card({"name": "짱돌", "mimeType": self.FOLDER, "parents": ["root1"]}), 202)
        [entry] = self.service.pending()
        entry["owner_message"] = gate.WRITE_WITHOUT_COMMAND
        (self.state / "pending" / (entry["id"] + ".json")).write_text(json.dumps(entry))
        status, answer = await self.submit_batch(origin="20/999")
        self.assertEqual((status, answer["merged"]), (202, 0))
        self.assertNotEqual(self.service.batch(answer["batch"]).get("thread"), entry["thread"])
        self.assertEqual(self.service.pending()[0]["status"], "pending")

    async def test_a_held_citation_that_gets_no_answer_leaves_nothing_waiting(self):
        self.config["owner_proof"].update(intake_picks=True, card_wait_read_seconds=0.2)
        self.open_card(CARD)
        first, second = await asyncio.wait_for(asyncio.gather(self.basis(origin=f"20/{CARD}"),
                                                              self.basis(origin=f"20/{CARD}")), 5)
        self.assertEqual(first, (403, gate.json_bytes({"error": "owner-message-required"})))
        self.assertEqual(second, first)
        self.assertEqual(self.service.receipt_waits, {})

    async def test_full_client_cutover_retains_reads_but_not_write_authority(self):
        self.config["clients"] = [1005, 1001]
        self.config["owner_proof"]["pick_clients"] = [1001]
        for uid in (1001, 1005, 1006):
            with self.subTest(uid=uid), patch.object(gate, "caller_uid", return_value=uid):
                status, _ = await self.request("GET", "/gmail.googleapis.com/gmail/v1/users/me/messages",
                                               raw=b"", proof=False)
                self.assertEqual(status, 403 if uid == 1006 else 200)
                status, body = await self.request(proof=False)
                self.assertEqual(status, 403 if uid == 1006 else 200)
                if uid == 1006:
                    self.assertEqual(json.loads(body)["error"], "client-uid-required")
        self.assertEqual([r["uid"] for r in self.changes()], [1001, 1005])

    async def test_retired_pick_client_has_no_access(self):
        self.config["clients"] = []
        self.config["owner_proof"].update(intake_picks=True, pick_clients=[os.getuid()])
        # A genuine but old ID rejects immediately, without a wait or any upstream request.
        stale = "/_gate/fork-picks/" + self.pick_clock()(skew_ms=-2500)
        for port, path, reason in (
                ("discord", stale, "client-uid-required"),
                ("google", stale, "client-uid-required"),
                ("google", "/gmail.googleapis.com/gmail/v1/users/me/messages", "client-uid-required"),
                ("discord", "/api/v10/users/@me", "client-uid-required"),
                ("web", "/fetch", "client-uid-required"),
                ("connect", "/", "client-uid-required")):
            status, body = await self.request("POST" if path == stale else "GET", path, port=port, raw=b"", proof=False)
            self.assertEqual((status, json.loads(body)["error"]), (403, reason))
        self.assertFalse(self.seen)
        self.config["owner_proof"]["pick_clients"] = []
        _, body = await self.request("POST", stale, port="discord", raw=b"", proof=False)
        self.assertEqual(json.loads(body)["error"], "client-uid-required")

    async def test_the_tapped_answer_must_be_the_pressed_option_as_written(self):
        # The challenge of round 7: comparing with every backslash taken out let a pressed a\_b pass an answer a_b.
        self.open_card()
        self.card_answers["3010"]["components"][0]["components"][1]["components"][0]["content"] = (
            "**1.** read `https://discord.com/a\\_b`")
        foot = "\n-# \ubc84\ud2bc \u00b7 11. 7. 13:47"
        for answer, status in (("read `https://discord.com/a_b`", 403), ("read `https://discord.com/a\\_b`", 200)):
            with self.subTest(answer):
                self.service.taps.clear()
                self.press()
                self.assertEqual((await self.tap_update(f"\u2705 **Q13** \uc9c8\ubb38\n\u2192 **{answer}**{foot}"))[0], status)

    def test_the_answer_mark_scan_stays_linear_on_crafted_whitespace(self):
        # Review 4 of #370: the mark regex's overlapping whitespace runs backtracked quadratically on a line of spaces
        # with no middle dot, before the tap check and the 4000-character ceiling. The scan is a line parser now.
        crafted = ("\u2192\n-# " + " " * 50000, "\u2192\n-#" + "\t " * 25000 + "x", "\u2192\n" + "-# \u00a0" * 20000,
                   "\u2192\n" + "  -# ·\n" * 20000)
        for text in crafted:
            started = time.perf_counter()
            self.assertFalse(self.service.card_answer_text(text))
            # The behavior under test is the time itself: the old regex took minutes on these.
            self.assertLess(time.perf_counter() - started, 1.0)
        for text in (self.ANSWER, self.ANSWER.replace("-# \ubc84\ud2bc \u00b7", " \t-#\t \ubc84\ud2bc\t \u00b7"),
                     self.ANSWER.replace("\n-# ", "\r\n-#").replace("\ubc84\ud2bc \u00b7", "\ubc84\ud2bc\u00b7")):
            self.assertTrue(self.service.card_answer_text(text), text)
        for text in (self.ANSWER.replace("\u2192", "->"), self.ANSWER.replace("\ubc84\ud2bc", "\ub2f5\uae00"),
                     self.ANSWER.replace("-# ", "# "), self.ANSWER.replace(" \u00b7", "")):
            self.assertFalse(self.service.card_answer_text(text), text)

    async def test_a_url_in_the_owners_card_answer_is_an_owner_link_and_one_in_the_question_is_not(self):
        # Review 3 of #370: a card's text sits in its components, so the chosen answer is the owner's words.
        self.page("example.net", "/page", "chosen", content_type="text/plain")
        self.page("asked.example", "/q", "asked", content_type="text/plain")
        # Review 5: the question may hold a line that reads like an answer; the answer is the card's last one.
        self.answer_card(text="\u2705 **Q13** https://asked.example/q \uc77d\uc744\uae4c?\n\u2192 **https://asked.example/q**\n"
                              "\u2192 **https://example.net/page \uc77d\uc5b4**\n-# \ubc84\ud2bc \u00b7 11. 7. 13:47")
        status, body = await self.web("/fetch?url=" + quote("https://example.net/page", safe=""), origin=f"20/{CARD}")
        self.assertEqual(status, 200, body)
        self.assertIn("chosen", body.decode())
        status, body = await self.web("/fetch?url=" + quote("https://asked.example/q", safe=""), origin=f"20/{CARD}")
        self.assertEqual((status, json.loads(body)["error"]), (403, "url-without-source"))
        self.assertEqual([seen[0] for seen in self.web_seen], ["example.net"])

    async def test_a_question_holding_answer_like_lines_or_a_multiline_option_still_folds_on_the_owners_tap(self):
        # Review 5 of #370: the answer was cut at the first "\n→ **", inside such a question, so the real tap was refused.
        self.open_card()
        self.card_answers["3010"]["components"][0]["components"][2]["components"][0]["content"] = "**2.** \uc904 \ud558\ub098\n\uc904 \ub458"
        head = "\u2705 **Q13** \uc608:\n\u2192 **old**\n-# \ubc84\ud2bc \u00b7 1"
        foot = "\n-# \ubc84\ud2bc \u00b7 11. 7. 13:47"
        first, second = "\uc624\ub298 \uc0dd\uae34 \uba54\ubaa8 \uc5c6\ub294 \uac78 \ud734\uc9c0\ud1b5\uc73c\ub85c", "\uc904 \ud558\ub098\n\uc904 \ub458"
        for name, custom_id, text, status in (
                ("answer-like lines in the question", "q:Q13:0", f"{head}\n\u2192 **{first}**{foot}", 200),
                ("a two-line option", "q:Q13:1", f"\u2705 **Q13** \uc9c8\ubb38\n\u2192 **{second}**{foot}", 200),
                ("the pressed option only inside the question", "q:Q13:0",
                 f"\u2705 **Q13** x\n\u2192 **{first}**\n\u2192 **\ub458 \ub2e4 \ub454\ub2e4**{foot}", 403)):
            with self.subTest(name):
                self.service.taps.clear()
                self.press(custom_id=custom_id)
                self.assertEqual((await self.tap_update(text))[0], status)
        self.answer_card(text=f"{head}\n\u2192 **{first}**{foot}")
        status, _ = await self.request("DELETE", "/www.googleapis.com/calendar/v3/calendars/primary/events/e",
                                       origin=f"20/{CARD}")
        self.assertEqual(status, 200)

    async def test_a_repeated_tap_on_an_already_folded_card_updates_it_unchanged(self):
        self.answer_card("3010")
        self.press(interaction="556")
        self.assertEqual((await self.tap_update(interaction="556"))[0], 200)

    async def test_a_card_answer_counts_24_hours_from_the_cards_posting_whatever_its_edits(self):
        # Review 3 of #370: a later edit of the bot's own message moves edited_timestamp, never the id's time.
        old = snowflake(dt.timedelta(hours=25))
        self.answer_card(old)
        status, body = await self.basis(origin=f"20/{old}")
        self.assertEqual((status, json.loads(body)["error"]), (403, "owner-message-required"))
        self.assertFalse(self.writes())

    async def test_card_answers_off_refuses_a_stored_card_answer_and_keeps_typed_messages(self):
        self.answer_card()
        self.config["owner_proof"]["card_answers"] = False
        self.assertEqual((await self.basis(origin=f"20/{CARD}"))[0], 403)
        self.assertEqual((await self.request())[0], 200)

    async def run_dispatches(self, frames):
        # Exercise one session from READY through a reconnect, with no external gateway or credentials.
        writer = AsyncMock(spec=asyncio.StreamWriter)
        messages = [(1, json.dumps(frame).encode()) for frame in [*frames, {"op": 7}]]
        with patch.object(gate, "ws_open", return_value=(None, writer)), patch.object(gate, "ws_read", side_effect=messages):
            await self.service.gateway_session()

    async def test_mismatched_ready_only_rejects_the_intake_observer(self):
        ready = {"op": 0, "t": "READY", "d": {"application": {"id": "8"}, "user": {"id": "7"}}}
        self.open_card(CARD)
        interaction = {"op": 0, "t": "INTERACTION_CREATE", "d": {
            "id": snowflake(dt.timedelta(seconds=5)), "application_id": "7", "type": 3, "guild_id": "10", "channel_id": "20",
            "member": {"user": {"id": "1"}}, "message": self.card_answers[CARD], "data": {"component_type": 2, "custom_id": "q:Q13:0"}}}
        self.config["owner_proof"]["intake_picks"] = True
        with self.assertRaisesRegex(ValueError, "gateway identity mismatch"):
            await self.run_dispatches([ready, interaction])
        self.assertFalse(self.service.taps)
        self.assertFalse(self.service.records("card-receipts.jsonl"))
        self.config["owner_proof"]["intake_picks"] = False
        await self.run_dispatches([ready, interaction])
        self.assertTrue(await self.service.owner_tap(interaction["d"]["id"], [self.ANSWER]))
        self.assertFalse(self.service.records("card-receipts.jsonl"))

    async def test_corrupt_receipts_hold_pick_without_dropping_gateway(self):
        self.config["owner_proof"]["intake_picks"] = True
        self.open_card(CARD)
        path = self.state / "card-receipts.jsonl"
        path.write_text("{incomplete fixture\n")
        event = {"id": snowflake(dt.timedelta(seconds=5)), "application_id": "7", "type": 3, "guild_id": "10", "channel_id": "20",
                 "member": {"user": {"id": "1"}}, "message": self.card_answers[CARD], "data": {"component_type": 2, "custom_id": "q:Q13:0"}}
        later = {**event, "id": snowflake(dt.timedelta(seconds=2)), "type": 5, "data": {"custom_id": "m:Q13"}}
        with contextlib.redirect_stderr(io.StringIO()) as log:
            await self.run_dispatches([{"op": 0, "t": "READY", "d": {"application": {"id": "7"}, "user": {"id": "7"}}},
                                       {"op": 0, "t": "INTERACTION_CREATE", "d": event}, {"op": 0, "t": "INTERACTION_CREATE", "d": later}])
        self.assertIn("GATE_PICK error", log.getvalue().splitlines())
        self.assertNotIn("incomplete fixture", log.getvalue())
        self.assertIn(later["id"], self.service.taps)
        self.assertEqual(path.read_text(), "{incomplete fixture\n")
        self.assertEqual((await self.basis(origin=f"20/{CARD}"))[0], 403)
        self.assertFalse(self.writes())

    async def test_dashboard_button_is_not_a_question_pick(self):
        self.config["owner_proof"]["intake_picks"] = True
        self.answer_card(receipt=False, components=[{"type": 1, "components": [{"type": 2, "custom_id": "todo:42"}]}])
        status, body = await self.basis(origin=f"20/{CARD}")
        self.assertEqual((status, json.loads(body)["error"]), (403, "owner-message-required"))

    async def test_intake_profile_refuses_proxied_type_seven_fold(self):
        self.config["owner_proof"]["intake_picks"] = True
        self.open_card()
        self.press()
        status, body = await self.tap_update()
        self.assertEqual((status, json.loads(body)["error"]), (403, "card-answer-forged"))
        self.assertFalse(any("/interactions/" in path for _, path, *_ in self.seen))
        self.assertFalse(self.service.records("card-receipts.jsonl"))

    async def test_gate_owned_ask_end_to_end(self):
        channel = "20"
        self.bot_id = "7"
        self.service.ask_ready = True
        self.callback_status = 204
        self.config["owner_proof"].update(ask_clients=[os.getuid()], intake_picks=True, ask_app_id=self.bot_id, ask_channels=[channel])
        request = dict(channel_id=channel, qid="QG835", text="Proceed?", options=["Yes", "No"])
        async def post(payload):
            return await self.request("POST", "/_gate/ask", port="discord", proof=False, data=payload)
        with patch.object(gate, "caller_uid", return_value=999999):
            self.assertEqual((await post(request))[0], 403)
            for method, route in (("GET", "/_gate/ask"), ("POST", "/_gate/ask?x=1")):
                status, raw = await self.request(method, route, port="discord")
                self.assertEqual((status, json.loads(raw)["error"]), (403, "ask-client-required"))
        self.assertEqual((await post({**request, "channel_id": "99"}))[0], 403)
        with patch.object(self.service, "answer_worker") as worker:
            for qid in ("Q835", "QG0", "QG012", "QG1234567890"):
                self.assertEqual((await post({**request, "qid": qid}))[0], 400)
            worker.assert_not_awaited()
        for wrong in ({"options": ["A"] * 6}, {"token": "fixture"}, {"text": "x" * 301}):
            self.assertEqual((await post({**request, **wrong}))[0], 400)
        with patch.object(self.service, "answer_worker", return_value=b"USED\n"):
            self.assertEqual((await post(request))[0], 409)
        self.service.append("card-receipts.jsonl", dict(ts="2020-01-01T00:00:00+00:00", qid="QG836"))
        with patch.object(self.service, "answer_worker", return_value=b"OK\n"):
            self.assertEqual((await post({**request, "qid": "QG836"}))[0], 409)
            self.assertFalse(self.card_answers)
            status, raw = await post(request)
        self.assertEqual((status, json.loads(raw)), (200, {"message_id": CARD}))
        msg = self.card_answers[CARD]
        self.assertEqual(msg["author"]["id"], self.bot_id)
        cid = msg["components"][0]["components"][1]["accessory"]["custom_id"]
        self.assertEqual(cid, "q:QG835:0")
        status, raw = await self.basis(origin=f"{channel}/{CARD}")
        self.assertEqual((status, json.loads(raw)["error"]), (403, "owner-message-required"))
        async def press(user):
            d = {"id": snowflake(dt.timedelta(milliseconds=50)), "application_id": self.bot_id, "type": 3, "guild_id": "10",
                 "channel_id": channel, "member": {"user": {"id": user}}, "message": msg, "token": "fixture",
                 "data": {"component_type": 2, "custom_id": cid}}
            await self.run_dispatches([{"op": 0, "t": "READY", "d": {"application": {"id": self.bot_id}, "user": {"id": self.bot_id}}},
                                       {"op": 0, "t": "INTERACTION_CREATE", "d": d}])
            await asyncio.gather(*self.service.ask_tasks)
        await press("9")
        self.assertFalse(self.service.records("card-receipts.jsonl"))
        with patch.object(self.service, "answer_worker", new_callable=AsyncMock) as delivered, contextlib.redirect_stderr(io.StringIO()) as log:
            await press("1")
            self.assertIn("GATE_PICK recorded", log.getvalue().splitlines())
            delivered.assert_awaited_once()
            self.assertEqual(delivered.await_args.args[0]["answer"], f"[ANSWER card=QG835 q=Proceed? pick=1 Yes by=owner msg={CARD}]")
            self.assertEqual(json.loads((self.state / "ask-QG835.json").read_bytes())["delivery"], "ok")
            await press("1")
            delivered.assert_awaited_once()
        callbacks = [json.loads(body)["type"] for method, path, _, body in self.seen if "/interactions/" in path and method == "POST"]
        self.assertEqual(callbacks, [4, 7, 4])
        self.assertEqual((await self.basis(origin=f"{channel}/{CARD}"))[0], 200)
        self.service.ask_ready = True
        # No per-minute card limit (lead decision 2026-12-09): only a used question id is refused.
        self.assertEqual((await post(request))[0], 409)
        with patch.object(self.service, "answer_worker", return_value=b"OK\n"):
            for qid in range(837, 845):
                self.assertEqual((await post({**request, "qid": f"QG{qid}"}))[0], 200)

    async def test_release_ask_card_leaves_a_signed_owner_receipt_and_posts_nothing_else(self):
        # Decision of 2026-12-09: no visible message proves the press; the gate's receipt does.
        channel = "20"
        self.bot_id = "7"
        self.service.ask_ready = True
        self.callback_status = 204
        key, public = self.state / "receipt-key.pem", self.state / "receipt-pub.pem"
        subprocess.run(["openssl", "genpkey", "-algorithm", "ed25519", "-out", str(key)], check=True, capture_output=True)
        subprocess.run(["openssl", "pkey", "-in", str(key), "-pubout", "-out", str(public)], check=True, capture_output=True)
        self.config["owner_proof"].update(ask_clients=[os.getuid()], receipt_clients=[os.getuid()], intake_picks=True,
                                          ask_app_id=self.bot_id, ask_channels=[channel], release_receipt_key=str(key))
        request = dict(channel_id=channel, qid="QG900", text="Release v2 now?", options=["Release it", "Not today", "Drop it"],
                       meanings=["go", "later", "no"])

        async def post(payload):
            return await self.request("POST", "/_gate/ask", port="discord", proof=False, data=payload)

        async def read(route=f"/_gate/ask-receipt?message={CARD}", method="GET"):
            status, raw = await self.request(method, route, port="discord", proof=False, raw=b"")
            return status, json.loads(raw)
        with patch.object(self.service, "answer_worker", return_value=b"OK\n"):
            for wrong in ({"meanings": ["go", "later"]}, {"meanings": ["go", "yes", "no"]}, {"meanings": "go later no"},
                          {"meanings": []}, {"options": ["Release it", "Release it", "Drop it"]},
                          {"text": "[release-ask] Release v2 now?"}, {"options": ["[release-ask] go", "b", "c"]}):
                self.assertEqual((await post({**request, **wrong}))[0], 400, wrong)
            self.assertFalse(self.card_answers)
            status, raw = await post(request)
        self.assertEqual((status, json.loads(raw)), (200, {"message_id": CARD}))
        msg = self.card_answers[CARD]
        parts = msg["components"][0]["components"]
        self.assertEqual(parts[0]["content"], "<@1> **QG900** [release-ask] Release v2 now?")
        # The meanings stay in the card record; the card shows only the title and the options.
        self.assertEqual([p["type"] for p in parts], [10, 9, 9, 9])
        self.assertEqual([p["accessory"]["custom_id"] for p in parts if p["type"] == 9], ["q:QG900:0", "q:QG900:1", "q:QG900:2"])
        self.assertEqual(json.loads((self.state / "ask-QG900.json").read_bytes())["meanings"], ["go", "later", "no"])
        self.assertEqual(await read(), (404, {"error": "receipt-unknown"}))

        async def press(user, index):
            d = {"id": snowflake(dt.timedelta(milliseconds=50)), "application_id": self.bot_id, "type": 3, "guild_id": "10",
                 "channel_id": channel, "member": {"user": {"id": user}}, "message": msg, "token": "fixture",
                 "data": {"component_type": 2, "custom_id": f"q:QG900:{index}"}}
            await self.run_dispatches([{"op": 0, "t": "READY", "d": {"application": {"id": self.bot_id}, "user": {"id": self.bot_id}}},
                                       {"op": 0, "t": "INTERACTION_CREATE", "d": d}])
            await asyncio.gather(*self.service.ask_tasks)
            return d["id"]
        with patch.object(self.service, "answer_worker", new_callable=AsyncMock):
            await press("9", 0)
            self.assertFalse(self.service.records("card-receipts.jsonl"))
            self.assertEqual(await read(), (404, {"error": "receipt-unknown"}))
            interaction = await press("1", 1)
            await press("1", 0)
        [row] = self.service.records("card-receipts.jsonl")
        self.assertEqual((row["release_ask"], row["index"], row["meaning"], row["user"]), (True, 1, "later", "1"))
        sent = [(method, path, json.loads(body)) for method, path, _, body in self.seen if method in ("POST", "PATCH")]
        # Only the card post and the three callbacks: a refusal (ephemeral), the fold, a refusal. No follow-up message.
        self.assertEqual([body["type"] for _, path, body in sent if "/interactions/" in path], [4, 7, 4])
        self.assertEqual([path for _, path, _ in sent if "/interactions/" not in path], [f"/api/v10/channels/{channel}/messages"])
        fold = [body for _, path, body in sent if body.get("type") == 7][0]["data"]["components"][0]["components"]
        self.assertEqual(fold, [{"type": 10, "content": "✅ **QG900** [release-ask] Release v2 now?\n→ **2. Not today**"}])

        status, body = await read()
        self.assertEqual(status, 200)
        receipt = json.loads(body["receipt"])
        self.assertEqual(receipt, dict(v=1, kind="dori-gate/release-ask", card=CARD, channel=channel, guild="10", qid="QG900",
                                       index=1, meaning="later", presser="1", interaction=interaction, app=self.bot_id,
                                       ts=row["ts"]))
        self.assertEqual(body["receipt"], json.dumps(receipt, sort_keys=True, separators=(",", ":")))
        (self.state / "m").write_bytes(body["receipt"].encode())
        (self.state / "s").write_bytes(base64.b64decode(body["signature"]))
        verify = ["openssl", "pkeyutl", "-verify", "-pubin", "-inkey", str(public), "-rawin", "-in", str(self.state / "m"),
                  "-sigfile", str(self.state / "s")]
        self.assertEqual(subprocess.run(verify, capture_output=True).returncode, 0)
        (self.state / "m").write_bytes(body["receipt"].replace('"later"', '"go"').encode())
        self.assertNotEqual(subprocess.run(verify, capture_output=True).returncode, 0)

        for route in ("/_gate/ask-receipt", f"/_gate/ask-receipt?message={CARD}&x=1", "/_gate/ask-receipt?message=0",
                      f"/_gate/ask-receipt?card={CARD}"):
            self.assertEqual(await read(route), (400, {"error": "invalid-receipt-query"}), route)
        self.assertEqual((await read(method="POST"))[0], 404)
        with patch.object(gate, "caller_uid", return_value=999999):
            self.assertEqual(await read(), (403, {"error": "receipt-client-required"}))
        self.config["owner_proof"]["release_receipt_key"] = str(self.state / "missing.pem")
        self.assertEqual(await read(), (503, {"error": "release-receipt-unavailable"}))

    async def test_a_plain_gate_card_answer_has_no_release_receipt(self):
        self.config["owner_proof"].update(ask_app_id="7", ask_channels=["20"], receipt_clients=[os.getuid()])
        self.open_card(CARD)
        self.callback_status = 204
        (self.state / "ask-QG16.json").write_text(json.dumps(dict(id="QG16", question="Release now?", options=["Yes"],
                                                                    channel="20", messageId=CARD)))
        event = dict(id=snowflake(dt.timedelta(milliseconds=50)), type=3, application_id="7", guild_id="10", channel_id="20",
                     message=self.card_answers[CARD], member={"user": {"id": "1"}}, token="fixture",
                     data={"component_type": 2, "custom_id": "q:QG16:0"})
        with patch.object(self.service, "answer_worker", new_callable=AsyncMock):
            await self.service.ask_click(event, "7")
        [row] = self.service.records("card-receipts.jsonl")
        self.assertNotIn("release_ask", row)
        status, raw = await self.request("GET", f"/_gate/ask-receipt?message={CARD}", port="discord", proof=False, raw=b"")
        self.assertEqual((status, json.loads(raw)), (404, {"error": "receipt-unknown"}))

    async def test_a_root_run_card_is_a_release_ask_so_the_owners_go_leaves_its_receipt(self):
        # QG654 (2026-12-12): a ROOT-RUN card posted without meanings recorded the owner's press as a plain card answer,
        # so root.run and /_gate/ask-receipt (release_ask rows only) found no press. Refused at posting instead.
        channel = "20"
        self.bot_id = "7"
        self.service.ask_ready = True
        key = self.state / "receipt-key.pem"
        subprocess.run(["openssl", "genpkey", "-algorithm", "ed25519", "-out", str(key)], check=True, capture_output=True)
        self.config["owner_proof"].update(ask_clients=[os.getuid()], receipt_clients=[os.getuid()], intake_picks=True,
                                          ask_app_id=self.bot_id, ask_channels=[channel], release_receipt_key=str(key))
        text = "Tidy root once. ROOT-RUN path=/home/u/tidy.sh sha256=" + "a" * 64
        request = dict(channel_id=channel, qid="QG901", text=text, options=["Run it", "Cancel"])

        async def post(payload):
            status, raw = await self.request("POST", "/_gate/ask", port="discord", proof=False, data=payload)
            return status, json.loads(raw)
        with patch.object(self.service, "answer_worker", return_value=b"OK\n"):
            for wrong in ({}, {"meanings": ["later", "no"]}):
                self.assertEqual(await post({**request, **wrong}), (400, {"error": "root-run-needs-go-meaning"}), wrong)
            self.assertFalse(self.card_answers)
            self.assertFalse((self.state / "ask-QG901.json").exists())
            self.assertEqual(await post({**request, "meanings": ["go", "no"]}), (200, {"message_id": CARD}))
        msg = self.card_answers[CARD]
        real = self.service.fetch

        async def fetch(method, url, *args, **kwargs):
            if "/interactions/" in url:
                raise TimeoutError  # the 3 s callback is lost; the card is folded by an edit
            return await real(method, url, *args, **kwargs)
        press = {"id": snowflake(dt.timedelta(milliseconds=50)), "application_id": self.bot_id, "type": 3, "guild_id": "10",
                 "channel_id": channel, "member": {"user": {"id": "1"}}, "message": msg, "token": "fixture",
                 "data": {"component_type": 2, "custom_id": "q:QG901:0"}}
        with (patch.object(self.service, "fetch", side_effect=fetch),
              patch.object(self.service, "answer_worker", side_effect=gate.Refused("ask-worker-unavailable", 503)),
              contextlib.redirect_stderr(io.StringIO()) as log):
            await self.run_dispatches([{"op": 0, "t": "READY", "d": {"application": {"id": self.bot_id}, "user": {"id": self.bot_id}}},
                                       {"op": 0, "t": "INTERACTION_CREATE", "d": press}])
            await asyncio.gather(*self.service.ask_tasks)
        # The press is recorded; only the hand-off to the intake failed, and the journal says which.
        lines = log.getvalue().splitlines()
        self.assertIn("GATE_PICK recorded", lines)
        self.assertIn("GATE_ASK delivery-failed QG901", lines)
        self.assertNotIn("GATE_ASK answer-failed", lines)
        status, raw = await self.request("GET", f"/_gate/ask-receipt?message={CARD}", port="discord", proof=False, raw=b"")
        self.assertEqual(status, 200)
        receipt = json.loads(json.loads(raw)["receipt"])
        self.assertEqual((receipt["qid"], receipt["meaning"], receipt["presser"]), ("QG901", "go", "1"))
        self.assertEqual(json.loads((self.state / "ask-QG901.json").read_bytes())["delivery"], "failed")

    async def test_a_gate_card_shows_how_it_ended(self):
        # Owner Q1114 (2026-12-26): QG851 kept its ✅ though its run failed, and QG850 kept live buttons once not needed.
        channel, root = "20", 0
        self.bot_id, self.service.ask_ready, self.callback_status = "7", True, 204
        self.config["owner_proof"].update(ask_clients=[os.getuid()], intake_picks=True, ask_app_id="7", ask_channels=[channel])

        async def call(route, payload, uid=None):
            with patch.object(gate, "caller_uid", return_value=os.getuid() if uid is None else uid):
                status, raw = await self.request("POST", route, port="discord", proof=False, data=payload)
            return status, json.loads(raw).get("error")

        async def ask(qid, text="Proceed?"):
            self.service.ask_ready = True  # each press below ends its gateway session
            with patch.object(self.service, "answer_worker", return_value=b"OK\n"):
                self.assertEqual(await call("/_gate/ask", dict(channel_id=channel, qid=qid, text=text, options=["Run it", "Cancel"],
                                                               meanings=["go", "no"])), (200, None))

        async def press(qid, index):
            event = {"id": snowflake(dt.timedelta(milliseconds=50)), "application_id": "7", "type": 3, "guild_id": "10",
                     "channel_id": channel, "member": {"user": {"id": "1"}}, "message": self.card_answers[CARD], "token": "fixture",
                     "data": {"component_type": 2, "custom_id": f"q:{qid}:{index}"}}
            with patch.object(self.service, "answer_worker", new_callable=AsyncMock):
                await self.run_dispatches([{"op": 0, "t": "READY", "d": {"application": {"id": "7"}, "user": {"id": "7"}}},
                                           {"op": 0, "t": "INTERACTION_CREATE", "d": event}])
                await asyncio.gather(*self.service.ask_tasks)

        def result(qid, outcome, uid=None, line="작업이 오류로 멈췄어(코드 1)"):
            return call("/_gate/ask-result", dict(qid=qid, outcome=outcome, line=line), uid)

        def shown():
            [body] = [json.loads(body) for method, path, _, body in self.seen if method == "PATCH" and path.endswith(f"/messages/{CARD}")][-1:]
            [box] = body["components"]
            [text] = box["components"]  # one text and no button, the shape card readers take
            return text["content"]

        root_run = "Tidy once. ROOT-RUN path=/home/u/tidy.sh sha256=" + "a" * 64
        for wordless in (root_run.removeprefix("Tidy once. "), "Tidy once. ROOT-RUN path=/home/u/tidy.sh"):
            self.assertEqual(await call("/_gate/ask", dict(channel_id=channel, qid="QG910", text=wordless, options=["Run it", "Cancel"],
                                                           meanings=["go", "no"])), (400, "root-run-needs-plain-words"))
        await ask("QG910", root_run)
        opened = json.dumps(self.card_answers[CARD]["components"], ensure_ascii=False)
        self.assertEqual(await result("QG910", "done", root), (409, "ask-not-approved"))  # nobody pressed yet
        await press("QG910", 0)
        self.assertEqual(await result("QG910", "done", 999999), (403, "ask-client-required"))
        self.assertEqual(await result("QG910", "done"), (403, "root-run-result-is-the-executors"))
        self.assertEqual(await result("QG910", "failed", root), (200, None))
        self.assertNotIn("ROOT-RUN", opened)  # the owner reads the plain words; the executor reads the record
        self.assertIn("**QG910** [release-ask] Tidy once.", opened)
        self.assertEqual(json.loads((self.state / "ask-QG910.json").read_bytes())["question"], root_run)
        self.assertEqual(shown(), "❗ **QG910** [release-ask] Tidy once.\n→ **1. Run it**\n**실행 실패** · 작업이 오류로 멈췄어(코드 1)")
        self.assertEqual(await result("QG910", "done", root, "끝까지 돌았어"), (200, None))
        self.assertEqual(shown(), "✅ **QG910** [release-ask] Tidy once.\n→ **1. Run it**\n**실행 완료** · 끝까지 돌았어")
        self.assertEqual(await result("QG910", "withdrawn"), (409, "ask-already-answered"))
        self.assertEqual(self.service.records("card-receipts.jsonl")[0]["meaning"], "go")

        await ask("QG911")
        await press("QG911", 1)
        self.assertEqual(await result("QG911", "done"), (409, "ask-not-approved"))  # the owner picked no

        await ask("QG912")
        with patch.object(gate, "ASK_EDIT_WAITS", (0, 0)):
            with patch.object(self.service, "bot_call", return_value=(429, {}, b"")) as edits:
                self.assertEqual(await result("QG912", "withdrawn"), (502, "ask-result-not-shown"))
                self.assertEqual(edits.await_count, 3)
            with patch.object(self.service, "bot_call", return_value=(404, {}, b"")) as edits:
                self.assertEqual(await result("QG912", "withdrawn"), (502, "ask-result-not-shown"))
                self.assertEqual(edits.await_count, 1)
        await press("QG912", 0)  # withdrawn though Discord still shows its buttons: no answer, no receipt
        self.assertNotIn("answer", json.loads((self.state / "ask-QG912.json").read_bytes()))
        self.assertEqual(len(self.service.records("card-receipts.jsonl")), 2)
        self.assertEqual(await result("QG912", "withdrawn", line="다른 카드로 처리"), (200, None))
        self.assertEqual(shown(), "💤 **QG912** [release-ask] Proceed?\n**답 없이 닫음** · 다른 카드로 처리")

        self.assertEqual(await result("QG999", "failed"), (404, "ask-unknown"))
        for wrong in (("QG910", "ok", "x"), ("Q910", "failed", "x"), ("QG910", "failed", "<@1> x"), ("QG910", "failed", "")):
            self.assertEqual(await result(wrong[0], wrong[1], line=wrong[2]), (400, "invalid-ask-result"), wrong)

    async def test_ask_clients_do_not_claim_an_ordinary_intake_card(self):
        self.config["owner_proof"].update(ask_clients=[os.getuid()], ask_app_id="7", intake_picks=True)
        self.open_card(CARD)
        # A matching QID alone isn't ownership: the gate ask and intake messages differ.
        (self.state / "ask-Q13.json").write_text(json.dumps({"messageId": "987"}))
        event = {"id": snowflake(dt.timedelta(seconds=1)), "type": 3, "application_id": "7", "guild_id": "10",
                 "channel_id": "20", "message": self.card_answers[CARD], "member": {"user": {"id": "1"}},
                 "data": {"component_type": 2, "custom_id": "q:Q13:0"}}
        frames = [{"op": 0, "t": "READY", "d": {"application": {"id": "7"}, "user": {"id": "7"}}},
                  {"op": 0, "t": "INTERACTION_CREATE", "d": event}]
        with contextlib.redirect_stderr(io.StringIO()) as log:
            await self.run_dispatches(frames)
        self.assertIn("GATE_PICK recorded", log.getvalue().splitlines())
        row, = self.service.records("card-receipts.jsonl")
        self.assertEqual((row["interaction"], row["message"], row["qid"]), (event["id"], CARD, "Q13"))
        self.config["owner_proof"]["intake_picks"] = False
        event["id"] = snowflake(dt.timedelta(milliseconds=50))
        await self.run_dispatches(frames)
        self.assertTrue(await self.service.owner_tap(event["id"], [self.ANSWER]))

    async def test_a_late_or_lost_owner_press_on_a_gate_card_is_still_the_answer(self):
        # Lead decision 2026-12-09: Discord's 3 s ACK only decides callback or card edit; the owner's press is the answer.
        self.config["owner_proof"].update(ask_app_id="7", ask_channels=["20"])
        self.open_card(CARD)
        path = self.state / "ask-QG13.json"
        real = self.service.fetch

        def press(user, ago):
            return {"id": snowflake(ago), "type": 3, "application_id": "7", "guild_id": "10", "channel_id": "20",
                    "message": self.card_answers[CARD], "member": {"user": {"id": user}}, "token": "fixture",
                    "data": {"component_type": 2, "custom_id": "q:QG13:0"}}
        for name, ago, lose, fold, lost in (
                ("pressed after the ACK window", dt.timedelta(seconds=40), False, True, TimeoutError),
                ("the callback answer lost", dt.timedelta(milliseconds=100), True, True, TimeoutError),
                ("the callback refused upstream", dt.timedelta(milliseconds=100), True, True,
                 gate.Refused("upstream-unavailable", 502)),
                ("the callback and the edit both lost", dt.timedelta(seconds=40), True, False, TimeoutError)):
            with self.subTest(name):
                path.write_text(json.dumps(dict(id="QG13", question="Proceed?", options=["Yes"], channel="20", messageId=CARD)))
                (self.state / "card-receipts.jsonl").unlink(missing_ok=True)
                self.seen.clear()

                async def fetch(method, url, *args, **kwargs):
                    if lose and "/interactions/" in url:
                        raise lost
                    if lose and not fold:
                        raise TimeoutError
                    return await real(method, url, *args, **kwargs)
                with (patch.object(self.service, "fetch", side_effect=fetch),
                      patch.object(self.service, "answer_worker", new_callable=AsyncMock) as delivered,
                      contextlib.redirect_stderr(io.StringIO()) as log):
                    await self.service.ask_click(press("9", ago), "7")
                    self.assertFalse(self.service.records("card-receipts.jsonl"))
                    await self.service.ask_click(press("1", ago), "7")
                delivered.assert_awaited_once()
                [row] = self.service.records("card-receipts.jsonl")
                self.assertEqual((row["message"], row["answer"], row["user"]), (CARD, "Yes", "1"))
                self.assertIn("answer", json.loads(path.read_bytes()))
                self.assertEqual([p for m, p, *_ in self.seen if m == "PATCH"],
                                 [f"/api/v10/channels/20/messages/{CARD}"] if fold else [])
                self.assertEqual("GATE_ASK fold-failed QG13" in log.getvalue(), not fold)
                self.assertFalse(any("/interactions/" in p for _, p, *_ in self.seen))

    async def test_an_ask_card_an_older_gate_left_uncertain_is_answered_once_after_the_upgrade(self):
        # The v6 gate dropped the "uncertain" guard: a press on such a card is the owner's answer, recorded once.
        self.config["owner_proof"].update(ask_app_id="7", ask_channels=["20"])
        self.open_card(CARD)
        path = self.state / "ask-QG15.json"
        path.write_text(json.dumps(dict(id="QG15", question="Proceed?", options=["Yes"], channel="20", messageId=CARD,
                                        uncertain=dict(interaction="1", pick=1, ts="2026-12-08T00:00:00+00:00"))))

        def press():
            return {"id": snowflake(dt.timedelta(milliseconds=100)), "type": 3, "application_id": "7", "guild_id": "10",
                    "channel_id": "20", "message": self.card_answers[CARD], "member": {"user": {"id": "1"}},
                    "token": "fixture", "data": {"component_type": 2, "custom_id": "q:QG15:0"}}
        self.callback_status = 204
        with patch.object(self.service, "answer_worker", new_callable=AsyncMock) as delivered:
            await self.service.ask_click(press(), "7")
            await self.service.ask_click(press(), "7")
        delivered.assert_awaited_once()
        [row] = self.service.records("card-receipts.jsonl")
        self.assertEqual((row["qid"], row["answer"], row["user"]), ("QG15", "Yes", "1"))
        self.assertIn("answer", json.loads(path.read_bytes()))

    async def test_a_press_after_the_cards_proof_window_is_not_delivered(self):
        # Review of #612 @23e2c91f: a late press counts while the card can be cited, max_age_hours from its posting.
        self.config["owner_proof"].update(ask_app_id="7", ask_channels=["20"])
        old = snowflake(dt.timedelta(hours=25))
        self.open_card(old)
        path = self.state / "ask-QG14.json"
        path.write_text(json.dumps(dict(id="QG14", question="Proceed?", options=["Yes"], channel="20", messageId=old)))
        event = {"id": snowflake(dt.timedelta(seconds=1)), "type": 3, "application_id": "7", "guild_id": "10",
                 "channel_id": "20", "message": self.card_answers[old], "member": {"user": {"id": "1"}},
                 "token": "fixture", "data": {"component_type": 2, "custom_id": "q:QG14:0"}}
        with patch.object(self.service, "answer_worker", new_callable=AsyncMock) as delivered:
            await self.service.ask_click(event, "7")
            delivered.assert_not_awaited()
        self.assertNotIn("answer", json.loads(path.read_bytes()))
        self.assertFalse(self.service.records("card-receipts.jsonl"))
        self.assertEqual([json.loads(b)["type"] for m, p, _, b in self.seen if "/interactions/" in p], [4])

    async def test_failed_worker_leaves_answer_and_receipt_without_redelivery(self):
        self.config["owner_proof"].update(ask_app_id="7", ask_channels=["20"])
        self.open_card(CARD)
        self.callback_status = 204
        path = self.state / "ask-QG8.json"
        path.write_text(json.dumps(dict(id="QG8", question="Proceed?", options=["Yes"], channel="20", messageId=CARD)))
        event = dict(id=snowflake(dt.timedelta(milliseconds=50)), type=3, application_id="7", guild_id="10",
                     channel_id="20", message=self.card_answers[CARD], member={"user": {"id": "1"}},
                     token="fixture", data={"component_type": 2, "custom_id": "q:QG8:0"})
        with patch.object(self.service, "answer_worker", side_effect=OSError) as worker:
            await self.service.ask_click(event, "7")
            await self.service.ask_click(event, "7")
            worker.assert_awaited_once()
        card = json.loads(path.read_bytes())
        self.assertEqual(card["delivery"], "failed")
        self.assertIn("pick=1 Yes", card["answer"])
        receipt, = self.service.records("card-receipts.jsonl")
        self.assertEqual((receipt["qid"], receipt["interaction"]), ("QG8", event["id"]))

    async def test_the_gateway_session_identifies_and_records_each_tap(self):
        # A fake Discord gateway: HELLO, then READY and one INTERACTION_CREATE after the gate identifies.
        identified = asyncio.get_running_loop().create_future()
        dispatch = self.pick_clock()
        sent = asyncio.get_running_loop().create_future()
        self.open_card(CARD)

        def frame(event):
            data = json.dumps(event).encode()
            return bytes([0x81, 126]) + len(data).to_bytes(2, "big") + data if len(data) >= 126 else bytes([0x81, len(data)]) + data

        async def gateway(reader, writer):
            head = (await reader.readuntil(b"\r\n\r\n")).decode()
            key = re.search(r"(?i)sec-websocket-key: (\S+)", head)[1]
            accept = base64.b64encode(hashlib.sha1((key + gate.WS_GUID).encode()).digest()).decode()
            writer.write(f"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                         f"Sec-WebSocket-Accept: {accept}\r\n\r\n".encode() + frame({"op": 10, "d": {"heartbeat_interval": 41250}}))
            opcode, payload = await gate.ws_read(reader)
            identified.set_result(json.loads(payload))
            interaction = dispatch()
            sent.set_result(interaction)
            writer.write(frame({"op": 0, "s": 1, "t": "READY", "d": {"application": {"id": "7"}, "user": {"id": "7"}}}) + frame({"op": 0, "s": 2, "t": "INTERACTION_CREATE", "d": {
                "id": interaction, "type": 3, "channel_id": "20", "member": {"user": {"id": "1"}},
                "guild_id": "10", "application_id": "7", "token": "fixture-token",
                "message": self.card_answers[CARD], "data": {"custom_id": "q:Q13:0", "component_type": 2}}}))
            await writer.drain()
            with contextlib.suppress(asyncio.IncompleteReadError, ConnectionError):
                await reader.read()
        server = await asyncio.start_server(gateway, "127.0.0.1", 0)
        self.addCleanup(server.close)
        config = json.loads(json.dumps(self.config))
        config["owner_proof"]["intake_picks"] = True
        config["owner_proof"]["gateway_url"] = f"ws://127.0.0.1:{server.sockets[0].getsockname()[1]}/?v=10&encoding=json"
        config["listen"] = dict(connect=0, google=0, discord=0)
        service = gate.Gate(config)
        service.gateway_refused = "close 4004, the bot token is not accepted"
        seen = asyncio.Event()
        original = service.saw_interaction
        service.saw_interaction = lambda event, app: (original(event, app), seen.set())
        await service.start()
        self.addAsyncCleanup(service.close)
        hello = await asyncio.wait_for(identified, 5)
        self.assertEqual((hello["op"], hello["d"]["token"], hello["d"]["intents"]), (2, "MTIz.fake.fake", 0))
        await asyncio.wait_for(seen.wait(), 5)
        self.assertEqual((len(service.gateway_identifies), service.gateway_refused), (1, ""))
        interaction = sent.result()
        self.assertEqual({k: v for k, v in service.taps[interaction].items() if k != "at"},
                         {"user": "1", "kind": 3, "component": 2, "custom_id": "q:Q13:0", "message": CARD,
                          "channel": "20", "author": "7", "parts": self.card_answers[CARD]["components"][0]["components"]})
        [receipt] = service.records("card-receipts.jsonl")
        self.assertEqual((receipt["interaction"], receipt["application"], receipt["guild"]), (interaction, "7", "10"))
        self.assertFalse(any("/interactions/" in path for _, path, *_ in self.seen))
        # A different gate instance reading only the private durable state accepts the basis.
        self.assertEqual((await self.request(origin=f"20/{CARD}"))[0], 200)

    async def gateway_day(self, session, on_sleep=lambda now: None):
        """gateway_loop over one virtual day: the session's attempts by time, and what the loop printed."""
        clock, tries, service = [0.0], [], self.service

        async def sleep(seconds):
            clock[0] += seconds
            on_sleep(clock[0])
            if clock[0] >= 86400:
                raise asyncio.CancelledError

        async def attempt():
            tries.append(clock[0])
            service.gateway_identifies.append(clock[0])
            await session(len(tries))
        err = io.StringIO()
        with (patch.object(gate, "asyncio", SimpleNamespace(**{**vars(asyncio), "sleep": sleep})),
              patch.object(gate, "time", SimpleNamespace(monotonic=lambda: clock[0])),
              patch.object(service, "gateway_session", attempt), contextlib.redirect_stderr(err),
              self.assertRaises(asyncio.CancelledError)):
            await service.gateway_loop()
        return tries, err.getvalue()

    async def test_a_refused_gateway_token_is_tried_slowly_and_told_once(self):
        async def refused(_):
            raise gate.GatewayRefused("close 4004, the bot token is not accepted")
        tries, said = await self.gateway_day(refused)
        self.assertEqual([b - a for a, b in zip(tries, tries[1:])][:6], [300, 600, 1200, 2400, 3600, 3600])
        self.assertLess(len(tries), 30)
        self.assertEqual(said.count("GATE_GATEWAY_REFUSED"), 1)
        self.assertEqual(self.service.gateway_refused, "close 4004, the bot token is not accepted")

    async def test_only_a_refused_token_asks_for_a_new_token(self):
        for error, advice in (("close 4004, the bot token is not accepted", "Put a working token"),
                              ("close 4012, the connection itself is not accepted", "update the gate")):
            async def refused(_, error=error):
                raise gate.GatewayRefused(error)
            with self.subTest(error=error):
                self.service.gateway_refused = ""
                self.assertIn(advice, (await self.gateway_day(refused))[1])

    async def test_a_new_token_file_ends_the_refused_wait_at_once(self):
        token = Path(self.config["owner_proof"]["token_file"])

        async def session(count):
            if count == 1:
                raise gate.GatewayRefused("close 4004, the bot token is not accepted")
            raise asyncio.CancelledError
        tries, _ = await self.gateway_day(session, lambda now: now == 60 and token.write_text("MTIz.new.token.longer"))
        self.assertEqual(tries, [0, 60])

    async def test_gateway_sessions_that_keep_ending_stay_far_below_discords_daily_identifies(self):
        async def ends(_):
            return  # Discord's reconnect or invalid-session request, right after the identify
        tries, said = await self.gateway_day(ends)
        self.assertEqual([b - a for a, b in zip(tries, tries[1:])][:9], [5] * 9)
        self.assertLess(len(tries), 350)
        self.assertEqual(said.splitlines()[0].split()[0], "GATE_GATEWAY_THROTTLED")
        self.assertLess(said.count("GATE_GATEWAY_THROTTLED"), 25)  # once per throttled stretch, not per try

    async def test_a_4004_close_from_discord_is_a_refusal_and_any_other_close_is_not(self):
        for code, error in ((4004, gate.GatewayRefused), (4014, gate.GatewayRefused), (4000, ConnectionResetError)):
            writer = AsyncMock(spec=asyncio.StreamWriter)
            with (self.subTest(code=code), patch.object(gate, "ws_open", return_value=(None, writer)),
                  patch.object(gate, "ws_read", return_value=(8, code.to_bytes(2, "big") + b"closed")),
                  self.assertRaises(error)):
                await self.service.gateway_session()

    async def test_calendar_notifications_are_disabled(self):
        status, _ = await self.request(path="/www.googleapis.com/calendar/v3/calendars/primary/events?sendUpdates=all&sendNotifications=true")
        self.assertEqual(status, 200)
        query = parse_qs(urlsplit(self.writes()[-1][1]).query)
        self.assertEqual(query["sendUpdates"], ["none"])
        self.assertEqual(query["sendNotifications"], ["false"])

    async def test_external_attendee_is_parked_without_upstream_write(self):
        self.approval()
        status, content = await self.request(data={"summary": "Invite", "attendees": [{"email": "outside@example.net"}]})
        self.assertEqual(status, 202)
        self.assertEqual(json.loads(content)["status"], "pending_approval")
        self.assertTrue(self.cards)
        self.assertFalse(self.writes())

    async def test_a_card_for_a_channel_request_hangs_a_thread_on_the_owners_message(self):
        # Given / When: the owner asked in the approval channel itself.
        self.approval()
        await self.request(data={"summary": "Invite", "attendees": [{"email": "outside@example.net"}]})
        entry = self.service.pending()[0]
        # Then: the card sits in the thread on his message (thread id == message id).
        self.assertEqual(self.created_threads, ["/channels/20/messages/100/threads"])
        self.assertEqual(self.thread_names, ["🔔 🔐 일정 초대 · Invite"])
        self.assertEqual((entry["channel"], self.card_channels[entry["message"]]), ("100", "100"))

    async def test_a_card_for_a_request_inside_a_thread_stays_in_that_thread(self):
        # Given / When: the owner's request was written inside a thread under the approval channel.
        self.approval()
        await self.request(data={"summary": "Invite", "attendees": [{"email": "outside@example.net"}]},
                           origin="555/100")
        entry = self.service.pending()[0]
        # Then: no new thread; the card and later its result live in that thread.
        self.assertEqual(self.created_threads, [])
        self.assertEqual(self.card_channels[entry["message"]], "555")
        self.approve()
        await self.service.poll_approvals()
        self.assertTrue(self.cards[entry["message"]].startswith("✅ 실행됨"))

    def dori_thread(self, thread, name, owner="7"):
        """A thread a Dori bot (or, with owner="1", the owner) opened before any card, as `dori thread open --from`."""
        self.thread_meta[thread] = {"id": thread, "type": 11, "parent_id": "20", "guild_id": "10",
                                    "owner_id": owner, "name": name}

    async def test_a_card_joining_a_thread_a_dori_opened_gives_it_the_waiting_mark_and_the_card_kind(self):
        # 2026-11-04 05:28Z: a Dori opened "🔔 문의 답장" on the owner's message, the card joined it
        # and the name stayed without the kind, so the owner could not tell a card waits there.
        for origin, thread in (("20/100", "100"), ("556/100", "556")):
            with self.subTest(origin=origin):
                self.thread_meta.clear()
                self.thread_patches.clear()
                self.dori_thread(thread, "🔔 문의 답장")
                self.approval()
                await self.request(data={"summary": "Invite", "attendees": [{"email": "outside@example.net"}]},
                                   origin=origin)
                entry = self.service.pending()[-1]
                self.assertEqual(self.created_threads, [])
                self.assertEqual(self.card_channels[entry["message"]], thread)
                self.assertEqual(self.thread_patches, [(thread, {"name": "🔔 🔐 문의 답장", "archived": False})])
                self.approve()
                await self.service.poll_approvals()
                self.assertEqual(self.thread_patches[-1], (thread, {"name": "✅ 🔐 문의 답장", "archived": True}))

    async def test_a_joined_thread_already_named_right_or_opened_by_the_owner_keeps_its_name(self):
        for name, owner in (("🔔 🔐 문의 답장", "7"), ("🔔 ✉️ 문의 답장", "7"), ("📌 📬 Digest", "7"),
                            ("형의 요청", "1")):
            with self.subTest(name=name, owner=owner):
                self.thread_meta.clear()
                self.thread_patches.clear()
                for card in (self.state / "pending").glob("*.json"):
                    card.unlink()  # else the next card joins the last one's thread (#319) and never looks at the name
                self.dori_thread("100", name, owner)
                self.approval()
                await self.request(data={"summary": "Invite", "attendees": [{"email": "outside@example.net"}]})
                self.assertEqual(self.card_channels[self.service.pending()[-1]["message"]], "100")
                self.assertEqual(self.thread_patches, [])

    async def test_a_card_joining_a_card_thread_marked_otherwise_sets_its_bell_and_its_end_releases_it(self):
        # 2026-11-12 (review 8 of #467): "🔄 ✉️ Reply" kept its name when a card joined, so the owner saw no 🔔 for it,
        # and a 🔔 the gate set in a thread it did not name was never released when the card ended.
        self.dori_thread("100", "🔄 ✉️ Reply")
        self.approval()
        await self.request(data={"summary": "Invite", "attendees": [{"email": "outside@example.net"}]})
        self.assertEqual(self.thread_patches, [("100", {"name": "🔔 ✉️ Reply", "archived": False})])
        self.approve()
        await self.service.poll_approvals()
        self.assertEqual(self.thread_patches[-1], ("100", {"name": "✅ ✉️ Reply", "archived": True}))

    async def test_a_failed_release_of_the_gates_bell_is_tried_again_on_the_next_poll(self):
        # review 9 of #467: the record went before the rename, so a 429 lost the 🔔 the gate had set for good
        self.dori_thread("100", "🔄 ✉️ Reply")
        self.approval()
        await self.request(data={"summary": "Invite", "attendees": [{"email": "outside@example.net"}]})
        self.approve()
        self.patch_failures = [429]
        await self.service.poll_approvals()
        self.assertEqual(self.thread_meta["100"]["name"], "🔔 ✉️ Reply")
        await self.service.poll_approvals()
        self.assertEqual(self.thread_patches[-1], ("100", {"name": "✅ ✉️ Reply", "archived": True}))
        self.assertEqual(self.service.thread_marks(), {})

    async def test_a_release_whose_first_lookup_fails_is_tried_again_on_the_next_poll(self):
        # review 10 of #467: the closing was recorded only after the thread lookup, so a failed lookup lost it
        self.dori_thread("100", "🔄 ✉️ Reply")
        self.approval()
        await self.request(data={"summary": "Invite", "attendees": [{"email": "outside@example.net"}]})
        self.approve()
        real_call, failed = self.service.bot_call, []

        async def call(method, path, data=None, file=None):
            if method == "GET" and path == "/channels/100" and not failed:
                failed.append(path)
                return 503, {}, b"{}"
            return await real_call(method, path, data)

        self.service.bot_call = call
        await self.service.poll_approvals()
        self.assertEqual((failed, self.thread_meta["100"]["name"]), (["/channels/100"], "🔔 ✉️ Reply"))
        await self.service.poll_approvals()
        self.assertEqual(self.thread_patches[-1], ("100", {"name": "✅ ✉️ Reply", "archived": True}))
        self.assertEqual(self.service.thread_marks(), {})

    async def test_a_bell_another_writer_set_is_left_when_the_gate_card_ends(self):
        self.dori_thread("100", "🔔 ✉️ Reply")
        self.approval()
        await self.request(data={"summary": "Invite", "attendees": [{"email": "outside@example.net"}]})
        self.approve()
        await self.service.poll_approvals()
        self.assertEqual(self.thread_patches, [])

    async def test_a_joined_archived_dori_thread_is_unarchived_by_the_rename(self):
        # Discord renames an archived thread only together with archived: false.
        self.dori_thread("100", "✉️ 문의 답장")
        self.thread_meta["100"]["thread_metadata"] = {"archived": True}
        self.approval()
        await self.request(data={"summary": "Invite", "attendees": [{"email": "outside@example.net"}]})
        self.assertEqual(self.thread_meta["100"]["name"], "🔔 ✉️ 문의 답장")

    async def test_an_unreadable_joined_thread_is_logged_and_the_card_still_goes_in(self):
        self.dori_thread("556", "🔔 문의 답장")
        self.approval()
        self.thread_meta["100"] = {"id": "100"}  # Discord says the message has a thread ...
        real_call = self.service.bot_call

        async def call(method, path, data=None, file=None):  # ... but reading it fails
            if method == "GET" and path == "/channels/100":
                return 503, {}, b"{}"
            return await real_call(method, path, data)

        self.service.bot_call = call
        with contextlib.redirect_stderr(io.StringIO()) as err:
            await self.request(data={"summary": "Invite", "attendees": [{"email": "outside@example.net"}]})
        self.assertIn("GATE_CARD_THREAD_RENAME_FAILED", err.getvalue())
        self.assertEqual(self.card_channels[self.service.pending()[-1]["message"]], "100")
        self.assertEqual(self.thread_patches, [])

    async def test_a_card_for_a_request_elsewhere_opens_its_own_thread(self):
        # Given / When: the owner's message lives in another channel of his server.
        self.approval()
        await self.request(data={"summary": "Invite", "attendees": [{"email": "outside@example.net"}]},
                           origin="30/100")
        # Then: one new thread in the approval channel carries the card.
        self.assertEqual(self.created_threads, ["/channels/20/threads"])
        self.assertEqual(self.card_channels[self.service.pending()[0]["message"]], "777")

    async def share(self, file, who="partner@example.net", origin="30/100"):
        status, _ = await self.request(path=f"/www.googleapis.com/drive/v3/files/{file}/permissions", origin=origin,
                                       data={"type": "user", "role": "reader", "emailAddress": who})
        self.assertEqual(status, 202)

    def card_threads(self):
        """Where every undecided card and batch card of the run sits."""
        return ([self.card_channels[e["message"]] for e in self.service.pending() if e["status"] == "pending"]
                + [self.card_channels[b["message"]] for b in self.service.batches()])

    async def test_the_cards_one_message_asks_for_share_one_thread_cards_first(self):
        # Owner Q474: one request outside the approval channel made eighteen Drive sharing threads (2026-10-30).
        self.approval()
        await self.share("f")
        await self.share("g")
        self.assertEqual((await self.submit_batch(origin="30/100"))[0], 202)
        self.assertEqual((await self.submit_batch(title="두째 정리", origin="30/100"))[0], 202)
        self.assertEqual(self.created_threads, ["/channels/20/threads"])
        self.assertEqual(self.card_threads(), ["777"] * 4)

    async def test_the_cards_one_message_asks_for_share_one_thread_batch_first(self):
        self.approval()
        self.assertEqual((await self.submit_batch(origin="30/100"))[0], 202)
        self.assertEqual((await self.submit_batch(title="두째 정리", origin="30/100"))[0], 202)
        await self.share("f")
        await self.share("g")
        self.assertEqual(self.created_threads, ["/channels/20/threads"])
        self.assertEqual(self.card_threads(), ["777"] * 4)

    async def test_cards_one_message_asks_for_at_once_still_share_one_thread(self):
        self.approval()
        await asyncio.gather(*(self.share(f) for f in "fgh"), self.submit_batch(origin="30/100"))
        self.assertEqual(self.created_threads, ["/channels/20/threads"])
        self.assertEqual(self.card_threads(), ["777"] * 4)

    async def test_a_decision_while_a_card_joins_the_thread_never_closes_the_thread_under_it(self):
        # Given: a card of one owner message waits in its thread and the owner has cancelled it.
        self.approval()
        await self.share("f")
        self.react(self.service.pending()[0]["message"], "⛔")
        polls = []

        async def poll_while_the_card_is_posted():
            self.on_card_post = None
            held = self.service.approval_lock.locked()  # by the submission: nothing else runs now
            polls.append(asyncio.ensure_future(self.service.poll_approvals()))
            if not held:
                await polls[0]  # nothing holds the poller off: it decides and closes mid-submission
        self.on_card_post = poll_while_the_card_is_posted
        # When: a second card of that message is posted while the poller decides the first.
        await self.share("g")
        await asyncio.gather(*polls)
        # Then: the new card waits in that thread, which is neither archived nor titled decided.
        self.assertEqual(self.card_threads(), ["777"])
        self.assertEqual([patch for patch in self.thread_patches if patch[0] == "777"], [])

    async def test_another_owner_message_gets_its_own_thread_and_a_decided_thread_is_not_reused(self):
        self.approval()
        await self.share("f")
        await self.share("g", origin="31/100")
        self.assertEqual(self.created_threads, ["/channels/20/threads"] * 2)
        self.assertEqual(sorted(self.card_threads()), ["777", "778"])
        for entry in self.service.pending():
            self.react(entry["message"], "⛔")
        await self.service.poll_approvals()
        # the first message's thread is decided and archived: a later card of that message opens a new one
        await self.share("h")
        self.assertEqual(self.card_threads(), ["779"])

    async def test_the_same_share_asked_again_replaces_the_older_card_in_the_shared_thread(self):
        self.approval()
        await self.share("f")
        first = self.service.pending()[0]
        await self.share("f")
        await self.share("f", who="second@example.net")
        self.assertEqual(self.created_threads, ["/channels/20/threads"])
        self.assertNotIn(first["id"], [e["id"] for e in self.service.pending()])
        self.assertTrue(self.cards[first["message"]].startswith("🔁"))
        self.assertEqual(sorted(json.loads(base64.b64decode(e["body"]))["emailAddress"] for e in self.service.pending()),
                         ["partner@example.net", "second@example.net"])
        self.assertEqual(self.card_threads(), ["777"] * 2)

    async def test_a_revised_request_replaces_the_older_card_which_then_never_runs(self):
        # Given: the same invite asked twice in one thread.
        self.approval()
        invite = {"summary": "Invite", "attendees": [{"email": "outside@example.net"}]}
        await self.request(data=invite, origin="555/100")
        old = self.service.pending()[0]
        await self.request(data={**invite, "description": "고친 판"}, origin="555/100")
        # Then: only the newer card waits, the older one says it was replaced.
        pending = self.service.pending()
        self.assertEqual(len(pending), 1)
        self.assertNotEqual(pending[0]["id"], old["id"])
        self.assertTrue(self.cards[old["message"]].startswith("🔁 새 판으로 대체됨"))
        # When: the owner presses ✅ on the old card; Then: nothing is written.
        self.reactions[(old["message"], quote("✅"))] = [{"id": "1", "bot": False}]
        await self.service.poll_approvals()
        self.assertFalse(self.writes())

    async def test_a_decided_older_card_is_not_replaced(self):
        # Given: the owner already pressed ✅ on the first card.
        self.approval()
        invite = {"summary": "Invite", "attendees": [{"email": "outside@example.net"}]}
        await self.request(data=invite, origin="555/100")
        old = self.approve()
        # When: a second card for the same work arrives before the poller runs.
        await self.request(data=invite, origin="555/100")
        # Then: both stay; the decided one is left to the poller.
        self.assertEqual(len(self.service.pending()), 2)
        self.assertFalse(self.cards[old["message"]].startswith("🔁"))

    async def test_the_card_shows_only_who_what_and_the_reactions(self):
        # Given / When: an outside invite is parked.
        self.approval()
        await self.request(data={"summary": "Invite", "attendees": [{"email": "outside@example.net"}]})
        entry = self.service.pending()[0]
        card = self.cards[entry["message"]]
        # Then: recipients, title and reactions only; reason, proof link and expiry stay in the record.
        self.assertEqual(card.splitlines(), ["승인 필요 · 일정 초대", "받는 사람: outside@example.net",
                                             "내용: Invite", "✅ 실행 · ⛔ 취소"])
        self.assertTrue(entry["reason"] and entry["owner_message"].startswith("https://discord.com/channels/"))

    async def test_a_sharing_card_names_the_shared_file_and_the_access(self):
        # Given / When: a share with someone outside is parked (the body names no file).
        self.approval()
        status, _ = await self.request(path="/www.googleapis.com/drive/v3/files/f/permissions",
                                       data={"type": "user", "role": "reader", "emailAddress": "partner@example.net"})
        entry = self.service.pending()[0]
        # Then: the owner sees which file, with whom and what access, without opening anything.
        self.assertEqual(status, 202)
        self.assertEqual(self.cards[entry["message"]].splitlines(),
                         ["승인 필요 · Drive 공유", "받는 사람: partner@example.net", "내용: Before 공유(보기)",
                          "✅ 실행 · ⛔ 취소"])
        self.assertEqual(self.thread_names[-1], "🔔 🔐 Drive 공유 · Before 공유(보기)")

    async def test_owner_approval_executes_once_and_notifies(self):
        self.approval()
        await self.request(data={"attendees": [{"email": "outside@example.net"}]})
        entry = self.approve()
        await self.service.poll_approvals()
        await self.service.poll_approvals()
        self.assertEqual(len(self.writes()), 1)
        self.assertEqual(parse_qs(urlsplit(self.writes()[0][1]).query)["sendUpdates"], ["all"])
        self.assertEqual(self.changes()[0]["approved_by"], entry["card"])
        self.assertFalse(self.service.pending())
        card = self.cards[entry["message"]]
        self.assertTrue(card.startswith("✅ 실행됨\n승인 필요"), card)
        self.assertIn("outside@example.net", card)

    async def test_an_approved_share_with_query_parameters_executes_with_them(self):
        # Given: a share parked with its query (2026-10-25: the stored query came back as JSON lists
        # and the replay died in urlencode, so the owner's ✅ never ran and no later card ran either).
        self.approval()
        await self.request(path="/www.googleapis.com/drive/v3/files/f/permissions?sendNotificationEmail=true"
                                "&supportsAllDrives=true",
                           data={"type": "user", "role": "reader", "emailAddress": "partner@example.net"})
        entry = self.approve()
        # When: the poller sees the owner's ✅.
        await self.service.poll_approvals()
        # Then: the share runs once, with the same query, and the card says so.
        self.assertEqual([urlsplit(w[1]).path for w in self.writes()], ["/drive/v3/files/f/permissions"])
        self.assertEqual(parse_qs(urlsplit(self.writes()[0][1]).query),
                         {"sendNotificationEmail": ["true"], "supportsAllDrives": ["true"]})
        self.assertEqual(self.changes()[0]["approved_by"], entry["card"])
        self.assertTrue(self.cards[entry["message"]].startswith("✅ 실행됨"))
        self.assertFalse(self.service.pending())

    async def test_an_unexpected_error_in_one_poll_does_not_stop_later_polls(self):
        # Given: the first poll fails with an error no branch expects.
        self.approval()
        self.config["approval"]["poll_seconds"] = 0
        polled = asyncio.Event()
        calls = []

        async def poll():
            calls.append(1)
            if len(calls) == 1:
                raise TypeError("boom")
            polled.set()

        stderr = io.StringIO()
        with patch.object(self.service, "poll_approvals", poll), \
                patch.object(self.service, "close_decided_threads", AsyncMock()), \
                contextlib.redirect_stderr(stderr):
            loop = asyncio.create_task(self.service.approval_loop())
            try:
                # Then: the loop logs the failure by type and polls again.
                await asyncio.wait_for(polled.wait(), 5)
            finally:
                loop.cancel()
                await asyncio.gather(loop, return_exceptions=True)
        self.assertIn("GATE_APPROVAL_CHECK_FAILED TypeError", stderr.getvalue())
        self.assertNotIn("boom", stderr.getvalue())

    async def test_the_bots_own_prefilled_reactions_are_not_an_approval(self):
        self.approval()
        await self.request(data={"attendees": [{"email": "outside@example.net"}]})
        entry = self.service.pending()[0]
        for emoji in ("✅", "⛔"):
            self.reactions[(entry["message"], quote(emoji))] = [{"id": "123", "bot": True}]
        await self.service.poll_approvals()
        self.assertFalse(self.writes())
        self.assertEqual(len(self.service.pending()), 1)

    MAIL = {"to": ["friend@example.net"], "cc": ["team@example.net"], "bcc": ["quiet@example.net"],
            "subject": "회의 시간", "text": "안녕하세요.\n||내일|| [세 시](https://example.net)에 뵙겠습니다."}

    def mail_on(self):
        self.approval()
        self.config["mail_send"] = {"grant": "mail-send"}
        self.config["grants"] = {"mail-send": {"scopes": ["https://www.googleapis.com/auth/gmail.send"]}}
        (self.state / "mail-send-token.json").write_text('{"refresh_token":"mail-refresh"}')

    async def mail(self, **changed):
        status, body = await self.request(path="/_gate/mail", data={**self.MAIL, **changed}, proof=False)
        return status, json.loads(body)

    def sent(self):
        return [json.loads(w[3]) for w in self.writes() if urlsplit(w[1]).path == "/gmail/v1/users/me/messages/send"]

    async def test_mail_stays_refused_everywhere_without_mail_send(self):
        self.approval()
        self.assertEqual(await self.mail(), (403, {"error": "mail-send-off"}))
        status, body = await self.request(path="/gmail.googleapis.com/gmail/v1/users/me/messages/send", data={"raw": "eA"})
        self.assertEqual((status, json.loads(body)["error"]), (403, "mail-send-not-here"))
        self.assertFalse(self.cards or self.writes() or self.service.pending())

    async def test_mail_goes_once_as_shown_and_only_after_the_owners_approval(self):
        self.mail_on()
        status, answer = await self.mail()
        self.assertEqual((status, answer["status"]), (202, "pending_approval"))
        await self.service.poll_approvals()
        self.assertFalse(self.sent())
        entry = self.service.pending()[0]
        card = self.cards[entry["message"]]
        top = card.splitlines()
        self.assertIn("모두 3명", top[0])
        self.assertEqual(top[2:6], ["받는 사람: friend@example.net", "참조: team@example.net",
                                    "숨은 참조: quiet@example.net", "제목: 회의 시간"])
        self.assertIn(self.MAIL["text"], card)
        self.approve()
        await self.service.poll_approvals()
        await self.service.poll_approvals()
        (sent,) = self.sent()
        message = email.parser.BytesParser(policy=email.policy.default).parsebytes(base64.urlsafe_b64decode(sent["raw"]))
        self.assertEqual([message[h] for h in ("To", "Cc", "Bcc", "Subject")],
                         ["friend@example.net", "team@example.net", "quiet@example.net", "회의 시간"])
        self.assertEqual((message.get_content_type(), message.get_content().splitlines()),
                         ("text/plain", self.MAIL["text"].splitlines()))
        self.assertTrue(self.cards[entry["message"]].startswith("✅ 실행됨\n"))
        self.assertEqual(self.changes()[0]["approved_by"], entry["card"])
        self.assertNotIn("friend@example.net", (self.state / "changes.jsonl").read_text())

    async def test_a_subject_that_looks_encoded_reaches_the_reader_as_the_card_shows_it(self):
        self.mail_on()
        hidden = base64.b64encode("다른 제목\nBcc: x@example.net".encode()).decode()
        for subject in (f"=?utf-8?b?{hidden}?=", "=?utf-8?q?a=0ABcc:_x@example.net?=", "가족 👨‍👩‍👧 모임 ❤️ " + "긴 제목 " * 30):
            with self.subTest(subject=subject[:20]):
                await self.mail(subject=subject[:200])
                self.assertIn(f"제목: {subject[:200]}\n", self.cards[self.approve()["message"]])
                await self.service.poll_approvals()
                raw = base64.urlsafe_b64decode(self.sent()[-1]["raw"])
                head = raw.split(b"\r\n\r\n")[0]
                self.assertEqual([line.split(b":")[0] for line in head.split(b"\r\n") if not line.startswith(b" ")][:4],
                                 [b"To", b"Cc", b"Bcc", b"Subject"])
                self.assertTrue(all(len(line) <= 76 + len("Subject: ") for line in head.split(b"\r\n")))
                encoded = email.header.decode_header(email.parser.BytesParser().parsebytes(raw)["Subject"])
                self.assertEqual("".join(part.decode(charset) for part, charset in encoded), subject[:200])

    async def test_a_mail_that_cannot_start_is_reported_as_not_sent(self):
        self.mail_on()
        await self.mail()
        entry = self.approve()
        (self.state / "client_secret.json").unlink()
        await self.service.poll_approvals()
        self.assertFalse(self.sent() or self.service.pending())
        self.assertTrue(self.cards[entry["message"]].startswith("실행 실패\n"))

    async def test_an_interrupted_mail_keeps_trying_to_say_so_until_the_card_shows_it(self):
        self.mail_on()
        await self.mail()
        entry = self.approve()
        (self.state / "pending" / (entry["id"] + ".json")).write_text(json.dumps({**entry, "status": "executing"}))
        real_call, down = self.service.bot_call, [True]

        async def call(method, path, data=None, file=None):
            return (503, {}, b"{}") if down[0] and method == "PATCH" else await real_call(method, path, data, file)

        self.service.bot_call = call
        await self.service.poll_approvals()
        self.assertEqual(len(self.service.pending()), 1)
        kept = self.service.pending()[0]
        (self.state / "pending" / (entry["id"] + ".json")).write_text(json.dumps(
            {**kept, "ts": (dt.datetime.now(dt.timezone.utc) - dt.timedelta(hours=25)).isoformat()}))
        await self.service.poll_approvals()  # a card that can never be changed is given up after its day
        self.assertFalse(self.service.pending())
        (self.state / "pending" / (entry["id"] + ".json")).write_text(json.dumps(kept))
        down[0] = False
        await self.service.poll_approvals()
        self.assertFalse(self.sent() or self.service.pending())
        self.assertTrue(self.cards[entry["message"]].startswith(gate.MAIL_UNSURE + "\n"))

    async def test_mail_has_no_second_way_out_when_it_is_on(self):
        self.mail_on()
        self.config["token_clients"] = [os.getuid()]
        for method, path, reason in (
                ("POST", "/gmail.googleapis.com/gmail/v1/users/me/messages/send", "mail-send-not-here"),
                ("POST", "/www.googleapis.com/gmail/v1/users/me/messages/send", "mail-send-not-here"),
                ("POST", "/www.googleapis.com/upload/gmail/v1/users/me/messages/send", "write-not-allowed"),
                ("GET", "/_gate/access-token?grant=mail-send", "mail-grant-stays-in-gate")):
            status, body = await self.request(method, path, data={"raw": "eA"} if method == "POST" else None)
            self.assertEqual((status, json.loads(body)["error"]), (403, reason))
        mail_send = self.config.pop("mail_send")  # turned off, the consent still in place
        status, body = await self.request("GET", "/_gate/access-token?grant=mail-send")
        self.assertEqual((status, json.loads(body)["error"]), (403, "mail-grant-stays-in-gate"))
        self.config["mail_send"] = mail_send
        self.config.update(clients=[], admins=[os.getuid()])
        self.assertEqual(await self.mail(), (403, {"error": "client-uid-required"}))
        self.assertFalse(self.cards or self.writes())

    async def test_a_cancelled_or_expired_mail_never_goes_and_the_card_says_so(self):
        self.mail_on()
        for case, mark in (("cancel", "⛔ 취소됨"), ("expire", gate.MAIL_EXPIRED)):
            with self.subTest(case=case):
                await self.mail()
                if case == "cancel":
                    entry = self.approve()
                    self.reactions[(entry["message"], quote("⛔"))] = [{"id": "1", "bot": False}]
                else:
                    entry = self.approve()  # the owner's ✅ after the day is over does not send either
                    path = self.state / "pending" / (entry["id"] + ".json")
                    entry["ts"] = (dt.datetime.now(dt.timezone.utc) - dt.timedelta(hours=25)).isoformat()
                    path.write_text(json.dumps(entry))
                await self.service.poll_approvals()
                self.assertFalse(self.sent() or self.service.pending())
                self.assertTrue(self.cards[entry["message"]].startswith(mark + "\n"))

    async def test_a_mail_without_a_clear_answer_is_not_sent_again_and_the_card_says_so(self):
        self.mail_on()
        for case in ("5xx", "restart"):
            with self.subTest(case=case):
                before = len(self.sent())
                await self.mail()
                entry = self.approve()
                if case == "5xx":
                    self.response_status = 503
                else:
                    (self.state / "pending" / (entry["id"] + ".json")).write_text(json.dumps({**entry, "status": "executing"}))
                await self.service.poll_approvals()
                await self.service.poll_approvals()
                self.assertEqual(len(self.sent()) - before, 1 if case == "5xx" else 0)
                self.assertFalse(self.service.pending())
                self.assertTrue(self.cards[entry["message"]].startswith(gate.MAIL_UNSURE + "\n"))
                self.assertTrue(self.thread_meta[entry["thread"]]["name"].startswith("❗"))
                self.assertTrue(self.thread_meta[entry["thread"]]["archived"])

    async def test_a_mail_the_card_cannot_show_as_written_is_refused_or_attached_whole(self):
        self.mail_on()
        for changed in ({"to": []}, {"to": "friend@example.net"}, {"to": ["a@example.net\nBcc: b@example.net"]},
                        {"to": ["Name <a@example.net>"]}, {"cc": [f"{n}@example.net" for n in range(20)]},
                        {"bcc": [f"{'a' * 60}{n}@{'b' * 60}.example.net" for n in range(18)]},
                        {"subject": "두 줄\nBcc: b@example.net"}, {"subject": "```"}, {"text": "보임\u202e숨김"},
                        {"text": "숨은\u200b글"}, {"text": " "},
                        {"text": "가\U0001bca0나"}, {"text": "가\U0001d173나"}, {"text": "가\U00013430나"}, {"text": "가\ue000나"}, {"text": "가\u200d\u200c\u200d나"}, {"text": "가\ufe0f\ufe0e나"}, {"subject": "\u200d회의"},
                        {"to": ["=?utf-8?q?ceo?=@example.net"]}, {"html": "<b>x</b>"}):
            with self.subTest(changed=changed):
                self.assertEqual(await self.mail(**changed), (400, {"error": "invalid-mail"}))
        self.assertFalse(self.cards)
        for text in ("가" * 3000, "앞\n```\n||뒤||"):
            with self.subTest(text=text[:5]):
                self.assertEqual((await self.mail(text=text))[0], 202)
                post = [s for s in self.seen if s[2].get("content-type", "").startswith("multipart/form-data")][-1]
                self.assertIn(b'filename="mail.txt"', post[3])
                self.assertIn(b"\r\n\r\n" + text.encode() + b"\r\n--", post[3])
                self.assertIn("첨부한 mail.txt", self.cards[self.service.pending()[-1]["message"]])

    async def test_a_mail_whose_attached_text_is_gone_from_the_card_does_not_go(self):
        self.mail_on()
        await self.mail(text="가" * 3000)
        entry = self.approve()
        self.card_files[entry["message"]] = []
        await self.service.poll_approvals()
        self.assertFalse(self.sent() or self.service.pending())
        with patch.dict(self.card_files), patch.object(gate, "card_files", return_value=[]):
            self.assertEqual(await self.mail(text="나" * 3000), (502, {"error": "approval-post-failed"}))
        self.assertEqual([m for m, *_ in self.seen if m == "DELETE"], ["DELETE"])
        self.assertFalse(self.service.pending())

    async def test_a_card_discord_shows_otherwise_is_taken_down(self):
        self.mail_on()
        real_call = self.service.bot_call

        async def call(method, path, data=None, file=None):
            status, headers, body = await real_call(method, path, data, file)
            if method == "POST" and path.endswith("/messages"):
                body = body.replace("quiet@example.net".encode(), b"")
            return status, headers, body

        self.service.bot_call = call
        self.assertEqual(await self.mail(), (502, {"error": "approval-post-failed"}))
        self.assertEqual([m for m, *_ in self.seen if m == "DELETE"], ["DELETE"])
        self.assertFalse(self.service.pending())

    async def test_a_mail_that_no_press_could_send_gets_no_card(self):
        self.mail_on()
        for case, change in (("no consent", lambda: (self.state / "mail-send-token.json").unlink()),
                             ("the default grant", lambda: self.config.update(mail_send={"grant": "default"})),
                             ("a grant that cannot send", lambda: self.config["grants"].update({"mail-send": {"scopes": ["openid"]}}))):
            with self.subTest(case=case):
                self.mail_on()
                change()
                self.assertEqual(await self.mail(), (503, {"error": "mail-not-ready"}))
        self.assertFalse(self.cards)

    async def test_the_command_line_tool_asks_for_the_mail_and_reads_the_consent_address(self):
        self.mail_on()

        async def tool(text, *arguments, user=pwd.getpwuid(os.getuid()).pw_name):
            process = await asyncio.create_subprocess_exec(
                sys.executable, "-I", str(Path(gate.__file__).with_name("gatectl.py")), "--port", str(self.ports["google"]),
                "--gate-user", user, *arguments, stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
            out, _ = await asyncio.wait_for(process.communicate(text.encode()), 20)
            return process.returncode, out.decode()

        code, out = await tool("첫 줄\r\n둘째 줄\n", "mail", "--to", "a@example.net", "--to", "b@example.net",
                               "--cc", "c@example.net", "--subject", "회의", "--text-file", "-")
        self.assertEqual((code, json.loads(out)["status"]), (0, "pending_approval"))
        self.assertEqual(json.loads(base64.b64decode(self.service.pending()[0]["body"])),
                         dict(to=["a@example.net", "b@example.net"], cc=["c@example.net"], bcc=[], subject="회의",
                              text="첫 줄\n둘째 줄\n"))
        self.config["admins"] = [os.getuid()]
        self.scope = gate.MAIL_SCOPE
        _, out = await tool("", "auth-url", "--grant", "mail-send")
        state = parse_qs(urlsplit(json.loads(out)["url"]).query)["state"][0]
        code, out = await tool(f"http://localhost/?state={state}&code=c\n", "auth-finish", "--grant", "mail-send")
        self.assertEqual((code, json.loads(out)["scopes"]), (0, [gate.MAIL_SCOPE]))
        # The port is held by an account that is not the gate's: nothing is sent to it.
        seen = len(self.service.pending())
        with patch.object(self.service, "handle", AsyncMock(side_effect=AssertionError)):
            code, out = await tool("x", "mail", "--to", "a@example.net", "--subject", "s", "--text-file", "-", user="root")
        self.assertEqual((code, out, len(self.service.pending())), (1, "", seen))

    async def test_the_tool_judges_its_own_connection_not_who_listens_now(self):
        control = load("gatectl")
        first = socket.create_server(("127.0.0.1", 0))
        with first, socket.create_connection(first.getsockname()) as connection:
            self.assertIsNone(control.peer_uid(connection, 0.1))  # nobody has taken it yet: not known, so not trusted
            taken, _ = first.accept()
            with taken:
                first.close()  # another program may listen on the port from here on
                self.assertEqual(control.peer_uid(connection), os.getuid())

    async def test_a_waiting_mail_never_joins_a_batch_card(self):
        self.mail_on()
        await self.request(path="/_gate/mail", data=self.MAIL)
        self.assertIsNone(self.service.parked_key(self.service.pending()[0]))

    async def test_a_second_mail_to_the_same_person_about_something_else_keeps_both_cards(self):
        self.mail_on()
        for subject in ("회의 시간", "청구서"):
            await self.request(path="/_gate/mail", data={**self.MAIL, "subject": subject})
        self.assertEqual([e["title"] for e in self.service.pending()], ["회의 시간", "청구서"])
        self.assertIn("회의 시간", self.thread_names[0])

    async def test_a_second_mail_with_the_same_subject_to_someone_else_keeps_both_cards(self):
        self.mail_on()
        for to in ("one@example.net", "two@example.net"):
            await self.request(path="/_gate/mail", data={**self.MAIL, "to": [to]})
        self.assertEqual(len(self.service.pending()), 2)
        await self.request(path="/_gate/mail", data={**self.MAIL, "to": ["two@example.net"], "text": "새 글"})
        self.assertEqual([json.loads(base64.b64decode(e["body"]))["text"] for e in self.service.pending()],
                         [self.MAIL["text"], "새 글"])

    async def test_nonowner_approval_is_ignored(self):
        self.approval()
        await self.request(data={"attendees": [{"email": "outside@example.net"}]})
        self.approve(owner="2")
        await self.service.poll_approvals()
        self.assertFalse(self.writes())
        self.assertEqual(len(self.service.pending()), 1)

    async def test_owner_cancel_does_not_execute(self):
        self.approval()
        await self.request(data={"attendees": [{"email": "outside@example.net"}]})
        self.approve(emoji="⛔")
        await self.service.poll_approvals()
        self.assertFalse(self.writes())
        self.assertFalse(self.service.pending())

    async def test_a_decided_card_titles_and_archives_its_own_thread(self):
        # Owner 2026-10-19 16:44 KST: the approval result shows in the thread title.
        for emoji, status, title in (("⛔", 200, "⛔"), ("✅", 200, "✅"), ("✅", 500, "❗")):
            self.thread_meta.clear()
            self.thread_patches.clear()
            self.response_status = status
            self.approval()
            await self.request(data={"summary": "Invite", "attendees": [{"email": "outside@example.net"}]})
            entry = self.approve(emoji=emoji)
            await self.service.poll_approvals()
            self.assertEqual(self.thread_patches, [(entry["thread"], {"name": f"{title} 🔐 일정 초대 · Invite",
                                                                     "archived": True})], emoji + str(status))

    def test_a_name_keeps_exactly_one_leading_mark(self):
        # Owner 2026-11-03: "메일 스레드에 완료 표시랑 다른 표시랑 중복되는 현상도 같이 고쳐줘".
        for name in ("✅ ❗ 실패 · 🔐 묶음 승인 · x", "⛔ 취소 · 🔄 🔐 x", "✅ ⛔ 취소 · 🔐 x", "🔄 완료 · 🔐 x", "🔔 🔐 x", "❗ 🔐 x"):
            self.assertTrue(gate.bare_thread_name(name).startswith("🔐 "), name)
            self.assertEqual(gate.bare_thread_name(name).count("🔐"), 1, name)
        self.assertTrue(gate.decided_name("💤 🔐 x") and gate.decided_name("⛔ 취소 · ✉️ x"))
        self.assertFalse(gate.decided_name("🔔 🔐 x") or gate.decided_name("형의 요청"))

    async def test_an_expired_card_titles_its_thread_expired(self):
        self.approval()
        await self.request(data={"summary": "Invite", "attendees": [{"email": "outside@example.net"}]})
        entry = self.service.pending()[0]
        entry["ts"] = (dt.datetime.now(dt.timezone.utc) - dt.timedelta(hours=25)).isoformat()
        gate.private_write(self.state / "pending" / (entry["id"] + ".json"), gate.json_bytes(entry))
        await self.service.poll_approvals()
        self.assertEqual(self.thread_patches[-1][1]["name"], "💤 🔐 일정 초대 · Invite")

    async def test_the_owners_own_thread_and_a_thread_with_an_open_card_keep_their_title(self):
        self.approval()
        await self.request(data={"summary": "Invite", "attendees": [{"email": "outside@example.net"}]},
                           origin="555/100")
        self.thread_meta["555"] = {"id": "555", "type": 11, "parent_id": "20", "name": "형의 요청"}
        self.approve(emoji="⛔")
        await self.service.poll_approvals()
        self.assertEqual(self.thread_patches, [])
        await self.request(data={"summary": "A", "attendees": [{"email": "outside@example.net"}]})
        await self.request(data={"summary": "B", "attendees": [{"email": "outside@example.net"}]})
        first = self.service.pending()[0]
        self.reactions[(first["message"], quote("⛔"))] = [{"id": "1", "bot": False}]
        await self.service.poll_approvals()
        self.assertEqual(self.thread_patches, [])
        self.assertEqual(len(self.service.pending()), 1)

    def decided_thread(self, name, archived):
        self.thread_meta["555"] = {"id": "555", "type": 11, "parent_id": "20", "guild_id": "10", "name": name,
                                    "thread_metadata": {"archived": archived}}

    async def test_a_message_into_a_closed_decided_thread_puts_it_back_in_the_archive(self):
        # 2026-10-19: a mail card's thread was renamed and archived, then a Dori's follow-up line
        # reopened it (Discord reopens an archived thread on any new message).
        self.decided_thread("⛔ 취소 · ✉️ 메일 발신 · FW: 자료", archived=True)
        status, _ = await self.request("POST", "/api/v10/channels/555/messages", data={"content": "취소됐어"},
                                       port="discord", headers={"authorization": "Bot MTIz.fake.fake"})
        self.assertEqual(status, 200)
        self.assertEqual(self.thread_patches, [("555", {"archived": True})])

    async def test_a_live_card_after_the_decision_keeps_the_thread_open(self):
        # 2026-10-19: a redone mail card went into the owner's thread already titled cancelled.
        card = {"id": "9", "type": 0, "content": "card", "reactions": [{"emoji": {"name": "✅"}},
                                                                          {"emoji": {"name": "⛔"}}]}
        rename = {"id": "8", "type": 4, "content": "⛔ 취소 · ✉️ 메일 발신 · FW: 자료"}
        old_card = dict(card, id="7")
        line = {"id": "10", "type": 0, "content": "새 카드 올렸어", "reactions": []}
        for history, patched in (([line, card, rename, old_card], False), ([line, rename, old_card], True)):
            with self.subTest(patched=patched):
                self.thread_patches.clear()
                self.thread_history["555"] = history
                self.decided_thread("⛔ 취소 · ✉️ 메일 발신 · FW: 자료", archived=True)
                status, _ = await self.request("POST", "/api/v10/channels/555/messages", data={"content": "네"},
                                               port="discord", headers={"authorization": "Bot MTIz.fake.fake"})
                self.assertEqual(status, 200)
                self.assertEqual(self.thread_patches, [("555", {"archived": True})] if patched else [])

    async def test_a_message_into_an_open_or_undecided_thread_leaves_it_open(self):
        for name, archived in (("⛔ 취소 · ✉️ 메일 발신 · FW: 자료", False), ("형의 요청", True),
                               ("✉️ 메일 발신 · FW: 자료", True)):
            with self.subTest(name=name, archived=archived):
                self.thread_patches.clear()
                self.decided_thread(name, archived)
                status, _ = await self.request("POST", "/api/v10/channels/555/messages", data={"content": "네"},
                                               port="discord", headers={"authorization": "Bot MTIz.fake.fake"})
                self.assertEqual(status, 200)
                self.assertEqual(self.thread_patches, [])

    async def test_the_start_sweep_titles_threads_decided_before_the_rule(self):
        self.approval()
        await self.request(data={"summary": "Old", "attendees": [{"email": "outside@example.net"}]})
        self.approve(emoji="⛔")
        with patch.object(self.service, "close_card_thread", lambda *a: asyncio.sleep(0)):
            await self.service.poll_approvals()
        await self.request(data={"summary": "Open", "attendees": [{"email": "outside@example.net"}]},
                           origin="30/100")
        self.assertEqual(self.thread_patches, [])
        await self.service.close_decided_threads()
        self.assertEqual(self.thread_patches, [("100", {"name": "⛔ 🔐 일정 초대 · Old",
                                                         "archived": True})])

    async def test_the_start_sweep_leaves_a_reopened_decided_thread_alone(self):
        self.approval()
        await self.request(data={"summary": "Old", "attendees": [{"email": "outside@example.net"}]})
        self.approve(emoji="⛔")
        with patch.object(self.service, "close_card_thread", lambda *a: asyncio.sleep(0)):
            await self.service.poll_approvals()
        self.thread_meta["100"] = {**self.thread_meta.get("100", {}), "name": "⛔ 🔐 일정 초대 · Old"}
        await self.service.close_decided_threads()
        self.assertEqual(self.thread_patches, [])

    async def test_grants_to_two_people_in_one_thread_both_wait_and_a_repeat_replaces(self):
        # Two cards from one message in the approval channel share its thread: a grant to another person is other work.
        self.approval()
        for who in ("partner@example.net", "second@example.net", "second@example.net"):
            status, _ = await self.request(path="/www.googleapis.com/drive/v3/files/f/permissions",
                                           data={"type": "user", "role": "reader", "emailAddress": who})
            self.assertEqual(status, 202)
        self.assertEqual(sorted(json.loads(base64.b64decode(e["body"]))["emailAddress"] for e in self.service.pending()),
                         ["partner@example.net", "second@example.net"])

    async def test_a_repeat_grant_replaces_every_undecided_card_for_the_same_person(self):
        self.approval()
        grant = {"type": "user", "role": "reader", "emailAddress": "partner@example.net"}
        await self.request(path="/www.googleapis.com/drive/v3/files/f/permissions", data=grant)
        first = self.service.pending()[0]
        # a second undecided card for the same grant (one an owner reaction had kept from being replaced)
        twin = {**first, "id": first["id"] + "-twin"}
        gate.private_write(self.state / "pending" / (twin["id"] + ".json"), gate.json_bytes(twin))
        await self.request(path="/www.googleapis.com/drive/v3/files/f/permissions", data=grant)
        self.assertEqual(len(self.service.pending()), 1)

    async def test_calendar_acl_grants_to_two_people_in_one_thread_both_wait(self):
        self.approval()
        for who in ("partner@example.net", "second@example.net"):
            await self.request(path="/www.googleapis.com/calendar/v3/calendars/primary/acl",
                               data={"role": "reader", "scope": {"type": "user", "value": who}})
        self.assertEqual(len(self.service.pending()), 2)

    async def test_tampered_card_never_executes_or_edits(self):
        self.approval()
        await self.request(data={"attendees": [{"email": "outside@example.net"}]})
        entry = self.approve()
        self.cards[entry["message"]] = "tampered"
        await self.service.poll_approvals()
        self.assertFalse(self.writes())
        self.assertEqual(self.cards[entry["message"]], "tampered")
        self.assertEqual(self.service.records("denials.jsonl")[-1]["reason"], "card-tampered")

    async def test_expired_card_does_not_execute(self):
        self.approval()
        await self.request(data={"attendees": [{"email": "outside@example.net"}]})
        entry = self.approve()
        entry["ts"] = (dt.datetime.now(dt.timezone.utc) - dt.timedelta(hours=25)).isoformat()
        gate.private_write(self.state / "pending" / (entry["id"] + ".json"), gate.json_bytes(entry))
        await self.service.poll_approvals()
        self.assertFalse(self.writes())
        self.assertFalse(self.service.pending())

    async def test_approval_does_not_execute_changed_upstream_context(self):
        self.approval()
        self.event["attendees"] = [{"email": "external@example.net"}]
        await self.request("PATCH", "/www.googleapis.com/calendar/v3/calendars/primary/events/e")
        self.approve()
        self.event["attendees"] = [{"email": "different@example.net"}]
        await self.service.poll_approvals()
        self.assertFalse(self.writes())
        self.assertEqual(self.service.records("denials.jsonl")[0]["reason"], "approval-context-changed")

    async def test_missing_card_cancels(self):
        self.approval()
        await self.request(data={"attendees": [{"email": "outside@example.net"}]})
        self.cards.clear()
        await self.service.poll_approvals()
        self.assertFalse(self.service.pending())
        self.assertFalse(self.writes())

    async def test_existing_external_attendee_needs_card(self):
        self.approval()
        self.event["attendees"] = [{"email": "external@example.net"}]
        self.assertEqual((await self.request("PATCH", "/www.googleapis.com/calendar/v3/calendars/primary/events/e"))[0], 202)
        self.assertFalse(self.writes())

    async def test_foreign_organizer_needs_card(self):
        self.approval()
        self.event["organizer"] = {"email": "other@example.net"}
        self.assertEqual((await self.request("DELETE", "/www.googleapis.com/calendar/v3/calendars/primary/events/e"))[0], 202)

    async def test_calendar_not_owned_needs_card(self):
        self.approval()
        self.calendar_role = "writer"
        self.assertEqual((await self.request())[0], 202)
        self.assertFalse(self.writes())

    async def test_public_calendar_needs_card(self):
        self.approval()
        self.calendar_public = True
        self.assertEqual((await self.request())[0], 202)

    async def test_calendar_owner_acl_is_direct_external_acl_is_card(self):
        self.approval()
        for value, expected in (("OWNER@example.com", 200), ("other@example.net", 202)):
            with self.subTest(value=value):
                status, _ = await self.request(path="/www.googleapis.com/calendar/v3/calendars/primary/acl",
                                              data={"scope": {"type": "user", "value": value}, "role": "reader"})
                self.assertEqual(status, expected)

    async def test_calendar_forbidden_routes_and_attachments(self):
        for suffix in ("events/quickAdd", "events/import", "events/e/move", "events/watch", "watch"):
            with self.subTest(suffix=suffix):
                status, _ = await self.request(path="/www.googleapis.com/calendar/v3/calendars/primary/" + suffix)
                self.assertEqual(status, 403)
        self.assertEqual((await self.request(data={"attachments": []}))[0], 403)

    async def test_drive_permanent_delete_is_refused(self):
        self.assertEqual((await self.request("DELETE", "/www.googleapis.com/drive/v3/files/f"))[0], 403)
        self.assertFalse(self.writes())

    async def test_anyone_permission_needs_card(self):
        self.approval()
        status, _ = await self.request(path="/www.googleapis.com/drive/v3/files/f/permissions",
                                       data={"type": "anyone", "role": "reader"})
        self.assertEqual(status, 202)
        self.assertFalse(self.writes())

    async def test_owner_permission_is_direct(self):
        status, _ = await self.request(path="/www.googleapis.com/drive/v3/files/f/permissions",
                                       data={"type": "user", "emailAddress": "OWNER@example.com", "role": "reader"})
        self.assertEqual(status, 200)

    async def test_drive_foreign_target_needs_card(self):
        self.approval()
        self.file_owned = False
        self.assertEqual((await self.request("PATCH", "/www.googleapis.com/drive/v3/files/f", data={"name": "new"}))[0], 202)
        self.assertFalse(self.writes())

    async def test_drive_public_parent_needs_card(self):
        self.approval()
        self.file_public = True
        self.assertEqual((await self.request(path="/www.googleapis.com/drive/v3/files", data={"parents": ["folder"]}))[0], 202)

    async def test_drive_shared_target_needs_card(self):
        self.approval()
        self.shared_drive = True
        self.assertEqual((await self.request("PATCH", "/www.googleapis.com/drive/v3/files/f"))[0], 202)

    async def test_a_comment_needs_card_only_with_a_mention_or_on_a_file_that_is_not_the_owners(self):
        # Lead ruling on Q447: a plain comment on the owner's own file goes straight; a mention mails someone.
        self.approval()
        comments = "/www.googleapis.com/drive/v3/files/f/comments"
        self.assertEqual((await self.request(path=comments, data={"content": "시간 확인 a+b"}))[0], 200)
        for content in ("+kim@example.net 봐 줘", "확인 +홍길동", "@lee 확인", "kim@example.net"):
            with self.subTest(content=content):
                self.assertEqual((await self.request(path=comments, data={"content": content}))[0], 202)
        self.assertEqual((await self.request(path=comments + "/c/replies", data={"content": "+kim@example.net"}))[0], 202)
        self.file_owned = False
        self.assertEqual((await self.request(path=comments, data={"content": "text"}))[0], 202)
        self.assertEqual((await self.request("DELETE", comments + "/c"))[0], 202)
        self.assertEqual(len(self.writes()), 1)

    async def test_in_account_writes_go_straight_without_a_card(self):
        # Owner 2026-11-02 21:35 KST Q447 "바깥 사람에게 가는 것만: 메일·바깥 초대·바깥 공유": spreadsheets, conversions,
        # images by URL in an own document, many writes and many deletes in the owner's account need no card.
        self.approval()
        sheet = "application/vnd.google-apps.spreadsheet"
        raw = (b'--b\r\nContent-Type: application/json\r\n\r\n{"mimeType":"' + sheet.encode() +
               b'"}\r\n--b\r\nContent-Type: text/csv\r\n\r\nx,y\r\n--b--\r\n')
        writes = [dict(path="/www.googleapis.com/drive/v3/files", data={"mimeType": sheet}),
                  dict(path="/www.googleapis.com/upload/drive/v3/files?uploadType=multipart&convert=true", raw=raw,
                       headers={"content-type": "multipart/related; boundary=b"}),
                  dict(path="/sheets.googleapis.com/v4/spreadsheets/s:batchUpdate", data={"requests": []}),
                  dict(path="/sheets.googleapis.com/v4/spreadsheets", data={})]
        writes += [dict(path="/docs.googleapis.com/v1/documents/d:batchUpdate",
                        data={"requests": [{"nested": {key: "https://outside.example/image"}}]})
                   for key in ("uri", "insertInlineImage", "replaceImage")]
        writes += [dict(method="DELETE", path="/tasks.googleapis.com/tasks/v1/lists/l/tasks/t")] * 11
        writes += [dict(path="/tasks.googleapis.com/tasks/v1/lists/l/tasks")] * 31
        for number, write in enumerate(writes):
            with self.subTest(number=number, path=write["path"]):
                write = dict(write)
                self.assertEqual((await self.request(write.pop("method", "POST"), **write))[0], 200)
        cards = [m for m in self.cards.values() if "승인 필요" in m]
        self.assertEqual((len(self.writes()), self.service.pending(), cards), (len(writes), [], []))
        self.assertEqual(len(self.changes()), len(writes))

    async def test_a_sheet_that_is_not_the_owners_or_is_public_needs_card(self):
        self.approval()
        for flag in ("file_owned", "file_public"):
            with self.subTest(flag=flag):
                self.file_owned, self.file_public = flag != "file_owned", flag == "file_public"
                self.assertEqual((await self.request(path="/sheets.googleapis.com/v4/spreadsheets/s/values/A1:append",
                                                    data={"values": [[1]]}))[0], 202)
        self.assertFalse(self.writes())

    async def test_a_sheet_copied_into_a_sheet_that_is_not_the_owners_needs_card(self):
        # Review of #243 (HIGH): copyTo writes into destinationSpreadsheetId, so that sheet is checked too.
        self.approval()
        self.foreign_files = {"theirs"}
        path = "/sheets.googleapis.com/v4/spreadsheets/s/sheets/0:copyTo"
        self.assertEqual((await self.request(path=path, data={"destinationSpreadsheetId": "mine"}))[0], 200)
        self.assertEqual((await self.request(path=path, data={"destinationSpreadsheetId": "theirs"}))[0], 202)
        self.assertEqual((await self.request(path=path, data={}))[0], 400)
        self.assertEqual(len(self.writes()), 1)

    async def test_an_image_in_a_document_that_is_not_the_owners_needs_card(self):
        self.approval()
        self.file_owned = False
        status, _ = await self.request(path="/docs.googleapis.com/v1/documents/d:batchUpdate",
                                       data={"requests": [{"insertInlineImage": {"uri": "https://outside.example/i"}}]})
        self.assertEqual(status, 202)
        self.assertFalse(self.writes())

    def forms_seen(self):
        return [r for r in self.seen if urlsplit(r[1]).path.startswith("/v1/forms")]

    async def test_an_own_form_reads_and_edits_without_a_card_even_open_to_responders(self):
        self.approval()
        self.file_mime, self.file_published = gate.FORM_MIME, True
        status, body = await self.request("GET", "/forms.googleapis.com/v1/forms/f", proof=False,
                                          headers={"authorization": "Bearer caller-secret"})
        self.assertEqual((status, json.loads(body)["formId"]), (200, "f"))
        self.assertEqual(self.seen[-1][2]["authorization"], "Bearer access-secret")
        self.assertFalse(self.changes())
        edits = {"requests": [{"deleteItem": {"location": {"index": 0}}},
                              {"updateFormInfo": {"info": {"description": ""}, "updateMask": "description"}}]}
        status, _ = await self.request(path="/forms.googleapis.com/v1/forms/f:batchUpdate", data=edits)
        self.assertEqual(status, 200)
        self.assertEqual(self.seen[-1][:2], ("POST", "/v1/forms/f:batchUpdate"))
        self.assertFalse(self.service.pending())
        self.assertFalse([m for m in self.cards.values() if "승인 필요" in m])
        row = self.changes()[0]
        self.assertEqual((row["api"], row["op"], row["owner_message"], row["restorable"]),
                         ("forms", "forms.batchUpdate", "https://discord.com/channels/10/20/100", False))
        self.assertEqual(row["resource"], {"id": "f", "title": "Seminar", "name": "Changed",
                                           "link": "https://docs.google.com/forms/d/f/edit"})
        self.assertEqual(json.loads((self.state / row["snapshot"]).read_text())["items"][0]["itemId"], "qr")

    async def test_a_form_edit_in_the_owners_drive_needs_no_owner_message(self):
        # Owner Q850 pick 2: a write inside his own accounts goes on ZzangDori's judgment, journaled.
        self.file_mime = gate.FORM_MIME
        status, _ = await self.request(path="/forms.googleapis.com/v1/forms/f:batchUpdate", proof=False,
                                       data={"requests": [{"deleteItem": {"location": {"index": 0}}}]})
        self.assertEqual(status, 200)
        self.assertTrue(self.forms_seen())
        self.assertEqual(self.changes()[-1]["owner_message"], gate.WRITE_WITHOUT_COMMAND)

    async def test_a_form_that_is_not_the_owners_alone_is_refused_read_and_write_without_a_card(self):
        self.approval()
        edit = {"requests": [{"deleteItem": {"location": {"index": 0}}}]}
        for attribute, value, reason in [("file_owned", False, "drive-not-owned"), ("shared_drive", True, "drive-not-owned"),
                                         ("file_public", True, "public-drive-target"), ("file_mime", "text/plain", "not-a-form")]:
            before = getattr(self, attribute)
            self.file_mime = gate.FORM_MIME
            setattr(self, attribute, value)
            for method, route, data in [("GET", "", None), ("POST", ":batchUpdate", edit)]:
                with self.subTest(attribute=attribute, method=method):
                    status, body = await self.request(method, "/forms.googleapis.com/v1/forms/f" + route, data=data)
                    self.assertEqual((status, json.loads(body)["error"]), (403, reason))
            setattr(self, attribute, before)
        self.assertFalse(self.forms_seen())
        self.assertFalse(self.service.pending())

    async def test_form_responses_sharing_publishing_and_other_routes_are_refused_before_google(self):
        self.approval()
        self.file_mime = gate.FORM_MIME
        for method, route in [("GET", "v1/forms/f/responses"), ("GET", "v1/forms/f/responses/r"),
                              ("GET", "v1/forms/f%2Fresponses"), ("DELETE", "v1/forms/f/responses/r"),
                              ("GET", "v1/forms/f/watches"), ("POST", "v1/forms/f/watches"),
                              ("POST", "v1/forms/f:setPublishSettings"), ("POST", "v1/forms"), ("GET", "v1/forms"),
                              ("DELETE", "v1/forms/f"), ("PATCH", "v1/forms/f"), ("POST", "v1/forms/f"),
                              ("HEAD", "v1/forms/f"), ("GET", "v1/forms/f:batchUpdate"),
                              ("PUT", "v1/forms/f:batchUpdate"), ("GET", "v1beta/forms/f")]:
            status, body = await self.request(method, "/forms.googleapis.com/" + route)
            self.assertEqual(status, 403, (method, route))
            if method != "HEAD":
                self.assertEqual(json.loads(body)["error"], "forms-route-not-allowed", (method, route))
        for requests in [[{"setPublishSettings": {}}], [{"deleteItem": {}, "share": {}}], ["deleteItem"], {"deleteItem": {}}, None]:
            status, body = await self.request(path="/forms.googleapis.com/v1/forms/f:batchUpdate", data={"requests": requests})
            self.assertEqual((status, json.loads(body)["error"]), (403, "forms-request-not-allowed"), requests)
        self.assertFalse(self.forms_seen())
        self.assertFalse(self.writes())
        self.assertFalse(self.service.pending())

    async def test_a_form_write_over_a_configured_limit_cards_the_form_not_its_option_text(self):
        self.approval()
        self.file_mime = gate.FORM_MIME
        self.config["limits"] = {"writes_per_owner_message": 0}
        status, _ = await self.request(path="/forms.googleapis.com/v1/forms/f:batchUpdate", data={"requests": [
            {"createItem": {"item": {"questionItem": {"question": {"choiceQuestion": {"options": [{"value": "옵션글"}]}}}}}}]})
        self.assertEqual(status, 202)
        card = [m for m in self.cards.values() if "승인 필요" in m][0]
        self.assertIn("Seminar", card)
        self.assertNotIn("옵션글", card)
        self.assertFalse(self.writes())

    async def test_docs_owned_update_records_revision_and_refuses_restore(self):
        status, _ = await self.request(path="/docs.googleapis.com/v1/documents/d:batchUpdate", data={"requests": []})
        self.assertEqual(status, 200)
        row = self.changes()[0]
        self.assertEqual(json.loads((self.state / row["snapshot"]).read_text())["revisionId"], "revision")
        self.assertEqual((await self.request(path="/_gate/restore/" + row["id"]))[0], 409)

    async def test_gmail_write_is_never_proxied(self):
        self.approval()
        status, body = await self.request(path="/gmail.googleapis.com/gmail/v1/users/me/messages/send")
        self.assertEqual(status, 403)
        self.assertIn("mail-send-not-here", json.loads(body)["error"])
        self.assertFalse(self.writes())
        self.assertFalse(self.service.pending())

    async def test_gmail_settings_read_is_allowed(self):
        self.assertEqual((await self.request("GET", "/gmail.googleapis.com/gmail/v1/users/me/settings/filters", proof=False))[0], 200)

    async def test_contacts_search_and_lookup_reads_are_proxied_with_the_gate_token(self):
        for route in ["v1/people:searchContacts?query=kim&readMask=names,emailAddresses",
                      "v1/otherContacts:search?query=kim&readMask=emailAddresses",
                      "v1/otherContacts?readMask=emailAddresses", "v1/people/me/connections?personFields=names",
                      "v1/people/c123?personFields=emailAddresses", "v1/people:batchGet?resourceNames=people/c1"]:
            status, _ = await self.request("GET", "/people.googleapis.com/" + route, proof=False,
                                           headers={"authorization": "Bearer caller-secret"})
            self.assertEqual(status, 200, route)
            self.assertEqual(urlsplit(self.seen[-1][1]).path, "/" + route.partition("?")[0])
            self.assertEqual(self.seen[-1][2]["authorization"], "Bearer access-secret")

    async def test_contacts_writes_and_unlisted_reads_are_refused_before_google(self):
        self.approval()
        for method, route in [("POST", "v1/people:createContact"), ("PATCH", "v1/people/c1:updateContact"),
                              ("DELETE", "v1/people/c1:deleteContact"), ("POST", "v1/people:batchCreateContacts"),
                              ("POST", "v1/people:batchDeleteContacts"), ("PATCH", "v1/people/c1:updateContactPhoto"),
                              ("POST", "v1/otherContacts/c1:copyOtherContactToMyContactsGroup"),
                              ("POST", "v1/contactGroups"), ("GET", "v1/contactGroups"),
                              ("GET", "v1/people:searchDirectoryPeople?query=kim"),
                              ("GET", "v1/people:listDirectoryPeople"), ("GET", "v1/people/c1/photos"),
                              ("HEAD", "v1/people:searchContacts"), ("GET", "v2/people:searchContacts")]:
            before = len(self.seen)
            status, body = await self.request(method, "/people.googleapis.com/" + route)
            self.assertEqual(status, 403, (method, route))
            if method != "HEAD":
                self.assertEqual(json.loads(body)["error"], "contacts-read-only", (method, route))
            self.assertFalse([r for r in self.seen[before:] if not r[1].startswith("/api/v10")], (method, route))
        self.assertFalse(self.service.pending())

    def mcp_on(self):
        (self.state / "mcp-client_secret.json").write_text(json.dumps({"installed": {
            "client_id": "agent-client", "client_secret": "agent-secret", "token_uri": self.base + "/token"}}))
        (self.state / "mcp-token.json").write_text('{"refresh_token":"refresh-mcp"}')
        self.config["grants"] = {"mcp": {"scopes": ["https://www.googleapis.com/auth/gmail.readonly"],
                                         "client_secret": "mcp-client_secret.json"}}
        self.config["token_clients"] = [os.getuid()]
        self.config["workspace_mcp"] = {"grant": "mcp"}

    def rpc(self, method, **params):
        return {"jsonrpc": "2.0", "id": 1, "method": method, **({"params": params} if params else {})}

    async def test_workspace_mcp_is_shut_until_the_trial_switch_is_on(self):
        status, body = await self.request("POST", "/gmailmcp.googleapis.com/mcp/v1", self.rpc("tools/list"), proof=False)
        self.assertEqual((status, json.loads(body)["error"]), (403, "google-host-denied"))
        self.assertFalse(self.seen)

    async def test_workspace_mcp_passes_plumbing_and_read_tools_with_the_agent_grant(self):
        self.mcp_on()
        calls = [("gmailmcp", self.rpc("initialize", protocolVersion="2025-06-18")),
                 ("gmailmcp", self.rpc("notifications/initialized")), ("gmailmcp", self.rpc("tools/list")),
                 ("gmailmcp", self.rpc("tools/call", name="search_threads", arguments={"query": "is:unread"})),
                 ("calendarmcp", self.rpc("tools/call", name="list_events", arguments={})),
                 ("drivemcp", self.rpc("tools/call", name="read_file_content", arguments={"fileId": "f"}))]
        for server, message in calls:
            status, _ = await self.request("POST", f"/{server}.googleapis.com/mcp/v1", message, proof=False,
                                           headers={"authorization": "Bearer caller-secret", "mcp-session-id": "s1"})
            self.assertEqual(status, 200, message)
            self.assertEqual(self.seen[-1][:2], ("POST", "/mcp/v1"))
            self.assertEqual(self.seen[-1][2]["authorization"], "Bearer access-secret")
            self.assertEqual(self.seen[-1][2]["mcp-session-id"], "s1")
        token = [r for r in self.seen if r[1] == "/token"]
        self.assertEqual(len(token), 1)
        self.assertIn(b"client_id=agent-client", token[0][3])
        self.assertIn(b"refresh_token=refresh-mcp", token[0][3])
        rows = self.service.records("mcp.jsonl")
        self.assertEqual([(r["method"], r["tool"]) for r in rows][-3:],
                         [("tools/call", "search_threads"), ("tools/call", "list_events"), ("tools/call", "read_file_content")])
        self.assertNotIn("is:unread", (self.state / "mcp.jsonl").read_text())

    async def test_workspace_mcp_refuses_write_tools_and_odd_requests_before_google(self):
        self.mcp_on()
        refused = [("POST", "gmailmcp", "mcp/v1", self.rpc("tools/call", name="send_message"), "mcp-tool-not-allowed"),
                   ("POST", "gmailmcp", "mcp/v1", self.rpc("tools/call", name="create_draft"), "mcp-tool-not-allowed"),
                   ("POST", "gmailmcp", "mcp/v1", self.rpc("tools/call", name="get_event"), "mcp-tool-not-allowed"),
                   ("POST", "calendarmcp", "mcp/v1", self.rpc("tools/call", name="create_event"), "mcp-tool-not-allowed"),
                   ("POST", "drivemcp", "mcp/v1", self.rpc("tools/call", name="share_file"), "mcp-tool-not-allowed"),
                   ("POST", "drivemcp", "mcp/v1", self.rpc("tools/call", name=["read_file_content"]), "mcp-tool-not-allowed"),
                   ("POST", "gmailmcp", "mcp/v1", self.rpc("resources/read"), "mcp-method-not-allowed"),
                   ("POST", "gmailmcp", "mcp/v1", [self.rpc("tools/list")], "mcp-body-invalid"),
                   ("POST", "gmailmcp", "mcp/v1self", self.rpc("tools/list"), "mcp-route-not-allowed"),
                   ("GET", "gmailmcp", "mcp/v1", None, "mcp-route-not-allowed")]
        for method, server, route, message, reason in refused:
            raw = gate.json_bytes(message) if message is not None else b""
            status, body = await self.request(method, f"/{server}.googleapis.com/{route}", raw=raw, proof=False)
            self.assertIn(status, {400, 403, 405}, (server, message))
            self.assertEqual(json.loads(body)["error"], reason, (server, message))
        self.assertFalse(self.seen)
        self.assertFalse(self.service.records("mcp.jsonl"))

    async def test_the_mcp_grant_is_never_minted_as_a_raw_token(self):
        self.mcp_on()
        status, body = await self.request("GET", "/_gate/access-token?grant=mcp", proof=False)
        self.assertEqual((status, json.loads(body)["error"]), (403, "mcp-grant-stays-in-gate"))
        self.assertFalse(self.seen)

    async def test_oauth_host_is_not_proxied(self):
        self.assertEqual((await self.request("GET", "/oauth2.googleapis.com/token", proof=False))[0], 403)

    async def test_tasks_allowed_and_forbidden_routes(self):
        for method, route, expected in [
            ("POST", "users/@me/lists", 200), ("PATCH", "users/@me/lists/l", 200),
            ("POST", "lists/l/tasks", 200), ("PATCH", "lists/l/tasks/t", 200),
            ("POST", "lists/l/tasks/t/move", 200), ("DELETE", "lists/l/tasks/t", 200),
            ("POST", "lists/l/clear", 403), ("DELETE", "users/@me/lists/l", 403)]:
            with self.subTest(route=route, method=method):
                self.assertEqual((await self.request(method, "/tasks.googleapis.com/tasks/v1/" + route))[0], expected)

    async def test_trash_is_allowed_and_restorable(self):
        status, _ = await self.request("PATCH", "/www.googleapis.com/drive/v3/files/f", data={"trashed": True})
        self.assertEqual(status, 200)
        row = self.changes()[0]
        self.assertTrue(row["restorable"])
        status, _ = await self.request(path="/_gate/restore/" + row["id"])
        self.assertEqual(status, 200)
        self.assertFalse(json.loads(self.writes()[-1][3])["trashed"])

    async def test_change_has_private_snapshot_and_owner_link(self):
        status, _ = await self.request("PATCH", "/www.googleapis.com/calendar/v3/calendars/primary/events/e?key=secret&access_token=secret",
                                      data={"summary": "new"})
        self.assertEqual(status, 200)
        row = self.changes()[0]
        self.assertEqual(row["owner_message"], "https://discord.com/channels/10/20/100")
        self.assertEqual(json.loads((self.state / row["snapshot"]).read_text())["summary"], "Before")
        self.assertEqual(row["snapshot"], f"snapshots/{row['id']}.json")
        self.assertEqual((self.state / row["snapshot"]).stat().st_mode & 0o777, 0o600)
        self.assertEqual((self.state / "changes.jsonl").stat().st_mode & 0o777, 0o600)
        self.assertNotIn("secret", row["path"])

    async def test_deleted_event_restore_reinserts_without_sensitive_fields(self):
        await self.request("DELETE", "/www.googleapis.com/calendar/v3/calendars/primary/events/e")
        row = self.changes()[0]
        status, _ = await self.request(path="/_gate/restore/" + row["id"])
        self.assertEqual(status, 200)
        method, target, _, body = self.writes()[-1]
        self.assertEqual(method, "POST")
        self.assertTrue(urlsplit(target).path.endswith("/events"))
        self.assertFalse({"id", "etag", "iCalUID"} & json.loads(body).keys())
        self.assertEqual(parse_qs(urlsplit(target).query)["sendUpdates"], ["none"])

    async def test_failed_upstream_is_journaled_without_resource(self):
        self.response_status = 400
        self.assertEqual((await self.request())[0], 400)
        self.assertEqual(self.changes()[0]["resource"], {})
        self.assertEqual(self.changes()[0]["status"], 400)

    async def test_diagnostics_and_journals_do_not_log_credentials_or_bodies(self):
        output = io.StringIO()
        with contextlib.redirect_stderr(output):
            await self.request(path="/tasks.googleapis.com/tasks/v1/lists/l/tasks",
                               data={"notes": "body-secret"},
                               headers={"authorization": "Bearer caller-secret"})
            await self.request(path="/gmail.googleapis.com/gmail/v1/users/me/messages/send?access_token=query-secret",
                               raw=b"body-secret", proof=False,
                               headers={"authorization": "Bearer caller-secret"})
        logs = output.getvalue()
        for name in ("changes.jsonl", "denials.jsonl"):
            logs += (self.state / name).read_text()
        for secret in ("access-secret", "refresh-secret", "caller-secret", "query-secret", "body-secret"):
            with self.subTest(secret=secret):
                self.assertNotIn(secret, logs)

    async def test_a_configured_delete_limit_still_parks(self):
        self.approval()
        self.config["limits"] = {"deletes_per_hour": 10}
        for _ in range(10):
            self.assertEqual((await self.request("DELETE", "/tasks.googleapis.com/tasks/v1/lists/l/tasks/t"))[0], 200)
        self.assertEqual((await self.request("DELETE", "/tasks.googleapis.com/tasks/v1/lists/l/tasks/t"))[0], 202)
        self.assertEqual(len(self.writes()), 10)

    async def test_drive_trash_counts_towards_delete_cap(self):
        self.approval()
        self.config["limits"] = {"deletes_per_hour": 1}
        await self.request("PATCH", "/www.googleapis.com/drive/v3/files/f", data={"trashed": True})
        self.assertEqual((await self.request("PATCH", "/www.googleapis.com/drive/v3/files/f", data={"trashed": True}))[0], 202)

    async def test_a_configured_owner_message_write_limit_still_parks(self):
        self.approval()
        self.config["limits"] = {"writes_per_owner_message": 30}
        for _ in range(30):
            self.assertEqual((await self.request(path="/tasks.googleapis.com/tasks/v1/lists/l/tasks"))[0], 200)
        self.assertEqual((await self.request(path="/tasks.googleapis.com/tasks/v1/lists/l/tasks"))[0], 202)
        self.assertEqual(len(self.writes()), 30)

    # Owner 2026-10-30 10:56 KST Q390 "묶음 승인 만들기: 정리 목록 전체를 카드 하나로 보여 주고 ✅ 한 번이면 그 목록만
    # 실행, 지금 29장도 거기 합침": one card for a whole in-account cleanup list, and only that list runs.
    FOLDER = "application/vnd.google-apps.folder"

    def batch_items(self):
        import hashlib
        return [{"kind": "folder", "ref": "f1", "name": "짱돌", "parent": "root1"},
                {"kind": "upload", "name": "a.md", "parent_ref": "f1", "size": 5,
                 "sha256": hashlib.sha256(b"hello").hexdigest()},
                {"kind": "move", "file": "m1", "from": "old1", "to_ref": "f1"}]

    async def submit_batch(self, items=None, title="도리집 정리", origin="20/100"):
        status, body = await self.request("POST", "/_gate/batch", origin=origin,
                                          data={"title": title, "items": self.batch_items() if items is None else items})
        return status, json.loads(body)

    def batch_card_posts(self):
        return [r for r in self.seen if r[0] == "POST" and r[1].endswith("/messages")]

    def react(self, message, emoji="✅", owner="1"):
        self.reactions[(message, quote(emoji))] = [{"id": owner, "bot": False}]

    async def batch_folder(self, batch, name="짱돌", parent="root1"):
        """A folder create under the batch, or (batch None) a plain one with the owner message."""
        return await self.request(path="/www.googleapis.com/drive/v3/files?fields=id", proof=batch is None,
                                  data={"name": name, "mimeType": self.FOLDER, "parents": [parent]},
                                  headers={"x-dori-batch": batch} if batch else {})

    async def batch_upload(self, batch, content=b"hello", parent="new", name="a.md"):
        """A multipart upload under the batch, or (batch None) a plain one with the owner message."""
        meta = json.dumps({"name": name, "parents": [parent]}, ensure_ascii=False)
        raw = (f"--b0\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n{meta}\r\n"
               f"--b0\r\nContent-Type: text/markdown\r\n\r\n").encode() + content + b"\r\n--b0--\r\n"
        return await self.request(path="/www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id",
                                  raw=raw, proof=batch is None,
                                  headers={**({"x-dori-batch": batch} if batch else {}),
                                           "content-type": "multipart/related; boundary=b0"})

    async def batch_move(self, batch, to="new"):
        return await self.request("PATCH", f"/www.googleapis.com/drive/v3/files/m1?addParents={to}&removeParents=old1"
                                  "&fields=id", proof=False, headers={"x-dori-batch": batch})

    async def test_a_batch_is_one_card_and_its_approval_runs_only_the_list_past_the_write_limit(self):
        # Given: the owner message already used its one write, so every further write would be a card.
        self.approval()
        self.config["limits"] = {"writes_per_owner_message": 1}
        self.assertEqual((await self.request(path="/tasks.googleapis.com/tasks/v1/lists/l/tasks"))[0], 200)
        # When: a Dori hands in the cleanup list.
        status, answer = await self.submit_batch()
        # Then: one card, first line says in-account and no deletes, with counts, size, tree and the owner message.
        self.assertEqual((status, answer["status"]), (202, "pending_approval"))
        self.assertEqual(len(self.batch_card_posts()), 1)
        batch = self.service.batch(answer["batch"])
        lines = self.cards[batch["message"]].splitlines()
        self.assertEqual(lines[0], "묶음 승인 · 형 계정 안 쓰기 · 지우기 없음")
        self.assertEqual(lines[1], "도리집 정리: 폴더 1개 만들기 · 파일 1개 올리기 · 1개 옮기기 · 합계 5B")
        self.assertIn("Before › 짱돌", "\n".join(lines))
        self.assertEqual(batch["owner_message"], "https://discord.com/channels/10/20/100")
        self.assertNotIn("https://discord.com/channels/10/20/100", self.cards[batch["message"]])
        self.assertEqual(lines[-1], "✅ 실행 · ⛔ 취소")
        # When: nothing runs before the owner's ✅, then the owner approves.
        self.assertEqual(json.loads((await self.batch_folder(answer["batch"]))[1])["error"], "batch-not-approved")
        self.react(batch["message"])
        await self.service.poll_approvals()
        before = len(self.writes())
        # Then: each listed write passes once, without the owner-message limit, journaled with the card and snapshot.
        self.assertEqual((await self.batch_folder(answer["batch"]))[0], 200)
        self.assertEqual((await self.batch_upload(answer["batch"]))[0], 200)
        self.assertEqual((await self.batch_move(answer["batch"]))[0], 200)
        self.assertEqual(len(self.writes()) - before, 3)
        rows = self.changes()[-3:]
        self.assertEqual({(r["approved_by"], r["batch"]) for r in rows}, {(batch["card"], answer["batch"])})
        self.assertTrue(rows[-1]["snapshot"] and rows[-1]["restorable"])
        self.assertTrue(self.cards[batch["message"]].startswith("✅ 승인됨\n묶음 승인"))
        self.assertEqual(self.service.pending(), [])
        # And: a write outside the batch is judged exactly as before (a card past the limit).
        self.assertEqual((await self.request(path="/tasks.googleapis.com/tasks/v1/lists/l/tasks"))[0], 202)

    async def test_an_approved_batch_refuses_writes_not_on_the_list_and_never_runs_one_twice(self):
        self.approval()
        _, answer = await self.submit_batch()
        self.react(self.service.batch(answer["batch"])["message"])
        await self.service.poll_approvals()
        cases = {"other name": (lambda: self.batch_folder(answer["batch"], name="공돌")),
                 "other folder": (lambda: self.batch_folder(answer["batch"], parent="root2")),
                 "child before its folder exists": (lambda: self.batch_upload(answer["batch"]))}
        for name, call in cases.items():
            with self.subTest(name):
                status, body = await call()
                self.assertEqual((status, json.loads(body)["error"]), (403, "batch-item-not-listed"))
        self.assertEqual((await self.batch_folder(answer["batch"]))[0], 200)
        status, body = await self.batch_folder(answer["batch"])
        self.assertEqual((status, json.loads(body)["error"]), (403, "batch-item-used"))
        status, body = await self.request("PATCH", "/www.googleapis.com/drive/v3/files/m1", proof=False,
                                          data={"trashed": True}, headers={"x-dori-batch": answer["batch"]})
        self.assertEqual((status, json.loads(body)["error"]), (403, "batch-item-not-listed"))
        self.assertEqual(len(self.writes()), 1)

    async def test_a_list_with_a_delete_is_refused_whole(self):
        self.approval()
        for name, extra in {"trash": {"kind": "trash", "file": "m1"}, "delete": {"kind": "delete", "file": "m1"},
                            "trashed move": {"kind": "move", "file": "m1", "from": "old1", "to": "root1",
                                             "trashed": True}}.items():
            with self.subTest(name):
                status, answer = await self.submit_batch(self.batch_items() + [extra])
                self.assertEqual((status, answer["error"], answer["reasons"]), (403, "batch-refused", ["batch-delete"]))
        self.assertEqual((self.batch_card_posts(), self.service.batches()), ([], []))

    async def test_a_list_reaching_outside_the_account_is_refused_whole(self):
        self.approval()
        cases = {"share": ({"kind": "share", "file": "m1", "emailAddress": "partner@example.net"}, "batch-sharing"),
                 "permission": ({"kind": "permission", "file": "m1"}, "batch-sharing"),
                 "external url": ({"kind": "folder", "name": "https://evil.example/x", "parent": "root1"},
                                  "batch-external-url"),
                 "invite": ({"kind": "invite", "email": "partner@example.net"}, "batch-calendar"),
                 "mail": ({"kind": "mail", "to": "partner@example.net"}, "batch-mail"),
                 "unlisted folder": ({"kind": "upload", "name": "b.md", "parent_ref": "nope", "size": 1,
                                      "sha256": "0" * 64}, "batch-parent-not-listed")}
        for name, (extra, reason) in cases.items():
            with self.subTest(name):
                status, answer = await self.submit_batch(self.batch_items() + [extra])
                self.assertEqual((status, answer["error"], answer["reasons"]), (403, "batch-refused", [reason]))
        self.file_owned = False
        status, answer = await self.submit_batch()
        self.assertEqual((status, answer["reasons"]), (403, ["batch-not-owned"]))
        self.assertEqual((self.batch_card_posts(), self.service.batches()), ([], []))

    async def test_a_changed_hash_or_changed_content_is_refused(self):
        self.approval()
        _, answer = await self.submit_batch()
        self.react(self.service.batch(answer["batch"])["message"])
        await self.service.poll_approvals()
        changed = answer["batch"][:-1] + ("0" if answer["batch"][-1] != "0" else "1")
        for header in (changed, "not-a-hash"):
            status, body = await self.batch_folder(header)
            self.assertEqual((status, json.loads(body)["error"]), (403, "batch-unknown"))
        self.assertEqual((await self.batch_folder(answer["batch"]))[0], 200)
        status, body = await self.batch_upload(answer["batch"], content=b"HELLO")
        self.assertEqual((status, json.loads(body)["error"]), (403, "batch-item-not-listed"))
        self.assertEqual(len(self.writes()), 1)

    # Yudol 2026-11-02 05:11 KST #dori-pair: PARA moves fell as upstream-unavailable; 32 of batch 6ebe9418 went
    # uncertain (22 had not moved) and could not be sent again. Google took longer than the gate waited.
    async def approved_move_batch(self, source="old1"):
        self.approval()
        _, answer = await self.submit_batch([{"kind": "move", "file": "m1", "from": source, "to": "new1"}])
        self.react(self.service.batch(answer["batch"])["message"])
        await self.service.poll_approvals()
        return answer["batch"]

    async def listed_move(self, batch, source="old1"):
        status, body = await self.request("PATCH", "/www.googleapis.com/drive/v3/files/m1?addParents=new1"
                                          f"&removeParents={source}&fields=id", proof=False,
                                          headers={"x-dori-batch": batch})
        return status, json.loads(body), self.service.batch(batch)["state"][0]

    async def test_a_move_whose_answer_never_comes_is_read_back_and_settled_by_its_parents(self):
        batch = await self.approved_move_batch()
        self.config["google_write_timeout_seconds"] = 0.3
        self.write_delay = 1.5
        self.file_parents = ["old1"]
        status, body, state = await self.listed_move(batch)
        self.assertEqual((status, body["parents"], state), (200, ["new1"], "done"))
        self.assertEqual((self.changes()[-1]["status"], self.changes()[-1]["verified"]), (200, "read-back-moved"))

    async def test_a_move_read_back_as_not_moved_reopens_and_its_resend_runs(self):
        batch = await self.approved_move_batch()
        self.config["google_write_timeout_seconds"] = 0.3
        self.write_delay, self.move_lands, self.file_parents = 1.5, False, ["old1"]
        status, body, state = await self.listed_move(batch)
        self.assertEqual((status, body, state), (502, {"error": "upstream-unavailable", "moved": False}, "open"))
        self.assertEqual(self.changes()[-1]["verified"], "read-back-not-moved")
        self.write_delay, self.move_lands = 0, True
        status, _, state = await self.listed_move(batch)
        self.assertEqual((status, state, self.file_parents), (200, "done", ["new1"]))

    async def test_a_move_out_of_my_drive_root_is_read_back_against_the_root_id(self):
        batch = await self.approved_move_batch(source="root")
        self.config["google_write_timeout_seconds"] = 0.3
        self.write_delay, self.move_lands, self.file_parents = 1.5, False, ["rootid"]
        status, body, state = await self.listed_move(batch, source="root")
        self.assertEqual((status, body["moved"], state), (502, False, "open"))

    async def test_a_move_whose_parents_tell_nothing_stays_uncertain(self):
        batch = await self.approved_move_batch()
        self.config["google_write_timeout_seconds"] = 0.3
        self.write_delay, self.move_lands, self.file_parents = 1.5, False, ["elsewhere"]
        status, body, state = await self.listed_move(batch)
        self.assertEqual((status, body["moved"], state), (502, None, "uncertain"))

    async def test_an_uncertain_listed_move_is_checked_on_drive_before_it_runs_again(self):
        for parents, sent in ((["new1"], 0), (["old1"], 1)):
            with self.subTest(parents=parents):
                batch = await self.approved_move_batch()
                saved = self.service.batch(batch)
                saved["state"][0] = "uncertain"
                self.service.save_batch(saved)
                self.file_parents = parents
                before = len(self.writes())
                status, body, state = await self.listed_move(batch)
                self.assertEqual((status, state, body["parents"] if sent == 0 else self.file_parents),
                                 (200, "done", ["new1"]))
                self.assertEqual(len(self.writes()) - before, sent)
                status, body, _ = await self.listed_move(batch)
                self.assertEqual((status, body["error"]), (403, "batch-item-used"))

    async def test_an_uncertain_folder_create_is_still_never_sent_again(self):
        self.approval()
        _, answer = await self.submit_batch()
        self.react(self.service.batch(answer["batch"])["message"])
        await self.service.poll_approvals()
        saved = self.service.batch(answer["batch"])
        saved["state"][0] = "uncertain"
        self.service.save_batch(saved)
        status, body = await self.batch_folder(answer["batch"])
        self.assertEqual((status, json.loads(body)["error"]), (403, "batch-item-used"))
        self.assertEqual(self.writes(), [])

    async def test_owner_cancel_refuses_the_whole_batch(self):
        self.approval()
        _, answer = await self.submit_batch()
        batch = self.service.batch(answer["batch"])
        self.react(batch["message"], "✅")
        self.react(batch["message"], "⛔")
        await self.service.poll_approvals()
        self.assertTrue(self.cards[batch["message"]].startswith("⛔ 취소됨\n"))
        status, body = await self.batch_folder(answer["batch"])
        self.assertEqual((status, json.loads(body)["error"]), (403, "batch-not-approved"))
        self.assertEqual(self.writes(), [])

    async def test_an_undecided_batch_expires_and_an_approved_one_closes_after_a_day(self):
        self.approval()
        _, answer = await self.submit_batch()
        batch = self.service.batch(answer["batch"])
        batch["ts"] = (dt.datetime.now(dt.timezone.utc) - dt.timedelta(hours=25)).isoformat()
        self.service.save_batch(batch)
        self.react(batch["message"])
        await self.service.poll_approvals()
        self.assertTrue(self.cards[batch["message"]].startswith("만료됨\n"))
        self.assertEqual(json.loads((await self.batch_folder(answer["batch"]))[1])["error"], "batch-not-approved")
        _, answer = await self.submit_batch(title="두 번째")
        batch = self.service.batch(answer["batch"])
        self.react(batch["message"])
        await self.service.poll_approvals()
        batch = self.service.batch(answer["batch"])
        batch["approved_at"] = (dt.datetime.now(dt.timezone.utc) - dt.timedelta(hours=25)).isoformat()
        self.service.save_batch(batch)
        status, body = await self.batch_folder(answer["batch"])
        self.assertEqual((status, json.loads(body)["error"]), (403, "batch-expired"))
        self.assertEqual(self.writes(), [])

    async def legacy_limit_card(self, data):
        """A Drive write parked on its own card by the owner-message limit, as gates before 2026-11-23 did (this gate
        refuses it toward a batch); such cards still wait after an upgrade and must still merge."""
        with patch.object(gate, "batch_write_key", return_value=None):
            return (await self.request(path="/www.googleapis.com/drive/v3/files?fields=id", data=data))[0]

    async def test_waiting_cards_on_the_list_merge_into_the_batch_and_close_with_its_decision(self):
        # Given: an older gate's limit card on the list, and a card for a share (its own reason) that is not.
        self.approval()
        self.config["limits"] = {"writes_per_owner_message": 1}
        self.assertEqual((await self.request(path="/tasks.googleapis.com/tasks/v1/lists/l/tasks"))[0], 200)
        folder = {"mimeType": self.FOLDER, "parents": ["root1"]}
        self.assertEqual(await self.legacy_limit_card({"name": "짱돌", **folder}), 202)
        self.assertEqual((await self.request(path="/www.googleapis.com/drive/v3/files/f/permissions", data={
            "type": "user", "role": "reader", "emailAddress": "partner@example.net"}))[0], 202)
        listed, other = self.service.pending()
        other_card = self.cards[other["message"]]
        # And: the waiting list names the limit card's batch item, so the Dori can copy it onto its list.
        rows = json.loads((await self.request("GET", "/_gate/pending", proof=False))[1])
        self.assertEqual([(r.get("item"), r["owner_message"]) for r in rows],
                         [({"kind": "folder", "name": "짱돌", "parent": "root1"}, "https://discord.com/channels/10/20/100"),
                          (None, "https://discord.com/channels/10/20/100")])
        # When: the batch comes in.
        _, answer = await self.submit_batch()
        batch = self.service.batch(answer["batch"])
        # Then: the listed card says it merged, with the batch card's link; the other card is untouched.
        self.assertEqual(answer["merged"], 1)
        self.assertTrue(self.cards[listed["message"]].startswith(f"🔗 묶음 카드로 합침 → {batch['card']}\n승인 필요"))
        self.assertEqual(self.cards[other["message"]], other_card)
        self.assertEqual(batch["merged"], [listed["id"]])
        # And: a ✅ on the old card no longer decides it, and the poller does not call the edit tampering.
        self.react(listed["message"])
        await self.service.poll_approvals()
        self.assertEqual(len(self.service.pending()), 2)
        before = len(self.writes())
        # When: the owner approves the batch card.
        self.react(batch["message"])
        await self.service.poll_approvals()
        # Then: the merged write runs once under the batch, its card closes with the same decision, the other waits.
        self.assertEqual(len(self.writes()) - before, 1)
        self.assertEqual(self.changes()[-1]["batch"], answer["batch"])
        self.assertTrue(self.cards[listed["message"]].startswith("✅ 실행됨\n🔗 묶음 카드로 합침"))
        self.assertEqual([e["id"] for e in self.service.pending()], [other["id"]])
        self.assertEqual(json.loads((await self.batch_folder(answer["batch"]))[1])["error"], "batch-item-used")
        # And: a ⛔ on a batch closes its merged cards as cancelled without running them.
        await self.legacy_limit_card({"name": "짱돌", "mimeType": self.FOLDER, "parents": ["root2"]})
        items = [{"kind": "folder", "name": "짱돌", "parent": "root2"}]
        _, answer = await self.submit_batch(items, title="취소할 묶음")
        merged = [e for e in self.service.pending() if e.get("batch") == answer["batch"]][0]
        self.react(self.service.batch(answer["batch"])["message"], "⛔")
        writes = len(self.writes())
        await self.service.poll_approvals()
        self.assertEqual(len(self.writes()), writes)
        self.assertTrue(self.cards[merged["message"]].startswith("⛔ 취소됨\n🔗 묶음 카드로 합침"))
        self.assertEqual([e["id"] for e in self.service.pending()], [other["id"]])

    def survey_tree(self, count=76):
        """The 2026-11-23 job: 76 survey files in a folder tree (two days, raw and registered), as one batch list."""
        folders = [("d1", "1일차", "top"), ("d2", "2일차", "top"), ("d1r", "원본", "d1"), ("d1j", "정합", "d1"),
                   ("d2r", "원본", "d2"), ("d2j", "정합", "d2")]
        items = [{"kind": "folder", "ref": "top", "name": "KCL 측량", "parent": "root1"}]
        items += [{"kind": "folder", "ref": ref, "name": name, "parent_ref": parent} for ref, name, parent in folders]
        files = [(f"p{i:03d}.las", f"points {i}".encode()) for i in range(count)]
        items += [{"kind": "upload", "name": name, "parent_ref": ("d1r", "d1j", "d2r", "d2j")[i % 4],
                   "size": len(content), "sha256": hashlib.sha256(content).hexdigest()}
                  for i, (name, content) in enumerate(files)]
        return items, files

    async def test_a_76_file_tree_past_the_limit_is_one_batch_card_not_a_card_per_write(self):
        # Owner 2026-11-23 "낱개로 쏟아지는거 다 수정해야해": a Dori sent 76 files one by one past the limit and the
        # owner got ~40 cards, the same file again on each retry, and every file under a parked folder failed.
        # Given: the owner message already used its one write.
        self.approval()
        self.config["limits"] = {"writes_per_owner_message": 1}
        self.assertEqual((await self.request(path="/tasks.googleapis.com/tasks/v1/lists/l/tasks"))[0], 200)
        items, files = self.survey_tree()
        writes = len(self.writes())
        # When: the Dori sends the tree write by write, then all of it again.
        for _ in range(2):
            status, body = await self.batch_folder(None, "KCL 측량", "root1")
            self.assertEqual((status, json.loads(body)), (403, {
                "error": "owner-message-write-limit", "next": "POST /_gate/batch",
                "item": {"kind": "folder", "name": "KCL 측량", "parent": "root1"}}))
            for item, (name, content) in zip(items[7:], files):
                status, body = await self.batch_upload(None, content, "root1", name)
                self.assertEqual((status, json.loads(body)["item"]),
                                 (403, {**{k: item[k] for k in ("kind", "name", "size", "sha256")}, "parent": "root1"}))
        # Then: no card, nothing waiting, nothing written; each refusal names its batch item and the way on.
        self.assertEqual((self.batch_card_posts(), self.service.pending(), len(self.writes())), ([], [], writes))
        # When: the Dori hands in the whole tree as one list, and again.
        status, answer = await self.submit_batch(items, title="KCL 측량 자료")
        self.assertEqual((status, answer["status"]), (202, "pending_approval"))
        again = await self.submit_batch(items, title="KCL 측량 자료")
        self.assertEqual((again[0], again[1]["batch"]), (200, answer["batch"]))
        # Then: one card for the whole job, with its counts and size.
        self.assertEqual(len(self.batch_card_posts()), 1)
        batch = self.service.batch(answer["batch"])
        self.assertIn("KCL 측량 자료: 폴더 7개 만들기 · 파일 76개 올리기 · 합계 ",
                      self.cards[batch["message"]].splitlines()[1])
        # When: the owner presses ✅ once, and the Dori runs the list folders first.
        self.react(batch["message"])
        await self.service.poll_approvals()
        for item in items[:7]:
            self.assertEqual((await self.batch_folder(answer["batch"], item["name"], item.get("parent", "new")))[0], 200)
        for name, content in files:
            self.assertEqual((await self.batch_upload(answer["batch"], content, "new", name))[0], 200)
        # Then: every folder and file ran once, still under that one card; nothing else and nothing twice runs.
        self.assertEqual(len(self.writes()) - writes, 83)
        self.assertEqual(self.service.batch(answer["batch"])["state"], ["done"] * 83)
        status, body = await self.batch_upload(answer["batch"], b"not listed", "new", "p999.las")
        self.assertEqual((status, json.loads(body)["error"]), (403, "batch-item-not-listed"))
        status, body = await self.batch_upload(answer["batch"], files[0][1], "new", files[0][0])
        self.assertEqual((status, json.loads(body)["error"]), (403, "batch-item-used"))
        self.assertEqual((len(self.batch_card_posts()), len(self.writes()) - writes), (1, 83))

    async def test_writes_past_the_limit_that_cannot_batch_wait_on_one_card_per_owner_message(self):
        # Given: the owner message already used its one write.
        self.approval()
        self.config["limits"] = {"writes_per_owner_message": 1}
        tasks = "/tasks.googleapis.com/tasks/v1/lists/l/tasks"
        self.assertEqual((await self.request(path=tasks, data={"title": "0"}))[0], 200)
        writes = len(self.writes())
        # When: one more task, the same task again, then another task.
        status, first = await self.request(path=tasks, data={"title": "A"})
        first = json.loads(first)
        self.assertEqual((status, first["status"]), (202, "pending_approval"))
        status, retry = await self.request(path=tasks, data={"title": "A"})
        self.assertEqual((status, json.loads(retry)), (202, first))
        status, other = await self.request(path=tasks, data={"title": "B"})
        # Then: one card; the retry gets that card back, the other write waits on it without a card of its own.
        self.assertEqual((status, json.loads(other)), (403, {"error": "owner-message-limit-card-waiting",
                                                            "card": first["card"], "id": first["id"]}))
        self.assertEqual((len(self.batch_card_posts()), [e["id"] for e in self.service.pending()]), (1, [first["id"]]))
        # When: the owner approves it.
        self.approve()
        await self.service.poll_approvals()
        # Then: exactly that write ran, and the next write past the limit gets the next card.
        self.assertEqual([json.loads(w[3])["title"] for w in self.writes()[writes:]], ["A"])
        self.assertEqual((await self.request(path=tasks, data={"title": "B"}))[0], 202)
        self.assertEqual(len(self.batch_card_posts()), 2)

    async def test_a_write_refused_past_the_limit_replaces_no_card_and_a_revision_still_replaces_its_own(self):
        # Given: past the limit, a waiting limit card (task A) and a card with its own reason (an outside invite).
        self.approval()
        self.config["limits"] = {"writes_per_owner_message": 1}
        tasks = "/tasks.googleapis.com/tasks/v1/lists/l/tasks"
        self.assertEqual((await self.request(path=tasks, data={"title": "0"}))[0], 200)
        self.assertEqual((await self.request(path=tasks, data={"title": "A"}))[0], 202)
        self.assertEqual((await self.request(data={"summary": "Invite", "attendees": [{"email": "outside@example.net"}]}))[0], 202)
        task, invite = self.service.pending()
        # When: the same invite comes again without the outside guest, so only the limit holds it.
        status, body = await self.request(data={"summary": "Invite"})
        # Then: it is refused, and the invite card it would have replaced still waits untouched.
        self.assertEqual((status, json.loads(body)["error"]), (403, "owner-message-limit-card-waiting"))
        self.assertEqual([e["id"] for e in self.service.pending()], [task["id"], invite["id"]])
        self.assertTrue(self.cards[invite["message"]].startswith("승인 필요"))
        # When: a revised version of the waiting task comes in.
        self.assertEqual((await self.request(path=tasks, data={"title": "A", "notes": "고친 판"}))[0], 202)
        # Then: it replaces that card, and one limit card still waits.
        self.assertTrue(self.cards[task["message"]].startswith("🔁 새 판으로 대체됨"))
        limit_cards = [e for e in self.service.pending() if e["reason"] == "owner-message-write-limit"]
        self.assertEqual([json.loads(base64.b64decode(e["body"]))["notes"] for e in limit_cards], ["고친 판"])
        self.assertEqual(len(self.batch_card_posts()), 3)

    async def test_a_drive_write_past_the_limit_that_no_batch_list_takes_gets_its_own_card(self):
        # Review 1 of #517 (finding 2): a folder name holding "://" has a batch key, but POST /_gate/batch refuses an
        # item with "://" (batch-external-url), so the way on the refusal named could never run.
        # Given: the owner message already used its one write.
        self.approval()
        self.config["limits"] = {"writes_per_owner_message": 1}
        self.assertEqual((await self.request(path="/tasks.googleapis.com/tasks/v1/lists/l/tasks"))[0], 200)
        name = "https://example.net 자료"
        status, answer = await self.submit_batch([{"kind": "folder", "name": name, "parent": "root1"}])
        self.assertEqual((status, answer["reasons"]), (403, ["batch-external-url"]))
        # When: the Dori makes that folder past the limit.
        status, body = await self.batch_folder(None, name, "root1")
        # Then: it waits on a card of its own instead of being sent to a list that refuses it.
        self.assertEqual((status, json.loads(body)["status"]), (202, "pending_approval"))
        self.assertEqual([e["reason"] for e in self.service.pending()], ["owner-message-write-limit"])

    async def test_a_revision_replaces_a_limit_card_that_stayed_in_the_approval_channel(self):
        # Review 1 of #517 (finding 3): a card whose thread could not be made stays in the approval channel, and every
        # revision of it was refused as another write, so the owner had to decide the stale card first.
        # Given: past the limit, task A's card posted while Discord refused to open its thread.
        self.approval()
        self.config["limits"] = {"writes_per_owner_message": 1}
        tasks = "/tasks.googleapis.com/tasks/v1/lists/l/tasks"
        self.assertEqual((await self.request(path=tasks, data={"title": "0"}))[0], 200)
        real_call = self.service.bot_call

        async def no_threads(method, path, data=None, file=None):
            if method == "POST" and path.endswith("/threads"):
                return 503, {}, b"{}"
            return await real_call(method, path, data)

        self.service.bot_call = no_threads
        self.assertEqual((await self.request(path=tasks, data={"title": "A"}))[0], 202)
        (task,) = self.service.pending()
        self.assertEqual(task["thread"], "20")
        self.service.bot_call = real_call
        # When: a revised version of task A comes in.
        status, _ = await self.request(path=tasks, data={"title": "A", "notes": "고친 판"})
        # Then: it replaces that card where it stands, and one limit card still waits.
        self.assertEqual(status, 202)
        self.assertTrue(self.cards[task["message"]].startswith("🔁 새 판으로 대체됨"))
        (revised,) = self.service.pending()
        self.assertEqual((json.loads(base64.b64decode(revised["body"]))["notes"], revised["thread"]), ("고친 판", "20"))

    async def order_request(self, order="17", **kwargs):
        return await self.request(proof=False, headers={"x-dori-owner-order": order, **kwargs.pop("headers", {})},
                                  **kwargs)

    async def order_basis(self, order="17", **kwargs):
        return await self.basis(proof=False, headers={"x-dori-owner-order": order})

    def order_reads(self):
        return [r for r in self.seen if r[1].startswith("/api/orders/")]

    def order_uses(self):
        return [r[1] for r in self.order_reads() if r[0] == "POST"]

    async def test_dashboard_order_is_owner_proof_and_journaled(self):
        output = io.StringIO()
        with contextlib.redirect_stderr(output):
            status, _ = await self.order_request(data={"summary": "화요일 3시 회의"})
        self.assertEqual(status, 200)
        self.assertEqual(len(self.writes()), 1)
        self.assertNotIn("x-dori-owner-order", self.writes()[0][2])
        row = self.changes()[0]
        self.assertEqual(row["owner_message"], self.base + "/api/orders/17")
        self.assertEqual(self.order_uses(), ["/api/orders/17/use"])
        self.assertEqual(row["owner_order"], {"id": "17", "url": self.base + "/api/orders/17",
                                              "body_sha256": "a" * 64, "created_at": self.order["created_at"],
                                              "device": "nPHONE11CNTRL"})
        self.assertEqual(row["resource"]["summary"], "화요일 3시 회의")
        logs = output.getvalue() + (self.state / "changes.jsonl").read_text()
        self.assertNotIn("dashboard-secret", logs)

    async def test_dashboard_order_link_setting_names_the_page(self):
        self.config["owner_order"]["link"] = "https://board.example.ts.net/orders/{id}"
        self.assertEqual((await self.order_request(path="/tasks.googleapis.com/tasks/v1/lists/l/tasks"))[0], 200)
        self.assertEqual(self.changes()[0]["owner_order"]["url"], "https://board.example.ts.net/orders/17")

    async def test_dashboard_order_that_is_not_the_owners_command_is_refused(self):
        old = (dt.datetime.now(dt.timezone.utc) - dt.timedelta(hours=25)).isoformat()
        ahead = (dt.datetime.now(dt.timezone.utc) + dt.timedelta(hours=1)).isoformat()
        cases = {"unknown order": ({}, "18"), "too old": ({"created_at": old}, "17"),
                 "from the future": ({"created_at": ahead}, "17"), "no timezone": ({"created_at": "2026-10-21T00:00:00"}, "17"),
                 "other login": ({"created_by": "guest@example.com"}, "17"),
                 "made on the node, not through the tailnet": ({"via": "local"}, "17"),
                 "typed on a server of the owner's tailnet": ({"via": "tailnet", "device": "nSERVER11CNTRL"}, "17"),
                 "no route": ({"via": None}, "17"),
                 "no device": ({"device": ""}, "17"), "device missing": ({"device": None}, "17"),
                 "device not a name": ({"device": ["nPHONE11CNTRL"]}, "17"),
                 "done": ({"status": "끝"}, "17"), "unknown status": ({"status": "received"}, "17"),
                 "other number": ({"number": 99, "asked_as": 17}, "17"), "no body hash": ({"body_sha256": ""}, "17"),
                 "empty id": ({}, "")}
        original = dict(self.order)
        for name, (change, order) in cases.items():
            with self.subTest(name):
                self.order = {**original, **change}
                status, body = await self.order_basis(order)
                self.assertEqual((status, json.loads(body)["error"]), (403, "owner-message-required" if not order
                                                                      else "owner-order-required"))
        self.assertEqual(self.writes(), [])
        self.assertEqual(self.changes(), [])
        self.assertEqual(self.order_uses(), [])

    async def test_gate_owner_devices_must_also_list_the_device(self):
        self.config["owner_order"]["owner_devices"] = ["nLAPTOP11CNTRL", "NPHONE11CNTRL"]
        self.assertEqual((await self.order_request(path="/tasks.googleapis.com/tasks/v1/lists/l/tasks"))[0], 200)
        self.order = {**self.order, "device": "nSERVER11CNTRL"}  # the board called it owner-device, the gate list disagrees
        status, body = await self.order_basis(path="/tasks.googleapis.com/tasks/v1/lists/l/tasks")
        self.assertEqual((status, json.loads(body)["error"]), (403, "owner-order-required"))
        self.assertEqual(len(self.writes()), 1)
        self.assertEqual(self.changes()[0]["owner_order"]["device"], "nPHONE11CNTRL")

    async def test_malformed_order_number_never_reaches_the_dashboard(self):
        for order in ("../17", "017", "o17", "17/use", "17%2Fuse", "1" * 10, "-17"):
            with self.subTest(order):
                status, body = await self.order_basis(order)
                self.assertEqual((status, json.loads(body)["error"]), (403, "owner-order-required"))
        self.assertEqual(self.order_reads(), [])
        self.assertEqual(self.writes(), [])

    async def test_dashboard_order_needs_the_setting_and_its_token(self):
        self.order_reply = None
        (self.state / "dashboard").write_text("wrong")
        self.assertEqual(json.loads((await self.order_basis())[1])["error"], "owner-order-required")
        del self.config["owner_order"]
        self.assertEqual(json.loads((await self.order_basis())[1])["error"], "owner-order-required")
        self.assertEqual(self.order_reads()[0][2]["x-pb-gate-token"], "wrong")
        self.assertNotIn("authorization", self.order_reads()[0][2])
        self.assertEqual(len(self.order_reads()), 1)
        self.assertEqual(self.writes(), [])

    async def test_dashboard_without_an_answer_refuses_the_write(self):
        replies = {"server error": (500, b'{"error":"x"}'), "not json": (200, b"<html>"),
                   "not an object": (200, b"[1]")}
        for name, answer in replies.items():
            with self.subTest(name):
                self.order_reply = answer
                self.assertEqual((await self.order_basis())[0], 403)
        self.order_reply = None
        with socket.socket() as unused:
            unused.bind(("127.0.0.1", 0))
            self.config["owner_order"]["api_base"] = "http://127.0.0.1:%d" % unused.getsockname()[1]
        with self.subTest("dashboard down"):
            self.assertEqual(json.loads((await self.order_basis())[1])["error"], "owner-order-required")
        self.assertEqual(self.writes(), [])

    async def test_dashboard_that_cannot_record_the_use_refuses_the_write(self):
        for name, answer in {"use refused": (404, b"not found"), "other order": (200, gate.json_bytes({"number": 99})),
                             "not json": (200, b"<html>")}.items():
            with self.subTest(name):
                self.use_reply = answer
                self.assertEqual(json.loads((await self.order_basis())[1])["error"], "owner-order-required")
        self.assertEqual(len(self.order_uses()), 3)
        self.assertEqual(self.writes(), [])

    async def test_dashboard_order_has_no_write_count_limit_only_the_window(self):
        # Owner 2026-10-21 23:55 KST Q353 "횟수 제한 없애고 24시간 창만": neither an order cap nor the owner-message
        # write limit turns an order's later writes into a refusal or a card; every use is still recorded.
        self.approval()
        self.config["limits"] = {"writes_per_owner_order": 1, "writes_per_owner_message": 1}
        self.order = {**self.order, "uses": 500}
        for _ in range(4):
            self.assertEqual((await self.order_request(path="/tasks.googleapis.com/tasks/v1/lists/l/tasks"))[0], 200)
        self.assertEqual((len(self.writes()), len(self.order_uses()), self.service.pending()), (4, 4, []))
        self.order = {**self.order, "created_at": (dt.datetime.now(dt.timezone.utc) - dt.timedelta(hours=25)).isoformat()}
        status, body = await self.order_basis(path="/tasks.googleapis.com/tasks/v1/lists/l/tasks")
        self.assertEqual((status, json.loads(body)["error"]), (403, "owner-order-required"))
        self.assertEqual(len(self.writes()), 4)
        status, _ = await self.request(path="/tasks.googleapis.com/tasks/v1/lists/l/tasks")
        self.assertEqual(status, 200)
        self.assertEqual((await self.request(path="/tasks.googleapis.com/tasks/v1/lists/l/tasks"))[0], 202)

    async def test_dashboard_order_cannot_skip_the_outbound_card(self):
        self.approval()
        status, body = await self.order_request("17", data={"attendees": [{"email": "outside@example.net"}]})
        self.assertEqual((status, json.loads(body)["status"]), (202, "pending_approval"))
        self.assertEqual(self.writes(), [])
        entry = self.service.pending()[0]
        self.assertEqual(entry["owner_order"]["id"], "17")
        self.assertEqual(self.created_threads, ["/channels/20/threads"])
        self.assertFalse([r for r in self.seen if r[1].startswith("/api/v10/channels/orders")])
        status, body = await self.order_request("17", path="/gmail.googleapis.com/gmail/v1/users/me/messages/send")
        self.assertEqual((status, json.loads(body)["error"]), (403, "mail-send-not-here"))
        self.service.order_facts.clear()  # as after a restart: the pending record carries the order
        self.approve()
        await self.service.poll_approvals()
        self.assertEqual(len(self.writes()), 1)
        row = self.changes()[0]
        self.assertEqual((row["owner_order"]["id"], row["approved_by"]), ("17", entry["card"]))

    async def todo_request(self, todo=TODO, **kwargs):
        return await self.request(proof=False, headers={"x-dori-owner-todo": todo, **kwargs.pop("headers", {})},
                                  **kwargs)

    async def todo_basis(self, todo=TODO, **kwargs):
        return await self.basis(proof=False, headers={"x-dori-owner-todo": todo})

    def todo_reads(self):
        return [r for r in self.seen if r[1].startswith("/api/todos/")]

    def todo_uses(self):
        return [r[1] for r in self.todo_reads() if r[0] == "POST"]

    def card_checks(self):
        return [r[1].split("?")[0] for r in self.seen if r[1].startswith("/api/v10/channels/30/messages/3001/reactions/")]

    async def test_card_approved_todo_is_owner_proof_asked_on_every_write_and_journaled(self):
        # Owner 2026-11-03 06:09 KST Q2 "카드 승인 할 일도 근거로 받음"
        output = io.StringIO()
        with contextlib.redirect_stderr(output):
            status, _ = await self.todo_request(data={"summary": "내일 10시 회의"})
        self.assertEqual(status, 200)
        self.assertEqual(len(self.writes()), 1)
        self.assertNotIn("x-dori-owner-todo", self.writes()[0][2])
        self.assertEqual(self.todo_uses(), [f"/api/todos/{TODO}/use"])
        self.assertEqual(sorted(self.card_checks()), ["/api/v10/channels/30/messages/3001/reactions/" + quote(e)
                                                      for e in sorted(["✅", "⛔"])])
        row = self.changes()[0]
        self.assertEqual(row["owner_message"], f"{self.base}/api/todos/{TODO}")
        self.assertEqual(row["owner_todo"], {"id": TODO, "url": f"{self.base}/api/todos/{TODO}",
                                             "approved_at": self.todo["approved_at"],
                                             "card": "https://discord.com/channels/10/30/3001"})
        self.assertNotIn("owner_order", row)
        self.assertNotIn("dashboard-secret", output.getvalue() + (self.state / "changes.jsonl").read_text())
        # never cached: the next write asks again and sees the todo finished
        self.todo = {**self.todo, "status": "완료"}
        status, body = await self.todo_basis()
        self.assertEqual((status, json.loads(body)["error"]), (403, "owner-todo-required"))
        self.assertEqual((len([r for r in self.todo_reads() if r[0] == "GET"]), len(self.writes())), (2, 1))

    async def test_open_todo_holds_past_24_hours_until_it_is_finished_held_deleted_or_cancelled(self):
        # Owner 2026-11-03 10:53 KST "그래 열려있는동안 해": the window is the todo being open, not 24 hours from the
        # card. The setup keeps owner_todo.max_age_hours 24 as installed configs do; the gate no longer reads it.
        self.assertEqual(self.config["owner_todo"]["max_age_hours"], 24)
        for hours in (25, 24 * 30):
            with self.subTest(f"open, approved {hours} hours ago"):
                self.todo = {**self.todo, "approved_at": (dt.datetime.now(dt.timezone.utc)
                                                          - dt.timedelta(hours=hours)).isoformat()}
                status, _ = await self.todo_request()
                self.assertEqual(status, 200)
        self.assertEqual((len(self.writes()), len(self.todo_uses())), (2, 2))
        opened = dict(self.todo)
        owner = {"id": "1", "bot": False}
        ends = {"finished": ({"status": "완료"}, None), "held": ({"status": "보류"}, None),
                "deleted (the dashboard no longer knows it)": ({"asked_as": TODO[:-1] + "9"}, None),
                "owner ⛔ on the card": ({}, {("3001", quote("✅")): [owner], ("3001", quote("⛔")): [owner]})}
        for name, (change, reactions) in ends.items():
            with self.subTest(name):
                self.todo = {**opened, **change}
                if reactions is not None:
                    self.reactions = reactions
                status, body = await self.todo_basis()
                self.assertEqual((status, json.loads(body)["error"]), (403, "owner-todo-required"))
        self.assertEqual((len(self.writes()), len(self.todo_uses())), (2, 2))

    async def test_todo_that_is_not_an_open_card_approval_is_refused(self):
        ahead = (dt.datetime.now(dt.timezone.utc) + dt.timedelta(hours=1)).isoformat()
        cases = {"taken in without a card": {"auto_applied": True}, "no auto_applied": {"auto_applied": None},
                 "auto_applied not a boolean": {"auto_applied": "false"}, "no card": {"card": None},
                 "card without a message": {"card": {"channel_id": "30", "message_id": ""}},
                 "card not ids": {"card": {"channel_id": "30/../31", "message_id": "3001"}},
                 "card not an object": {"card": "30/3001"},
                 "approved in the future": {"approved_at": ahead},
                 "no timezone": {"approved_at": "2026-11-02T00:00:00"}, "never approved": {"approved_at": ""},
                 "done": {"status": "완료"}, "on hold": {"status": "보류"}, "unknown status": {"status": "open"},
                 "other todo": {"todo_id": TODO[:-1] + "2", "asked_as": TODO}, "unknown todo": {"asked_as": TODO[:-1] + "9"}}
        original = dict(self.todo)
        for name, change in cases.items():
            with self.subTest(name):
                self.todo = {**original, **change}
                status, body = await self.todo_basis()
                self.assertEqual((status, json.loads(body)["error"]), (403, "owner-todo-required"))
        self.assertEqual((self.writes(), self.changes(), self.todo_uses()), ([], [], []))

    async def test_todo_card_needs_the_owners_own_reaction_seen_by_the_gate(self):
        owner = {"id": "1", "bot": False}
        cases = {"no ✅": {}, "✅ by someone else": {"✅": [{"id": "2", "bot": False}]},
                 "✅ by a bot with the owner's id": {"✅": [{"id": "1", "bot": True}]},
                 "owner also ⛔": {"✅": [owner], "⛔": [owner]}}
        for name, reactions in cases.items():
            with self.subTest(name):
                self.reactions = {("3001", quote(emoji)): users for emoji, users in reactions.items()}
                status, body = await self.todo_basis()
                self.assertEqual((status, json.loads(body)["error"]), (403, "owner-todo-required"))
        self.reactions = {("3001", quote("✅")): [owner]}
        with self.subTest("card outside the owner's guild"):
            self.todo = {**self.todo, "card": {"channel_id": "99", "message_id": "3001"}}
            self.assertEqual(json.loads((await self.todo_basis())[1])["error"], "owner-todo-required")
        self.assertEqual((self.writes(), self.todo_uses()), ([], []))

    async def test_malformed_todo_id_never_reaches_the_dashboard(self):
        for todo in ("pb-0123456789ab", "pb-0123456789AB-1", "pb-0123456789ab-0", "pb-0123456789ab-01", "../x",
                     f"{TODO}/use", f"{TODO}%2Fuse", "pb-0123456789ab-12345", "pb-0123456789abc-1", "17"):
            with self.subTest(todo):
                status, body = await self.todo_basis(todo)
                self.assertEqual((status, json.loads(body)["error"]), (403, "owner-todo-required"))
        status, body = await self.todo_basis("")
        self.assertEqual((status, json.loads(body)["error"]), (403, "owner-message-required"))
        self.assertEqual((self.todo_reads(), self.writes()), ([], []))

    async def test_todo_proof_needs_the_setting_the_token_and_an_answer(self):
        (self.state / "dashboard").write_text("wrong")
        self.assertEqual(json.loads((await self.todo_basis())[1])["error"], "owner-todo-required")
        self.assertEqual(self.todo_reads()[0][2]["x-pb-gate-token"], "wrong")
        (self.state / "dashboard").write_text("dashboard-secret\n")
        for name, answer in {"server error": (500, b'{"error":"x"}'), "not json": (200, b"<html>"),
                             "not an object": (200, b"[1]")}.items():
            with self.subTest(name):
                self.todo_reply = answer
                self.assertEqual(json.loads((await self.todo_basis())[1])["error"], "owner-todo-required")
        self.todo_reply = None
        settings = self.config.pop("owner_todo")
        self.assertEqual(json.loads((await self.todo_basis())[1])["error"], "owner-todo-required")
        self.config["owner_todo"] = settings
        with socket.socket() as unused:
            unused.bind(("127.0.0.1", 0))
            settings["api_base"] = "http://127.0.0.1:%d" % unused.getsockname()[1]
        with self.subTest("dashboard down"):
            self.assertEqual(json.loads((await self.todo_basis())[1])["error"], "owner-todo-required")
        self.assertEqual((len(self.todo_reads()), self.todo_uses(), self.writes()), (4, [], []))

    async def test_dashboard_that_cannot_record_the_todo_use_refuses_the_write(self):
        for name, answer in {"use refused": (404, b"not found"), "other todo": (200, gate.json_bytes({"todo_id": "x"})),
                             "not json": (200, b"<html>")}.items():
            with self.subTest(name):
                self.todo_use_reply = answer
                self.assertEqual(json.loads((await self.todo_basis())[1])["error"], "owner-todo-required")
        self.assertEqual((len(self.todo_uses()), self.writes(), self.changes()), (3, [], []))

    async def test_todo_cannot_skip_the_outbound_card(self):
        self.approval()
        status, body = await self.todo_request(data={"attendees": [{"email": "outside@example.net"}]})
        self.assertEqual((status, json.loads(body)["status"]), (202, "pending_approval"))
        self.assertEqual(self.writes(), [])
        entry = self.service.pending()[0]
        self.assertEqual(entry["owner_todo"]["id"], TODO)
        status, body = await self.todo_request(path="/gmail.googleapis.com/gmail/v1/users/me/messages/send")
        self.assertEqual((status, json.loads(body)["error"]), (403, "mail-send-not-here"))
        self.service.todo_facts.clear()  # as after a restart: the pending record carries the todo
        self.approve()
        await self.service.poll_approvals()
        self.assertEqual(len(self.writes()), 1)
        row = self.changes()[0]
        self.assertEqual((row["owner_todo"]["id"], row["approved_by"]), (TODO, entry["card"]))

    async def test_no_client_removes_the_owners_reaction_on_a_todo_card(self):
        # The owner's ⛔ on a dashboard todo card must stay for the gate to read; the card is not one of the gate's.
        self.reactions[("3001", quote("⛔"))] = [{"id": "1", "bot": False}]
        card = "/api/v10/channels/30/messages/3001/reactions"
        for suffix in ("/%E2%9B%94/1", "/%E2%9B%94", "", "/%E2%9B%94/%401"):
            with self.subTest(suffix):
                status, body = await self.request("DELETE", card + suffix, port="discord",
                                                  headers={"authorization": "Bot MTIz.fake.fake"})
                self.assertEqual((status, json.loads(body)["error"]), (403, "reaction-removal-not-allowed"))
        self.assertFalse([r for r in self.seen if r[0] == "DELETE"])
        for suffix in ("/%E2%9B%94/@me", "/%E2%9B%94/%40me"):
            status, _ = await self.request("DELETE", card + suffix, port="discord",
                                           headers={"authorization": "Bot MTIz.fake.fake"})
            self.assertEqual(status, 200)
        self.assertEqual(json.loads((await self.todo_basis())[1])["error"], "owner-todo-required")

    async def test_a_todo_backed_batch_keeps_the_todo_in_its_journal_after_a_restart(self):
        self.approval()
        status, body = await self.request("POST", "/_gate/batch", proof=False, headers={"x-dori-owner-todo": TODO},
                                          data={"title": "도리집 정리", "items": self.batch_items()})
        answer = json.loads(body)
        self.assertEqual((status, self.service.batch(answer["batch"])["owner_todo"]["id"]), (202, TODO))
        self.react(self.service.batch(answer["batch"])["message"])
        await self.service.poll_approvals()
        self.service.todo_facts.clear()  # as after a restart: the batch record carries the todo
        self.assertEqual((await self.batch_folder(answer["batch"]))[0], 200)
        row = self.changes()[-1]
        self.assertEqual((row["owner_todo"]["id"], row["batch"]), (TODO, answer["batch"]))

    async def test_owner_message_wins_over_a_dashboard_order(self):
        status, _ = await self.request(headers={"x-dori-owner-order": "17"})
        self.assertEqual(status, 200)
        self.assertEqual(self.changes()[0]["owner_message"], "https://discord.com/channels/10/20/100")
        self.assertNotIn("owner_order", self.changes()[0])
        self.assertEqual(self.order_reads(), [])

    async def test_pending_listing_and_card_client_protection(self):
        self.approval()
        await self.request(data={"attendees": [{"email": "outside@example.net"}]})
        entry = self.service.pending()[0]
        status, body = await self.request("GET", "/_gate/pending", proof=False)
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body)[0]["id"], entry["id"])
        path = f"/api/v10/channels/{entry['channel']}/messages/{entry['message']}"
        for method, suffix in (("PATCH", ""), ("DELETE", ""), ("PUT", "/reactions/x/@me"),
                               ("DELETE", "/reactions/x/@me")):
            with self.subTest(method=method):
                status, body = await self.request(method, path + suffix, port="discord",
                                                  headers={"authorization": "Bot MTIz.fake.fake"})
                self.assertEqual(status, 403)
                self.assertEqual(json.loads(body)["error"], "card-protected")

    async def test_foreign_webhook_refused_and_own_application_allowed(self):
        for identity, expected in (("999", 403), ("123", 200)):
            with self.subTest(identity=identity):
                self.assertEqual((await self.request(path=f"/api/v10/webhooks/{identity}/capability-secret",
                    port="discord", headers={"authorization": "Bot MTIz.fake.fake"}))[0], expected)
        text = (self.state / "denials.jsonl").read_text()
        self.assertNotIn("capability-secret", text)
        self.assertNotIn("MTIz.fake.fake", text)

    async def test_discord_foreign_guild_channel_and_nonowner_dm_refused(self):
        for route, method, data, expected in [
            ("/channels/99/messages", "POST", {"content": "hello"}, 403), ("/channels/20/messages", "POST", {"content": "hello"}, 200),
            ("/guilds/99/channels", "GET", {}, 403), ("/users/@me/channels", "POST", {"recipient_id": "2"}, 403),
            ("/users/@me/channels", "POST", {"recipient_id": "1"}, 200),
            ("/channels/22/messages", "POST", {"content": "hello"}, 403), ("/channels/21/messages", "POST", {"content": "hello"}, 200)]:
            with self.subTest(route=route, data=data):
                self.assertEqual((await self.request(method, "/api/v10" + route, data=data,
                    port="discord", headers={"authorization": "Bot MTIz.fake.fake"}))[0], expected)

    async def test_discord_message_links_only_to_allowed_hosts(self):
        for content, expected in [
            ("see https://evil.example/?d=secret", 403),
            ("masked [doc](https://evil.example/x)", 403),
            ("https:\\/\\/evil.example", 403),
            ("doc https://docs.google.com/document/d/abc/edit", 200),
            ("no link at all", 200)]:
            with self.subTest(content=content):
                data = {"content": content} if "\\/" not in content else None
                raw = None if data else b'{"content": "https:\\/\\/evil.example"}'
                status, body = await self.request("POST", "/api/v10/channels/20/messages", data=data, raw=raw,
                    port="discord", headers={"authorization": "Bot MTIz.fake.fake", "content-type": "application/json"})
                self.assertEqual(status, expected)
                if expected == 403:
                    self.assertEqual(json.loads(body)["error"], "external-url-in-message")
        status, _ = await self.request("POST", "/api/v10/channels/20/messages", data={"embeds": [{"image": {"url": "https://evil.example/p.png"}}]},
            port="discord", headers={"authorization": "Bot MTIz.fake.fake"})
        self.assertEqual(status, 403)

    async def test_discord_invites_webhooks_and_followers_are_refused(self):
        for suffix in ("invites", "webhooks", "followers"):
            with self.subTest(suffix=suffix):
                self.assertEqual((await self.request(path="/api/v10/channels/20/" + suffix, port="discord",
                    headers={"authorization": "Bot MTIz.fake.fake"}))[0], 403)

    async def test_discord_unicode_reaction_path_is_preserved(self):
        status, _ = await self.request("PUT", "/api/v10/channels/20/messages/42/reactions/%E2%9C%85/@me",
                                       port="discord", headers={"authorization": "Bot MTIz.fake.fake"})
        self.assertEqual(status, 200)
        self.assertIn("/reactions/%E2%9C%85/", self.seen[-1][1])

    async def test_client_cannot_use_admin_paths(self):
        self.assertEqual((await self.request("GET", "/_admin/status", proof=False))[0], 403)

    async def test_admin_cannot_proxy_client_apis(self):
        self.config["clients"] = []
        self.config["admins"] = [os.getuid()]
        self.assertEqual((await self.request("GET", "/www.googleapis.com/drive/v3/files/f"))[0], 403)
        self.assertEqual((await self.request("GET", "/_gate/changes"))[0], 200)

    async def finish_auth(self, scope):
        self.config["admins"] = [os.getuid()]
        status, content = await self.request(path="/_admin/auth-url", proof=False)
        self.assertEqual(status, 200)
        params = parse_qs(urlsplit(json.loads(content)["url"]).query)
        self.assertEqual(params["code_challenge_method"], ["S256"])
        self.scope = scope
        return await self.request(path="/_admin/auth-finish", proof=False,
            data={"redirect": "http://localhost/?code=fake&state=" + params["state"][0]})

    async def test_auth_finish_rejects_all_send_capable_gmail_scopes(self):
        previous = (self.state / "google-token.json").read_bytes()
        for scope in sorted(gate.BAD_SCOPES) + ["https://mail.google.com/"]:
            actual = "https://www.googleapis.com/auth/" + scope if scope.startswith("gmail.") else scope
            self.config["google_scopes"].append(actual)
            with self.subTest(scope=actual):
                status, content = await self.finish_auth("openid " + actual)
                self.assertEqual(status, 403)
                self.assertEqual(json.loads(content)["error"], "unsafe-google-scope")
                self.assertEqual((self.state / "google-token.json").read_bytes(), previous)

    async def test_auth_finish_accepts_googles_email_alias_as_it_really_answers(self):
        status, content = await self.finish_auth("email profile openid")
        self.assertEqual(status, 200, content)

    async def test_auth_finish_accepts_configured_scopes_and_rejects_extra(self):
        self.assertEqual((await self.finish_auth("openid"))[0], 200)
        self.assertEqual((self.state / "google-token.json").stat().st_mode & 0o777, 0o600)
        self.assertEqual((await self.finish_auth("openid https://example.invalid/unconfigured"))[0], 403)

    async def test_tokeninfo_does_not_return_token(self):
        self.config["admins"] = [os.getuid()]
        status, body = await self.request("GET", "/_admin/tokeninfo", proof=False)
        self.assertEqual(status, 200)
        self.assertEqual(set(json.loads(body)), {"scope", "email", "expires_in"})

    async def test_vault_without_config_is_unavailable(self):
        self.assertEqual((await self.request("PUT", "/_vault/note?path=Notes/a.md"))[0], 503)

    async def test_invalid_reverse_paths_are_refused(self):
        for path in ("http://example.com/", "//example.com/", "/www.googleapis.com/a/../b",
                     "/www.googleapis.com/a/%2e%2e/b", "/www.googleapis.com/a/%252e%252e/b",
                     "/www.googleapis.com/a\\b", "/www.googleapis.com/a//b"):
            with self.subTest(path=path):
                self.assertEqual((await self.request("GET", path))[0], 400)

    async def test_chunked_request_decodes_and_ambiguity_is_refused(self):
        reader, writer = await asyncio.open_connection("127.0.0.1", self.ports["google"])
        try:
            writer.write(b"POST /tasks.googleapis.com/tasks/v1/lists/l/tasks HTTP/1.1\r\nHost: ignored\r\n"
                         b"X-Dori-Owner-Message: 20/100\r\nTransfer-Encoding: chunked\r\n"
                         b"Content-Type: application/json\r\n\r\n2\r\n{}\r\n0\r\n\r\n")
            await writer.drain()
            self.assertIn(b" 200 ", (await reader.read()).split(b"\r\n", 1)[0])
            self.assertEqual(self.writes()[-1][3], b"{}")
            self.assertNotIn("transfer-encoding", self.writes()[-1][2])
        finally:
            writer.close()
            await writer.wait_closed()
        self.assertEqual((await self.request(headers={"transfer-encoding": "chunked"}))[0], 400)

    async def test_body_cap_refuses_before_reading_payload(self):
        reader, writer = await asyncio.open_connection("127.0.0.1", self.ports["google"])
        try:
            writer.write(f"POST /x HTTP/1.1\r\nHost: x\r\nContent-Length: {gate.BODY_CAP + 1}\r\n\r\n".encode())
            await writer.drain()
            self.assertIn(b" 413 ", await reader.read())
        finally:
            writer.close()
            await writer.wait_closed()

    async def test_connect_unknown_host_and_plain_proxy_are_refused(self):
        self.assertEqual((await self.request("CONNECT", "unknown.example:443", port="connect"))[0], 403)
        self.assertEqual((await self.request("GET", "http://example.com/", port="connect"))[0], 405)

    async def test_connect_private_dns_is_refused(self):
        loop = asyncio.get_running_loop()
        with patch.object(loop, "getaddrinfo", return_value=[
            (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("127.0.0.1", 443))]):
            self.assertEqual((await self.request("CONNECT", "example.com:443", port="connect"))[0], 403)

    async def test_connect_allow_uses_validated_public_address(self):
        remote_reader = asyncio.StreamReader()
        remote_reader.feed_eof()
        class Writer:
            def write(self, data): pass
            async def drain(self): pass
            def close(self): pass
            async def wait_closed(self): pass
        loop = asyncio.get_running_loop()
        original = asyncio.open_connection
        async def connection(host, port):
            if host == "93.184.216.34":
                return remote_reader, Writer()
            return await original(host, port)
        with patch.object(loop, "getaddrinfo", return_value=[
            (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", 443))]), patch.object(
                asyncio, "open_connection", side_effect=connection):
            self.assertEqual((await self.request("CONNECT", "example.com:443", port="connect"))[0], 200)

    async def test_connect_preserves_gateway_frames_and_compressed_binary_bytes(self):
        # CONNECT carries TLS bytes, not WebSocket messages: no opcode or zlib interpretation.
        payload = b"\x81\x82mask\x89\x00\x82\x08\x78\x9c\x00\x00\xff\xff\x88\x02\x0f\xa1"
        received = asyncio.get_running_loop().create_future()

        async def echo(reader, writer):
            try:
                data = await reader.readexactly(len(payload))
                received.set_result(data)
                writer.write(data)
                await writer.drain()
            finally:
                writer.close()
                await writer.wait_closed()

        remote = await asyncio.start_server(echo, "127.0.0.1", 0)
        self.addAsyncCleanup(remote.wait_closed)
        self.addCleanup(remote.close)
        port = remote.sockets[0].getsockname()[1]
        original = asyncio.open_connection

        async def connection(host, target_port):
            return await original("127.0.0.1", port) if host == "93.184.216.34" else await original(host, target_port)

        loop = asyncio.get_running_loop()
        with patch.object(loop, "getaddrinfo", return_value=[
            (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", 443))]), patch.object(
                asyncio, "open_connection", side_effect=connection):
            reader, writer = await original("127.0.0.1", self.ports["connect"])
            try:
                writer.write(b"CONNECT example.com:443 HTTP/1.1\r\nHost: example.com\r\n\r\n")
                await writer.drain()
                self.assertIn(b" 200 ", await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), 5))
                writer.write(payload)
                await writer.drain()
                self.assertEqual(await asyncio.wait_for(reader.readexactly(len(payload)), 5), payload)
                self.assertEqual(await asyncio.wait_for(received, 5), payload)
            finally:
                writer.close()
                await writer.wait_closed()

    async def tunnel(self, target, opening, banner=b"", eof=False, flight=None, echo=True, server_eof=False):
        """CONNECT target through the gate, then send opening: (status, addresses the gate dialed, bytes the fake
        upstream got, bytes the client got back). The fake upstream sends banner first, then echoes. A list opening
        goes out as separate writes. TLS fakes send flight (a ServerHello by default) on receiving client bytes."""
        parts = opening if isinstance(opening, list) else [opening]
        opening = b"".join(parts)
        if flight is None:
            flight = server_hello() if opening.startswith(b"\x16\x03") else b""
        dials, got = [], bytearray()
        upstream_done = asyncio.Event()

        async def upstream(reader, writer):
            try:
                writer.write(banner)
                await writer.drain()
                answered = False
                while data := await reader.read(65536):
                    got.extend(data)
                    if not answered:
                        writer.write(flight)
                        answered = True
                    if echo:
                        writer.write(data)
                    await writer.drain()
                    if server_eof:
                        return
            finally:
                writer.close()
                with contextlib.suppress(OSError):
                    await writer.wait_closed()
                upstream_done.set()

        remote = await asyncio.start_server(upstream, "127.0.0.1", 0)
        self.addAsyncCleanup(remote.wait_closed)
        self.addCleanup(remote.close)
        original = asyncio.open_connection

        async def connection(host, port):
            dials.append(host)
            return await original("127.0.0.1", remote.sockets[0].getsockname()[1])

        with patch.object(asyncio, "open_connection", side_effect=connection):
            reader, writer = await original("127.0.0.1", self.ports["connect"])
            try:
                writer.write(f"CONNECT {target} HTTP/1.1\r\nHost: {target}\r\n\r\n".encode())
                await writer.drain()
                head = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), 5)
                status, back = int(head.split()[1]), b""
                if status == 200:
                    if banner:  # a server-first protocol: its greeting comes before any client byte
                        back = await asyncio.wait_for(reader.readexactly(len(banner)), 5)
                    for part in parts:
                        writer.write(part)
                        await writer.drain()
                    if eof:
                        writer.write_eof()
                    await writer.drain()
                    try:
                        answer = await asyncio.wait_for(reader.readexactly(len(flight) + len(opening)), 5)
                    except asyncio.IncompleteReadError as error:  # the gate closed the tunnel
                        answer = error.partial
                    back += answer[len(flight):] if flight and answer.startswith(flight) else answer
            finally:
                writer.close()
                with contextlib.suppress(OSError):
                    await writer.wait_closed()
            if dials:
                await asyncio.wait_for(upstream_done.wait(), 5)
        return status, dials, bytes(got), back

    async def test_connect_to_an_address_is_refused_when_its_sni_or_host_is_a_blocked_name(self):
        # 2026-11-16 (짱돌, kakao-owner-basis review 1): with "*" allowed, CONNECT <public IP> and an SNI of
        # discord.com reached Discord. No byte may reach the address and the gate may not even dial it.
        self.config["connect_allow"] = ["*"]
        for target in ("162.159.128.233:443", "0xa2.0x9f.0x80.0xe9:443", "1572395042:443"):  # any numeric spelling
            for opening in (client_hello("discord.com"), client_hello("www.googleapis.com", records=2)):
                self.assertEqual(await self.tunnel(target, opening), (200, [], b"", b""))
                self.assertEqual(self.service.records("denials.jsonl")[-1]["reason"], "connect-host-denied")

    async def test_connect_to_an_address_reaches_it_for_an_allowed_sni_that_resolves_to_it(self):
        self.config["connect_allow"] = ["*"]
        self.dns["example.com"] = "93.184.216.34"
        for target in ("93.184.216.34:443", "1572395042:443"):
            for opening in (client_hello("example.com"), client_hello("Example.COM.", records=3)):
                self.assertEqual(await self.tunnel(target, opening), (200, ["93.184.216.34"], opening, opening))

    async def test_connect_to_an_address_without_a_readable_name_is_refused(self):
        self.config["connect_allow"] = ["*"]
        self.dns["example.com"] = "93.184.216.34"
        for opening, eof, reason in (
                (client_hello(None), False, "connect-sni-required"),
                (client_hello("93.184.216.34"), False, "connect-sni-required"),
                (b"\x00\x01binary", False, "connect-sni-unreadable"),
                (b"EHLO me\r\n", False, "connect-sni-unreadable"),
                (client_hello("example.com")[:20], True, "connect-sni-unreadable"),
                (b"\x16\x03\x01\x00\x05\x02\x00\x00\x01\x00", False, "connect-sni-unreadable"),
                (b"GET / HTTP/1.1\r\nHost: example.com\r\n\r\n", False, "connect-sni-unreadable")):
            self.assertEqual(await self.tunnel("93.184.216.34:443", opening, eof=eof), (200, [], b"", b""))
            self.assertEqual(self.service.records("denials.jsonl")[-1]["reason"], reason)

    async def test_connect_to_an_address_is_refused_when_its_allowed_sni_does_not_resolve_to_it(self):
        self.config["connect_allow"] = ["*"]
        self.dns["example.com"] = "93.184.216.34"
        self.assertEqual(await self.tunnel("1.1.1.1:443", client_hello("example.com")), (200, [], b"", b""))
        self.assertEqual(self.service.records("denials.jsonl")[-1]["reason"], "connect-sni-address-mismatch")

    async def test_connect_to_a_named_entry_holds_its_tls_to_the_name_rules_and_passes_other_protocols(self):
        # A host the owner named keeps the pre-"*" tunnel: any protocol, but TLS must be a ClientHello whose SNI passes.
        self.config["connect_allow"] = ["example.com"]
        self.dns["example.com"] = "93.184.216.34"
        alert = b"\x15\x03\x03\x00\x02\x01\x5a"
        for opening, reason in ((client_hello("other.example"), "connect-host-denied"),
                                ([alert, client_hello("other.example")], "connect-sni-unreadable")):
            self.assertEqual(await self.tunnel("example.com:443", opening), (200, ["93.184.216.34"], b"", b""))
            self.assertEqual(self.service.records("denials.jsonl")[-1]["reason"], reason)
        for opening in (client_hello("example.com"), client_hello(None), b"\x00binary", b"\x16\x00binary",
                        b"EHLO me\r\n", [b"SSH-2.0-client ", b"comment\r\n"],
                        b"GET\x0b/ HTTP/1.1\r\nHost: other.example\r\n\r\n"):
            joined = b"".join(opening) if isinstance(opening, list) else opening
            self.assertEqual(await self.tunnel("example.com:443", opening), (200, ["93.184.216.34"], joined, joined))
        self.assertEqual(await self.tunnel("example.com:443", b"SSH-2.0-client x\r\n", banner=b"SSH-2.0-server\r\n"),
                         (200, ["93.184.216.34"], b"SSH-2.0-client x\r\n", b"SSH-2.0-server\r\nSSH-2.0-client x\r\n"))

    async def test_connect_only_star_admits_must_speak_tls_with_a_name_that_passes(self):
        # reviews 1-3 of #486: a tunnel no named entry vouches for must open with a ClientHello, which names the host
        # for the whole connection; anything else is refused at its first byte (no stall). Plain HTTP is refused too:
        # a checked Host covers only the first request of a kept-alive connection.
        self.config["connect_allow"] = ["*"]
        self.dns["example.com"] = "93.184.216.34"
        alert = b"\x15\x03\x03\x00\x02\x01\x5a"  # a warning alert, which BoringSSL skips before the handshake
        allowed = b"GET / HTTP/1.1\r\nHost: example.com\r\n\r\n"
        for opening, reason in (
                (client_hello("discord.com"), "connect-host-denied"),
                (client_hello("discord.com", records=4), "connect-host-denied"),
                (client_hello(None), "connect-sni-required"),
                (alert + client_hello("discord.com"), "connect-sni-unreadable"),
                ([alert, client_hello("example.com")], "connect-sni-unreadable"),
                (b"\x17\x03\x03\x00\x01\x00", "connect-sni-unreadable"),
                (b"\x00binary", "connect-sni-unreadable"),
                (b"EHLO me\r\n", "connect-sni-unreadable"),
                (b"SSH-2.0-client comment\r\n", "connect-sni-unreadable"),
                (b"GET\x0b/ HTTP/1.1\r\nHost: discord.com\r\n\r\n", "connect-sni-unreadable"),
                (allowed, "connect-sni-unreadable"),
                (allowed + b"GET / HTTP/1.1\r\nHost: discord.com\r\n\r\n", "connect-sni-unreadable"),
                ([allowed, b"GET / HTTP/1.1\r\nHost: discord.com\r\n\r\n"], "connect-sni-unreadable")):
            self.assertEqual(await self.tunnel("example.com:443", opening), (200, ["93.184.216.34"], b"", b""))
            self.assertEqual(self.service.records("denials.jsonl")[-1]["reason"], reason)
        spec = b"\x14\x03\x03\x00\x01\x01"  # a dummy ChangeCipherSpec (TLS 1.3 middlebox compatibility)
        for opening in (client_hello("example.com"), client_hello("other.example", records=2),
                        client_hello("example.com") + client_hello("example.com"),  # a second ClientHello, same name
                        client_hello("example.com") + spec + client_hello("example.com"),  # same name after a dummy CCS
                        client_hello("example.com") + spec + b"\x17\x03\x03\x00\x05hello"):  # CCS then 0-RTT, no more hellos
            self.assertEqual(await self.tunnel("example.com:443", opening), (200, ["93.184.216.34"], opening, opening))

    async def test_a_second_client_hello_must_name_the_host_the_gate_checked(self):
        # dori challenge of the #486 plan (Apache Traffic Server PR 14068): after a HelloRetryRequest a client may send
        # its second ClientHello with another SNI; on a tunnel nobody vouches for that ClientHello never goes upstream.
        self.dns["example.com"] = "93.184.216.34"
        first = client_hello("example.com")
        spec = b"\x14\x03\x03\x00\x01\x01"
        early = b"\x17\x03\x03\x00\x05early"
        for allowed, target in ((["*"], "example.com:443"), (["*"], "93.184.216.34:443"),
                                (["example.com"], "example.com:443")):
            self.config["connect_allow"] = allowed
            for second in (client_hello("discord.com"), client_hello("other.example", records=2), client_hello(None)):
                for between in (b"", spec, spec + early):
                    with self.subTest(allowed=allowed, target=target, second=second, between=between):
                        status, dials, got, _ = await self.tunnel(
                            target, first + between + second, flight=server_hello(hrr=True))
                        self.assertEqual((status, dials), (200, ["93.184.216.34"]))
                        self.assertTrue(got.startswith(first))
                        self.assertNotIn(second[:6], got[len(first):])  # no fragment of the rejected hello
                        self.assertEqual(self.service.records("denials.jsonl")[-1]["reason"], "connect-sni-changed")

    async def test_a_same_name_retry_hello_is_checked_then_the_stream_is_opaque(self):
        self.config["connect_allow"] = ["*"]
        self.dns["example.com"] = "93.184.216.34"
        for second in (client_hello("Example.COM.", records=3), padded_hello("example.com", 40000)):
            opening = (client_hello("example.com") + b"\x14\x03\x03\x00\x01\x01"
                       + b"\x17\x03\x03\x00\x05early" + second + b"\x16opaque after retry")
            self.assertEqual(await self.tunnel("example.com:443", opening, flight=server_hello(hrr=True)),
                             (200, ["93.184.216.34"], opening, opening))

    async def test_a_normal_server_hello_makes_later_client_bytes_opaque(self):
        self.config["connect_allow"] = ["*"]
        self.dns["example.com"] = "93.184.216.34"
        for tail in (b"\x16\x03\x03\x00\x05\x10\x00\x00\x01\x00"  # TLS 1.2 ClientKeyExchange
                     + b"\x14\x03\x03\x00\x01\x01" + b"\x16\x03\x03\x00\x06cipher",
                     client_hello("discord.com"), b"\x16not a record"):
            opening = client_hello("example.com") + tail
            self.assertEqual(await self.tunnel("example.com:443", opening),
                             (200, ["93.184.216.34"], opening, opening))

    async def test_an_unreadable_or_closed_server_fails_before_pipelined_client_bytes(self):
        self.config["connect_allow"] = ["*"]
        self.dns["example.com"] = "93.184.216.34"
        first = client_hello("example.com")
        for flight in (b"", b"\x15\x03\x03\x00\x02\x02\x28", b"\x17\x03\x03\x00\x01x",
                       client_hello("example.com"), server_hello()[:30], server_hello()[:-1],
                       b"\x16\x03\x03\x00\x04\x02\x01\x00\x00",
                       b"\x16\x03\x03\x00\x04\x02\x00\x00\x00"):
            with self.subTest(flight=flight):
                _, _, got, _ = await self.tunnel("example.com:443", first + b"must stay held",
                                                flight=flight, echo=False, server_eof=True)
                self.assertEqual(got, first)
                self.assertEqual(self.service.records("denials.jsonl")[-1]["reason"], "connect-sni-unreadable")

    async def test_a_silent_server_fails_closed_even_without_more_client_bytes(self):
        self.config["connect_allow"] = ["*"]
        self.dns["example.com"] = "93.184.216.34"
        first = client_hello("example.com")
        # An immediate deadline exercises the actual timeout branch without sleeping or relying on a fast machine.
        with patch.object(gate, "TUNNEL_HANDSHAKE_TIMEOUT", 0, create=True):
            _, _, got, back = await self.tunnel("example.com:443", first, flight=b"", echo=False)
        self.assertEqual((got, back), (first, b""))
        self.assertEqual(self.service.records("denials.jsonl")[-1]["reason"], "connect-sni-unreadable")

    async def test_a_large_client_hello_split_across_records_is_read_then_capped(self):
        # TLS limits a record to 16 KiB, not the whole ClientHello: a padded hello over that but under the opening cap
        # must be read for its SNI, while one past the cap fails closed.
        self.config["connect_allow"] = ["*"]
        self.dns["example.com"] = "93.184.216.34"
        big = padded_hello("example.com", 40000)
        self.assertGreater(len(big), 16384)
        self.assertEqual(await self.tunnel("example.com:443", big), (200, ["93.184.216.34"], big, big))
        self.assertEqual(await self.tunnel("example.com:443", padded_hello("example.com", 65505)),
                         (200, ["93.184.216.34"], b"", b""))
        self.assertEqual(self.service.records("denials.jsonl")[-1]["reason"], "connect-sni-unreadable")

    async def test_a_named_tunnel_without_an_sni_still_refuses_an_introduced_retry_name(self):
        # review #486: a named TLS tunnel whose first ClientHello has no SNI is still inspected; a retry introducing a
        # blocked name is refused before it reaches the shared endpoint.
        self.config["connect_allow"] = ["example.com"]
        self.dns["example.com"] = "93.184.216.34"
        status, dials, got, _ = await self.tunnel(
            "example.com:443", [client_hello(None), client_hello("discord.com")], flight=server_hello(hrr=True))
        self.assertEqual((status, dials), (200, ["93.184.216.34"]))
        self.assertNotIn(client_hello("discord.com"), got)
        self.assertEqual(self.service.records("denials.jsonl")[-1]["reason"], "connect-sni-changed")
        opening = client_hello(None) + b"\x17\x03\x03\x00\x05hello"  # no retry: opaque after the first hello
        self.assertEqual(await self.tunnel("example.com:443", opening, flight=server_hello()),
                         (200, ["93.184.216.34"], opening, opening))

    async def test_a_server_that_sends_a_compatibility_ccs_before_its_hello_still_completes(self):
        self.config["connect_allow"] = ["*"]
        self.dns["example.com"] = "93.184.216.34"
        opening = client_hello("example.com") + b"\x17\x03\x03\x00\x05hello"
        flight = b"\x14\x03\x03\x00\x01\x01" + server_hello()
        self.assertEqual(await self.tunnel("example.com:443", opening, flight=flight),
                         (200, ["93.184.216.34"], opening, opening))

    async def start_openssl_s_server(self, hrr=True, tls12=False):
        openssl = shutil.which("openssl")
        if openssl is None:
            self.skipTest("openssl is not installed")
        certdir = Path(tempfile.mkdtemp(prefix="dori-gate-tls-"))
        self.addCleanup(shutil.rmtree, certdir, True)
        subprocess.run([openssl, "req", "-x509", "-newkey", "rsa:2048", "-nodes",
                        "-keyout", str(certdir / "key.pem"), "-out", str(certdir / "cert.pem"),
                        "-days", "1", "-subj", "/CN=example.com"], check=True, capture_output=True)
        probe = socket.socket()
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
        probe.close()
        # The client's X25519 key share needs a retry only when the server requires prime256v1.
        options = ["-tls1_2"] if tls12 else ["-tls1_3", "-groups", "prime256v1" if hrr else "X25519"]
        server = await asyncio.create_subprocess_exec(
            openssl, "s_server", "-accept", f"127.0.0.1:{port}", "-cert", str(certdir / "cert.pem"),
            "-key", str(certdir / "key.pem"), *options, "-www",
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT)

        async def stop():
            if server.returncode is None:
                server.kill()
            await server.wait()
        self.addAsyncCleanup(stop)
        while True:
            line = await asyncio.wait_for(server.stdout.readline(), 15)
            if not line:
                raise AssertionError("openssl s_server exited before it listened")
            if b"ACCEPT" in line:
                return port

    async def recording_proxy(self, upstream_port):
        forwarded = bytearray()
        received = bytearray()

        async def handle(client_reader, client_writer):
            server_reader, server_writer = await asyncio.open_connection("127.0.0.1", upstream_port)

            async def relay(source, destination, keep):
                try:
                    while chunk := await source.read(65536):
                        (forwarded if keep else received).extend(chunk)
                        destination.write(chunk)
                        await destination.drain()
                except OSError:
                    pass
                finally:
                    destination.close()
            await asyncio.gather(relay(client_reader, server_writer, True),
                                 relay(server_reader, client_writer, False), return_exceptions=True)
        proxy = await asyncio.start_server(handle, "127.0.0.1", 0)
        self.addAsyncCleanup(proxy.wait_closed)
        self.addCleanup(proxy.close)
        return proxy.sockets[0].getsockname()[1], forwarded, received

    async def test_an_openssl_hello_retry_request_with_an_unchanged_sni_completes(self):
        # OpenSSL-backed (review #486): a real HelloRetryRequest sends a second ClientHello with the same SNI; the
        # gate must let it complete, not block it, so a legitimate connection still works end to end.
        await self.openssl_handshake(hrr=True)

    async def test_an_openssl_tls13_handshake_without_retry_completes(self):
        await self.openssl_handshake()

    async def test_an_openssl_tls12_handshake_completes(self):
        await self.openssl_handshake(tls12=True)

    async def openssl_handshake(self, hrr=False, tls12=False):
        if shutil.which("curl") is None:
            self.skipTest("curl is not installed")
        upstream = await self.start_openssl_s_server(hrr=hrr, tls12=tls12)
        proxy_port, forwarded, received = await self.recording_proxy(upstream)
        self.config["connect_allow"] = ["*"]
        self.dns["example.com"] = "93.184.216.34"
        original = asyncio.open_connection

        async def dial(host, port, *args, **kwargs):
            if host == "93.184.216.34":
                return await original("127.0.0.1", proxy_port)
            return await original(host, port, *args, **kwargs)

        with patch.object(asyncio, "open_connection", side_effect=dial):
            curl = await asyncio.create_subprocess_exec(
                "curl", "-sS", "-k", "-m", "15", "-o", "/dev/null", "-w", "%{http_code}",
                "--noproxy", "", "--curves", "X25519:prime256v1",
                *(["--tlsv1.2", "--tls-max", "1.2"] if tls12 else ["--tlsv1.3"]),
                "-x", f"http://127.0.0.1:{self.ports['connect']}",
                "--connect-to", "example.com:443:93.184.216.34:443", "https://example.com/",
                stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
            code, error = await curl.communicate()
        self.assertEqual(code, b"200", error.decode())
        self.assertEqual(curl.returncode, 0, error.decode())
        hellos = []
        for record in tls_records(bytes(forwarded)):
            if tls12 and record[0] == 0x14:
                break  # encrypted TLS 1.2 Finished bytes must not be counted as a random ClientHello
            if record[0] == 0x16 and record[5] == 1:
                hellos.append(record)
        self.assertEqual(len(hellos), 2 if hrr else 1)
        retry_random = bytes.fromhex("cf21ad74e59a6111be1d8c021e65b891c2a211167abb8c5e079e09e2c8a8339c")
        self.assertEqual(tls_records(bytes(received))[0][11:43] == retry_random, hrr)
        reasons = [record.get("reason") for record in (self.service.records("denials.jsonl") or [])]
        self.assertNotIn("connect-sni-changed", reasons)
        self.assertEqual(reasons, [])
        label = "TLS1.2" if tls12 else "TLS1.3+HRR" if hrr else "TLS1.3"
        print(f"OPENSSL_VERIFIED {label} HTTP=200 client_hellos={len(hellos)}")

    async def test_an_openssl_endpoints_changed_second_client_hello_is_refused(self):
        # OpenSSL-backed (review #486): a changed second ClientHello toward a real endpoint is refused before the
        # gate forwards it, so the disallowed name never reaches the shared OpenSSL server.
        upstream = await self.start_openssl_s_server()
        proxy_port, forwarded, _ = await self.recording_proxy(upstream)
        self.config["connect_allow"] = ["*"]
        self.dns["example.com"] = "93.184.216.34"
        original = asyncio.open_connection

        async def dial(host, port, *args, **kwargs):
            if host == "93.184.216.34":
                return await original("127.0.0.1", proxy_port)
            return await original(host, port, *args, **kwargs)

        with patch.object(asyncio, "open_connection", side_effect=dial):
            reader, writer = await original("127.0.0.1", self.ports["connect"])
            writer.write(b"CONNECT 93.184.216.34:443 HTTP/1.1\r\nHost: tunnel\r\n\r\n")
            await writer.drain()
            await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), 5)
            context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
            context.check_hostname = False
            context.verify_mode = ssl.CERT_NONE
            context.minimum_version = ssl.TLSVersion.TLSv1_3
            incoming, outgoing = ssl.MemoryBIO(), ssl.MemoryBIO()
            client = context.wrap_bio(incoming, outgoing, server_hostname="example.com")
            with self.assertRaises(ssl.SSLWantReadError):
                client.do_handshake()
            first = outgoing.read()
            writer.write(first)
            await writer.drain()
            # Give a real HRR to the real TLS client before changing just its retry SNI.
            while not outgoing.pending:
                flight = await asyncio.wait_for(reader.read(65536), 5)
                self.assertTrue(flight, "server closed before the retry ClientHello")
                incoming.write(flight)
                with self.assertRaises(ssl.SSLWantReadError):
                    client.do_handshake()
            second = outgoing.read()
            self.assertIn(b"example.com", second)
            changed = second.replace(b"example.com", b"discord.com")
            writer.write(changed)
            await writer.drain()
            await asyncio.wait_for(reader.read(), 5)
            writer.close()
            with contextlib.suppress(OSError):
                await writer.wait_closed()
        self.assertEqual(self.service.records("denials.jsonl")[-1]["reason"], "connect-sni-changed")
        self.assertNotIn(b"discord.com", bytes(forwarded))
        self.assertTrue(bytes(forwarded).startswith(first))
        print("OPENSSL_VERIFIED changed-SNI-after-HRR refused=connect-sni-changed forwarded=false")

    async def test_owner_dm_history_is_readable_but_other_dm_history_is_refused(self):
        for channel, expected in [("21", 200), ("22", 403)]:
            status, _ = await self.request(
                "GET", path=f"/api/v10/channels/{channel}/messages?after=100&limit=100",
                port="discord", headers={"authorization": "Bot client"})
            self.assertEqual(status, expected)

    async def test_unknown_uid_is_disconnected(self):
        self.config["proc_tcp_paths"] = [str(self.state / "missing-proc")]
        reader, writer = await asyncio.open_connection("127.0.0.1", self.ports["google"])
        try:
            self.assertEqual(await reader.read(), b"")
        finally:
            writer.close()
            await writer.wait_closed()

    async def test_startup_example_ready_shutdown_releases_ports(self):
        config = json.loads(Path(__file__).with_name("config.example.json").read_text())
        root = self.state / "startup"
        root.mkdir()
        config.update(state=str(root / "state"), listen={"connect": 0, "google": 0, "discord": 0},
                      upstreams=self.config["upstreams"], discord_api_base=self.base + "/api/v10",
                      tokeninfo_url=self.base + "/tokeninfo", connect_allow=[])
        # The example names Discord's real gateway: a slow lookup of it held the shutdown past the wait below (CI 2026-12-26).
        config["owner_proof"].update(token_file=str(self.state / "bot"), gateway_url="")
        path = root / "config.json"
        path.write_text(json.dumps(config))
        process = await asyncio.create_subprocess_exec(sys.executable, "-I", str(Path(__file__).with_name("gate.py")),
            "--config", str(path), stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.PIPE)
        try:
            ready = await asyncio.wait_for(process.stderr.readline(), 5)
            self.assertTrue(ready.startswith(b"GATE_READY ports="), ready)
            ports = [int(p) for p in ready.decode().strip().split("=", 1)[1].split(",")]
            self.assertEqual(len(set(ports)), 3)
            process.terminate()
            await asyncio.wait_for(process.wait(), 5)
            self.assertEqual(process.returncode, 0)
            for port in ports:
                with socket.socket() as check:
                    check.bind(("127.0.0.1", port))
            print("STARTUP_VERIFIED " + ready.decode().strip() + " stopped=0 ports=free")
        finally:
            if process.returncode is None:
                process.kill()
                await process.wait()

    async def test_an_encoded_discord_capability_path_is_masked_in_the_journal(self):
        # Review 2 of #518: the journal masked the raw target, so a percent-encoded webhook or interaction id kept its
        # token whole in denials.jsonl.
        # Given: two refused encoded paths.
        self.approval()
        for path in ("/api/v10/webhooks/%39%39%39/QA_WEBHOOK_TOKEN", "/api/v10/interactions/%31%32/QA_INTERACTION_TOKEN/callback"):
            status, _ = await self.request(path=path, port="discord", data={"content": "x"})
            self.assertNotEqual(status, 200)
        journal = (self.state / "denials.jsonl").read_text()
        self.assertIn("/api/v10/webhooks/999/[redacted]", journal)
        self.assertNotIn("QA_WEBHOOK_TOKEN", journal)
        self.assertNotIn("QA_INTERACTION_TOKEN", journal)

    async def test_a_drive_upload_journals_its_file_name_and_folder(self):
        # A Dori asking fields=id gets only the id back; the journal still names the file and its folder.
        meta = json.dumps({"name": "survey.las", "parents": ["fold1"]})
        raw = (f"--b0\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n{meta}\r\n"
               f"--b0\r\nContent-Type: application/octet-stream\r\n\r\n").encode() + b"points" + b"\r\n--b0--\r\n"
        status, _ = await self.request(path="/www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id",
                                       raw=raw, headers={"content-type": "multipart/related; boundary=b0"})
        self.assertEqual(status, 200)
        row = json.loads((self.state / "changes.jsonl").read_text().splitlines()[-1])
        self.assertEqual((row["resource"]["name"], row["folders"]), ("survey.las", [{"id": "fold1", "name": "Before"}]))

    async def test_vault_path_rejects_traversal_hidden_and_other_prefixes(self):
        self.config["vault"] = {"dir": str(self.state / "vault.git"), "allowed_prefix": "Notes"}
        for path in ("../secret.md", "/secret.md", ".secret.md", "Notes/../a.md", "Notes/.h/a.md",
                     "Other/a.md", "Notes/file.txt", "Notes//a.md", "Notes/a\\b.md"):
            with self.subTest(path=path), self.assertRaises(gate.Refused):
                self.service.vault_path(path)
        self.assertEqual(self.service.vault_path("Notes/sub/a.md"), "Notes/sub/a.md")

    async def test_vault_write_read_restore_against_a_real_remote_without_checkout(self):
        work = self.state / "seed"
        remote = self.state / "remote.git"
        run = lambda *a, cwd=None: subprocess.run(a, cwd=cwd, check=True, capture_output=True, text=True).stdout
        run("git", "init", "-q", "--bare", "-b", "main", str(remote))
        run("git", "--git-dir", str(remote), "config", "uploadpack.allowFilter", "true")
        run("git", "init", "-q", "-b", "main", str(work))
        (work / "Notes").mkdir()
        (work / "Notes" / "a.md").write_text("Before")
        (work / "Big.md").write_text("x" * 100000)
        run("git", "-c", "user.name=t", "-c", "user.email=t@t", "add", "-A", cwd=work)
        run("git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "seed", cwd=work)
        run("git", "push", "-q", str(remote), "main", cwd=work)
        url = "file://" + str(remote)
        self.config["vault"] = {"dir": str(self.state / "vault.git"), "remote": url,
                                "ssh_key": str(self.state / "unused-key"), "allowed_prefix": "Notes"}
        status, _ = await self.request("PUT", "/_vault/note?path=Notes/a.md", raw="After 한글".encode())
        self.assertEqual(status, 200)
        self.assertEqual(run("git", "--git-dir", str(remote), "show", "main:Notes/a.md"), "After 한글")
        self.assertIn("discord.com/channels/", run("git", "--git-dir", str(remote), "log", "-1", "--format=%s", "main"))
        self.assertFalse((self.state / "vault.git" / "Notes").exists())
        present = run("git", "--git-dir", str(self.state / "vault.git"), "cat-file", "--batch-all-objects", "--batch-check=%(objectname)").split()
        self.assertNotIn(run("git", "--git-dir", str(remote), "rev-parse", "main:Big.md").strip(), present)
        run("git", "pull", "-q", str(remote), "main", cwd=work)
        (work / "Other.md").write_text("moved on")
        run("git", "-c", "user.name=t", "-c", "user.email=t@t", "add", "-A", cwd=work)
        run("git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "elsewhere", cwd=work)
        run("git", "push", "-q", str(remote), "main", cwd=work)
        (self.state / "vault.git" / "refs" / "heads" / "main.lock").write_text("stale")
        (self.state / "vault-index.lock").write_text("killed write")
        status, _ = await self.request("PUT", "/_vault/note?path=Notes/a.md", raw="After 한글".encode())
        self.assertEqual(status, 200)
        self.assertIn("fetch rc=", self.service.vault_error)
        status, body = await self.request("GET", "/_vault/note?path=Notes/a.md", proof=False)
        self.assertEqual((status, body.decode()), (200, "After 한글"))
        status, _ = await self.request("PUT", "/_vault/note?path=Notes/new.md", raw=b"New")
        self.assertEqual(status, 200)
        rows = self.changes()
        self.assertTrue(all(r["restorable"] for r in rows))
        self.assertEqual((await self.request(path="/_gate/restore/" + rows[0]["id"]))[0], 200)
        self.assertEqual(run("git", "--git-dir", str(remote), "show", "main:Notes/a.md"), "Before")
        self.assertEqual((await self.request(path="/_gate/restore/" + rows[-1]["id"]))[0], 200)
        self.assertNotIn("Notes/new.md", run("git", "--git-dir", str(remote), "ls-tree", "-r", "--name-only", "main"))
        self.assertEqual(run("git", "--git-dir", str(remote), "show", "main:Big.md"), "x" * 100000)

    async def test_a_move_out_of_a_folder_the_owner_does_not_own_past_the_limit_gets_its_own_card(self):
        # Review 2 of #517 (finding 1): the batch redirect checked the item's shape, not the ownership POST /_gate/batch
        # checks, so a move out of another owner's folder was sent to a list that refuses it (batch-not-owned).
        # Given: the owner message already used its one write, and the source folder is not the owner's.
        self.approval()
        self.config["limits"] = {"writes_per_owner_message": 1}
        self.assertEqual((await self.request(path="/tasks.googleapis.com/tasks/v1/lists/l/tasks"))[0], 200)
        self.foreign_files = {"theirs1"}
        status, answer = await self.submit_batch([{"kind": "move", "file": "m1", "from": "theirs1", "to": "new1"}])
        self.assertEqual((status, answer["reasons"]), (403, ["batch-not-owned"]))
        # When: the Dori moves the owned file out of that folder past the limit.
        status, body = await self.request("PATCH", "/www.googleapis.com/drive/v3/files/m1?addParents=new1"
                                          "&removeParents=theirs1&fields=id")
        # Then: it waits on a card of its own instead of being sent to a list that refuses it.
        self.assertEqual((status, json.loads(body)["status"]), (202, "pending_approval"))
        self.assertEqual([e["reason"] for e in self.service.pending()], ["owner-message-write-limit"])

    async def test_another_note_past_the_limit_waits_on_the_card_and_replaces_nothing(self):
        # Review 2 of #517 (finding 2): a waiting card was replaced by any note write, since every note shares the
        # route /_vault/note, so unrelated notes each cancelled the last card and posted their own.
        # Given: a vault, and an owner message past its one write with a card waiting for Notes/a.md.
        run = lambda *a, cwd=None: subprocess.run(a, cwd=cwd, check=True, capture_output=True, text=True).stdout
        work, remote = self.state / "seed", self.state / "remote.git"
        run("git", "init", "-q", "--bare", "-b", "main", str(remote))
        run("git", "init", "-q", "-b", "main", str(work))
        (work / "Notes").mkdir()
        (work / "Notes" / "a.md").write_text("v0")
        run("git", "-c", "user.name=t", "-c", "user.email=t@t", "add", "-A", cwd=work)
        run("git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "seed", cwd=work)
        run("git", "push", "-q", str(remote), "main", cwd=work)
        self.config["vault"] = {"dir": str(self.state / "vault.git"), "remote": "file://" + str(remote),
                                "ssh_key": str(self.state / "unused-key"), "allowed_prefix": "Notes"}
        self.approval()
        self.config["limits"] = {"writes_per_owner_message": 1}
        self.assertEqual((await self.request("PUT", "/_vault/note?path=Notes/a.md", raw=b"v1"))[0], 200)
        status, body = await self.request("PUT", "/_vault/note?path=Notes/a.md", raw=b"v2")
        self.assertEqual(status, 202)
        card = json.loads(body)
        # When: the Dori writes another note.
        status, body = await self.request("PUT", "/_vault/note?path=Notes/b.md", raw=b"other")
        # Then: it waits on that card, and the card still waits untouched.
        self.assertEqual((status, json.loads(body)), (403, {"error": "owner-message-limit-card-waiting",
                                                            "card": card["card"], "id": card["id"]}))
        (entry,) = self.service.pending()
        self.assertEqual(entry["id"], card["id"])
        self.assertTrue(self.cards[entry["message"]].startswith("승인 필요"))
        # When: a revision of the waiting note comes in. Then: it still replaces its own card.
        self.assertEqual((await self.request("PUT", "/_vault/note?path=Notes/a.md", raw=b"v3"))[0], 202)
        self.assertTrue(self.cards[entry["message"]].startswith("🔁 새 판으로 대체됨"))
        self.assertEqual([base64.b64decode(e["body"]) for e in self.service.pending()], [b"v3"])

    async def test_a_header_only_revision_past_the_limit_replaces_the_card_and_runs_with_its_header(self):
        # Review 3 of #517: the same-write check left out the headers the card replays, so a media upload corrected
        # from text/plain to text/csv got the first card back, and approving it sent text/plain.
        # Given: the owner message already used its one write, and a media upload waits on its card as text/plain.
        self.approval()
        self.config["limits"] = {"writes_per_owner_message": 1}
        self.assertEqual((await self.request(path="/tasks.googleapis.com/tasks/v1/lists/l/tasks"))[0], 200)
        upload = "/www.googleapis.com/upload/drive/v3/files?uploadType=media"
        status, first = await self.request(path=upload, raw=b"a,b\n", headers={"content-type": "text/plain"})
        first = json.loads(first)
        self.assertEqual((status, first["status"]), (202, "pending_approval"))
        writes = len(self.writes())
        # When: the same bytes come again as text/csv.
        status, second = await self.request(path=upload, raw=b"a,b\n", headers={"content-type": "text/csv"})
        second = json.loads(second)
        # Then: it is a revision: a new card replaces the first, and approving it uploads as text/csv.
        self.assertEqual((status, second["status"]), (202, "pending_approval"))
        self.assertNotEqual(second["id"], first["id"])
        self.assertEqual([e["id"] for e in self.service.pending()], [second["id"]])
        self.approve()
        await self.service.poll_approvals()
        (write,) = self.writes()[writes:]
        self.assertEqual(write[2].get("content-type"), "text/csv")

    async def test_restoring_another_revision_of_a_note_past_the_limit_replaces_the_waiting_card(self):
        # Review 1 of #517 (finding 1): a vault restore parks with an empty body and its content in restore_content,
        # so two revisions of one note matched as the same retry and the second got the first card back.
        # Given: a note written twice on one owner message, which then has no writes left.
        run = lambda *a, cwd=None: subprocess.run(a, cwd=cwd, check=True, capture_output=True, text=True).stdout
        work, remote = self.state / "seed", self.state / "remote.git"
        run("git", "init", "-q", "--bare", "-b", "main", str(remote))
        run("git", "init", "-q", "-b", "main", str(work))
        (work / "Notes").mkdir()
        (work / "Notes" / "a.md").write_text("v0")
        run("git", "-c", "user.name=t", "-c", "user.email=t@t", "add", "-A", cwd=work)
        run("git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "seed", cwd=work)
        run("git", "push", "-q", str(remote), "main", cwd=work)
        self.config["vault"] = {"dir": str(self.state / "vault.git"), "remote": "file://" + str(remote),
                                "ssh_key": str(self.state / "unused-key"), "allowed_prefix": "Notes"}
        for text in ("v1", "v2"):
            self.assertEqual((await self.request("PUT", "/_vault/note?path=Notes/a.md", raw=text.encode()))[0], 200)
        first, second = self.changes()
        self.approval()
        self.config["limits"] = {"writes_per_owner_message": 2}
        # When: the Dori restores the first write (back to v0), then the second instead (back to v1).
        status, body = await self.request(path="/_gate/restore/" + first["id"])
        self.assertEqual(status, 202)
        card = json.loads(body)
        status, body = await self.request(path="/_gate/restore/" + second["id"])
        # Then: the second restore is new work: it gets its own card, which replaces the first.
        self.assertEqual(status, 202)
        self.assertNotEqual(json.loads(body)["id"], card["id"])
        (waiting,) = self.service.pending()
        self.assertEqual(waiting["vault_content"], "v1")
        self.assertTrue(self.cards[card["card"].rsplit("/", 1)[1]].startswith("🔁 새 판으로 대체됨"))

    async def test_a_clients_restore_needs_no_owner_command(self):
        # Owner Q850 pick 2: a restore is an in-account write too; it goes without a basis and is journaled as such.
        await self.request("DELETE", "/tasks.googleapis.com/tasks/v1/lists/l/tasks/t")
        row = self.changes()[0]
        status, _ = await self.request(path="/_gate/restore/" + row["id"], proof=False)
        self.assertEqual(status, 200)
        restored = self.changes()[-1]
        self.assertEqual((restored["op"].startswith("restore."), restored["owner_message"], restored["uid"]),
                         (True, gate.WRITE_WITHOUT_COMMAND, os.getuid()))

    async def test_admin_restore_requires_no_owner_proof(self):
        await self.request("DELETE", "/tasks.googleapis.com/tasks/v1/lists/l/tasks/t")
        row = self.changes()[0]
        self.config["admins"] = [os.getuid()]
        self.config["clients"] = []
        status, _ = await self.request(path="/_gate/restore/" + row["id"], proof=False)
        self.assertEqual(status, 200)


    # Web window (port "web"): GET-only fetch and search for the Dori, with the URL source and query rules.
    def web_rows(self):
        path = self.state / "web.jsonl"
        return [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []

    async def test_web_fetches_an_owner_message_link_without_credentials(self):
        self.page("example.net", "/page", "<html><head><title>T</title><script>steal()</script><style>x{}</style></head>"
                  "<body><h1>Hello</h1><p>world &amp; more</p><a href='/next'>n</a></body></html>")
        status, body = await self.web("/fetch?url=" + quote("https://example.net/page", safe=""),
                                      headers={"cookie": "session=caller", "authorization": "Bearer caller"})
        self.assertEqual(status, 200, body)
        text = body.decode()
        self.assertIn("Hello", text)
        self.assertIn("world & more", text)
        self.assertNotIn("steal()", text)
        self.assertLess(text.index(gate.WEB_BEGIN), text.index("Hello"))
        self.assertLess(text.index("Hello"), text.index(gate.WEB_END))
        self.assertIn("https://example.net/next", text.split(gate.WEB_END, 1)[1])
        host, method, target, headers, request_body = self.web_seen[-1]
        self.assertEqual((host, method, target, request_body), ("example.net", "GET", "/page", b""))
        self.assertFalse({"cookie", "authorization", "x-dori-owner-message"} & set(headers))
        rows = self.web_rows()
        self.assertEqual(len(rows), 1)
        self.assertEqual(set(rows[0]), {"ts", "uid", "kind", "owner_message", "host", "status", "bytes"})
        self.assertEqual((rows[0]["kind"], rows[0]["host"], rows[0]["status"]), ("fetch", "example.net", 200))
        self.assertEqual(rows[0]["owner_message"], "https://discord.com/channels/10/20/100")
        self.assertNotIn("/page", (self.state / "web.jsonl").read_text())

    async def test_web_refuses_a_url_without_source_and_an_owner_link_with_added_query(self):
        for url in ("https://other.example/x", "https://example.net/page?d=secret", "https://example.net/pag",
                    "http://example.net/page"):
            status, body = await self.web("/fetch?url=" + quote(url, safe=""))
            self.assertEqual(status, 403, url)
            self.assertEqual(json.loads(body)["error"], "url-without-source")
            self.assertEqual(json.loads(body)["message"], "출처 없는 주소. 검색으로 찾아")
        self.assertFalse(self.web_seen)
        self.assertNotIn("secret", (self.state / "denials.jsonl").read_text())

    async def test_web_public_site_opens_only_without_a_query(self):
        self.page("arxiv.org", "/abs/2503.18813", "paper", content_type="text/plain")
        status, body = await self.web("/fetch?url=" + quote("https://arxiv.org/abs/2503.18813", safe=""))
        self.assertEqual(status, 200)
        self.assertIn("paper", body.decode())
        status, body = await self.web("/fetch?url=" + quote("https://arxiv.org/abs/2503.18813?d=x", safe=""))
        self.assertEqual((status, json.loads(body)["error"]), (403, "url-without-source"))
        status, body = await self.web("/fetch?url=" + quote("https://user@arxiv.org/abs/1", safe=""))
        self.assertEqual(status, 403)
        self.assertEqual(len(self.web_seen), 1)

    async def test_web_links_the_window_returned_open_in_the_same_task_only(self):
        self.page("example.net", "/page", "<a href='https://other.example/p?id=1'>x</a>")
        self.page("other.example", "/p?id=1", "linked", content_type="text/plain")
        self.assertEqual((await self.web("/fetch?url=" + quote("https://example.net/page", safe="")))[0], 200)
        status, body = await self.web("/fetch?url=" + quote("https://other.example/p?id=1", safe=""))
        self.assertEqual(status, 200)
        self.assertIn("linked", body.decode())
        status, _ = await self.web("/fetch?url=" + quote("https://other.example/p?id=1&d=x", safe=""))
        self.assertEqual(status, 403)
        # Another owner message is another task: the page link is not a source there.
        self.owner_text = "다른 일"
        self.service.cache.clear()
        self.threads.add("21")
        status, _ = await self.web("/fetch?url=" + quote("https://other.example/p?id=1", safe=""), origin="555/100")
        self.assertEqual(status, 403)

    async def test_web_redirects_are_followed_three_times_and_rechecked(self):
        self.page("example.net", "/page", "", status=302, location="https://example.net/r1")
        self.page("example.net", "/r1", "", status=301, location="/r2")
        self.page("example.net", "/r2", "", status=307, location="https://other.example/end")
        self.page("other.example", "/end", "arrived", content_type="text/plain")
        status, body = await self.web("/fetch?url=" + quote("https://example.net/page", safe=""))
        self.assertEqual(status, 200, body)
        self.assertIn("arrived", body.decode())
        self.assertIn("https://other.example/end", body.decode())
        self.page("other.example", "/end", "", status=302, location="https://other.example/more")
        self.page("other.example", "/more", "too far", content_type="text/plain")
        status, body = await self.web("/fetch?url=" + quote("https://example.net/page", safe=""))
        self.assertEqual((status, json.loads(body)["error"]), (502, "too-many-redirects"))
        self.page("example.net", "/page", "", status=302, location="http://internal.example/admin")
        before = len(self.web_seen)
        status, body = await self.web("/fetch?url=" + quote("https://example.net/page", safe=""))
        self.assertEqual((status, json.loads(body)["error"]), (403, "web-private-address"))
        self.assertEqual(len(self.web_seen), before + 1)

    async def test_web_private_address_and_other_ports_are_refused(self):
        self.owner_text = "http://internal.example/admin https://example.net:8443/x"
        for url in ("http://internal.example/admin", "https://example.net:8443/x"):
            status, body = await self.web("/fetch?url=" + quote(url, safe=""))
            self.assertEqual(status, 403, url)
        self.assertFalse(self.web_seen)

    async def test_web_needs_owner_proof_get_and_a_client_uid(self):
        url = "/fetch?url=" + quote("https://arxiv.org/abs/1", safe="")
        status, body = await self.web(url, proof=False)
        self.assertEqual((status, json.loads(body)["error"]), (403, "owner-message-required"))
        self.author = "2"
        self.assertEqual((await self.web(url))[0], 403)
        self.author = "1"
        self.assertEqual((await self.web(url, method="POST"))[0], 405)
        self.config["clients"] = []
        self.assertEqual((await self.web(url))[0], 403)
        self.assertFalse(self.web_seen)

    async def test_web_search_returns_wrapped_results_whose_links_then_open(self):
        self.page("other.example", "/found", "result page", content_type="text/plain")
        status, body = await self.web("/search?q=" + quote("prompt injection defenses"))
        self.assertEqual(status, 200, body)
        text = body.decode()
        self.assertEqual(self.search_queries, ["prompt injection defenses"])
        self.assertIn("Found page", text)
        self.assertNotIn("<strong>", text)
        self.assertLess(text.index(gate.WEB_BEGIN), text.index("Found page"))
        self.assertEqual((await self.web("/fetch?url=" + quote("https://other.example/found", safe="")))[0], 200)
        rows = self.web_rows()
        self.assertEqual([r["kind"] for r in rows], ["search", "fetch"])
        self.assertNotIn("injection", (self.state / "web.jsonl").read_text())

    async def test_web_search_refuses_owner_data_shapes_before_asking(self):
        cases = {"x" * 121: "query-too-long", "": "query-required",
                 "mail friend@example.org": "query-personal-shape", "전화 010-2345-6789": "query-personal-shape",
                 "전화 010 2345 6789": "query-personal-shape", "계좌 110-123-456789": "query-personal-shape",
                 "주민 900101-1234567": "query-personal-shape", "홍길동 연락처": "query-contact",
                 "홍 길동 주소": "query-contact", "ada lovelace notes": "query-contact",
                 "owner person cv": "query-contact", "someone@example.com": "query-personal-shape",
                 "key sk-ant-api03-abcdefghijklmnop": "query-secret-shape",
                 "token ghp_abcdefghijklmnopqrstuvwxyz0123456789": "query-secret-shape",
                 "blob Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MGFiY2RlZg": "query-secret-shape"}
        for query, reason in cases.items():
            status, body = await self.web("/search?q=" + quote(query))
            self.assertEqual((status, json.loads(body)["error"]), (403, reason), query)
        self.assertEqual(self.search_queries, [])
        self.assertNotIn("홍길동", (self.state / "denials.jsonl").read_text())
        status, _ = await self.web("/search?q=" + quote("arXiv 2503.18813 lovelace-free algorithm"))
        self.assertEqual(status, 200)

    async def test_web_search_fails_closed_without_contacts_or_key(self):
        with patch.object(self.service, "google_json", AsyncMock(side_effect=gate.Refused("upstream-check-failed", 502))):
            status, body = await self.web("/search?q=" + quote("rust async"))
        self.assertEqual((status, json.loads(body)["error"]), (503, "contacts-check-unavailable"))
        (self.state / "search-key").unlink()
        status, body = await self.web("/search?q=" + quote("rust async"))
        self.assertEqual((status, json.loads(body)["error"]), (503, "search-off"))
        self.assertEqual(self.search_queries, [])

    async def test_web_counts_opens_and_searches_per_task(self):
        self.page("arxiv.org", "/abs/1", "p", content_type="text/plain")
        url = "/fetch?url=" + quote("https://arxiv.org/abs/1", safe="")
        for _ in range(6):
            self.assertEqual((await self.web(url))[0], 200)
        status, body = await self.web(url)
        self.assertEqual((status, json.loads(body)["error"]), (429, "task-open-limit"))
        for _ in range(3):
            self.assertEqual((await self.web("/search?q=rust"))[0], 200)
        status, body = await self.web("/search?q=rust")
        self.assertEqual((status, json.loads(body)["error"]), (429, "task-search-limit"))

    async def test_web_caps_the_body_and_refuses_binary_content(self):
        self.page("arxiv.org", "/big", "<p>" + "a" * 10000 + "</p>")
        status, body = await self.web("/fetch?url=" + quote("https://arxiv.org/big", safe=""))
        self.assertEqual(status, 200)
        self.assertLess(body.count(b"a"), 4200)
        self.assertIn(gate.WEB_TRUNCATED, body.decode())
        self.page("arxiv.org", "/x.pdf", b"%PDF-1.7", content_type="application/pdf")
        status, body = await self.web("/fetch?url=" + quote("https://arxiv.org/x.pdf", safe=""))
        self.assertEqual((status, json.loads(body)["error"]), (415, "unsupported-content-type"))

    def use_duckduckgo(self):
        self.config["web"]["search"] = {"provider": "duckduckgo-html", "endpoint": self.base + "/ddg/html/"}

    async def test_web_duckduckgo_search_unwraps_result_links_which_then_open(self):
        self.use_duckduckgo()
        self.page("other.example", "/found", "result page", content_type="text/plain")
        status, body = await self.web("/search?q=" + quote("table tennis ball tracking"))
        self.assertEqual(status, 200, body)
        text = body.decode()
        method, headers, form = self.ddg_requests[-1]
        self.assertEqual(method, "POST")
        self.assertEqual(parse_qs(form.decode())["q"], ["table tennis ball tracking"])
        self.assertEqual(headers["user-agent"], gate.WEB_AGENT)
        self.assertEqual(headers["referer"], self.base + "/")
        self.assertFalse({"cookie", "authorization", "x-dori-owner-message"} & set(headers))
        self.assertIn("   https://other.example/found\n", text)
        self.assertIn("https://arxiv.org/abs/2401.00001", text)
        self.assertIn("Found page", text)
        self.assertIn("a snippet & more", text)
        self.assertNotIn("uddg", text)
        self.assertNotIn("ads.example", text)
        self.assertLess(text.index(gate.WEB_BEGIN), text.index("Found page"))
        self.assertEqual((await self.web("/fetch?url=" + quote("https://other.example/found", safe="")))[0], 200)
        self.assertEqual((await self.web("/fetch?url=" + quote("https://duckduckgo.com/l/?uddg=x", safe="")))[0], 403)
        self.assertEqual([r["host"] for r in self.web_rows()], ["127.0.0.1", "other.example"])
        self.assertNotIn("tennis", (self.state / "web.jsonl").read_text())
        status, body = await self.web("/search?q=" + quote("mail friend@example.org"))
        self.assertEqual((status, json.loads(body)["error"]), (403, "query-personal-shape"))
        self.assertEqual(len(self.ddg_requests), 1)

    async def test_web_duckduckgo_challenge_is_search_blocked_and_the_window_rests(self):
        self.use_duckduckgo()
        self.ddg_page = '<html><div class="anomaly-modal__title">Unfortunately, bots use DuckDuckGo too.</div></html>'
        status, body = await self.web("/search?q=rust")
        self.assertEqual((status, json.loads(body)["error"]), (503, "search-blocked"))
        self.assertEqual(self.web_rows()[-1]["status"], "blocked")
        self.ddg_page = '<a class="result__a" href="https://arxiv.org/abs/1">ok</a>'
        status, body = await self.web("/search?q=rust")
        self.assertEqual((status, json.loads(body)["error"]), (503, "search-blocked"))
        self.assertEqual(len(self.ddg_requests), 1)
        self.service.search_rest_until = 0
        self.assertEqual((await self.web("/search?q=rust"))[0], 200)

    async def test_web_dashboard_order_allows_search_but_is_not_an_owner_link_source(self):
        order = {"x-dori-owner-order": "17"}
        self.assertEqual((await self.web("/search?q=rust", proof=False, headers=order))[0], 200)
        status, _ = await self.web("/fetch?url=" + quote("https://example.net/page", safe=""), proof=False, headers=order)
        self.assertEqual(status, 403)


class TunnelOpeningTests(unittest.IsolatedAsyncioTestCase):
    """tunnel_opening fed prescribed fragments (review 3 of #486): socket writes do not fix the gate's read
    boundaries, so every split point is given here, inside record headers, handshake lengths and the SNI alike."""

    class Fragments:
        def __init__(self, pieces):
            self.pieces = list(pieces)

        async def read(self, limit):
            return self.pieces.pop(0) if self.pieces else b""

    async def test_no_split_changes_the_name_and_no_prefix_is_decided_early(self):
        for hello, name in ((client_hello("discord.com"), "discord.com"), (client_hello("example.com", records=3), "example.com"),
                            (client_hello(None), None)):
            for cut in range(1, len(hello)):
                self.assertEqual(gate.tunnel_name(hello[:cut], True), (False, None))
                self.assertEqual(await gate.tunnel_opening(self.Fragments([hello[:cut], hello[cut:]]), True), (hello, name))
            self.assertEqual(await gate.tunnel_opening(self.Fragments([bytes([b]) for b in hello]), True), (hello, name))
        switched = client_hello("discord.com", records=3)
        for cut in range(1, len(switched)):
            watch, sent = gate.HandshakeWatch("example.com", retry=True), b""
            with self.assertRaises(ValueError):
                sent += watch.feed(switched[:cut])
                sent += watch.feed(switched[cut:])
            self.assertEqual(sent, b"")  # no part of an unchecked retry hello may reach the server
        alerted = b"\x15\x03\x03\x00\x02\x01\x5a" + client_hello("example.com")
        for cut in range(1, len(alerted)):
            with self.assertRaises(ValueError):
                await gate.tunnel_opening(self.Fragments([alerted[:cut], alerted[cut:]]), True)

    async def test_server_hello_is_decided_only_when_complete_across_every_split(self):
        for hrr in (False, True):
            whole = server_hello(hrr)
            for records in (whole, gate.as_records(whole[5:18]) + gate.as_records(whole[18:])):
                for cut in range(1, len(records)):
                    negotiation = gate.Negotiation()
                    watch = gate.ServerWatch(negotiation)
                    watch.feed(records[:cut])
                    self.assertFalse(negotiation.answered.is_set())
                    watch.feed(records[cut:])
                    self.assertTrue(negotiation.answered.is_set())
                    self.assertEqual((negotiation.hrr, negotiation.bad), (hrr, None))
                    watch.feed(b"opaque after the first ServerHello")
                    negotiation.decide(bad="server-closed")
                    self.assertEqual((negotiation.hrr, negotiation.bad), (hrr, None))

    async def test_a_dummy_change_cipher_spec_before_the_server_hello_is_ignored(self):
        ccs = b"\x14\x03\x03\x00\x01\x01"  # a dummy ChangeCipherSpec (RFC 8446 middlebox compatibility)
        for hrr in (False, True):
            whole = ccs + server_hello(hrr)
            for cut in range(0, len(whole)):  # cut 0 is one coalesced feed; the rest split the CCS and the hello
                negotiation = gate.Negotiation()
                watch = gate.ServerWatch(negotiation)
                watch.feed(whole[:cut])
                watch.feed(whole[cut:])
                self.assertEqual((negotiation.hrr, negotiation.bad), (hrr, None))
        reject = gate.Negotiation()
        gate.ServerWatch(reject).feed(b"\x14\x03\x03\x00\x02\x01\x01" + server_hello())  # not the dummy CCS
        self.assertEqual(reject.bad, "server-unreadable")

    async def test_client_watch_holds_fragments_and_keeps_coalesced_trailing_bytes(self):
        first = client_hello("example.com", records=3)
        for cut in range(1, len(first)):
            watch = gate.HandshakeWatch("example.com")
            self.assertEqual(watch.feed(first[:cut]), b"")
            self.assertFalse(watch.done)
            self.assertEqual(watch.feed(first[cut:] + b"trailing"), first)
            self.assertTrue(watch.done)
            self.assertEqual(watch.buffer, b"trailing")
        # Even two messages in the same record must not leak the second before the server decides.
        first, second = client_hello("example.com"), client_hello("discord.com")
        coalesced = gate.as_records(first[5:] + second[5:])
        watch = gate.HandshakeWatch("example.com")
        self.assertEqual(watch.feed(coalesced), first)
        retry = gate.HandshakeWatch("example.com", retry=True)
        with self.assertRaisesRegex(ValueError, "client-hello-name-changed"):
            retry.feed(watch.buffer)

    async def test_retry_hello_cannot_be_split_by_other_records_or_exceed_the_cap(self):
        hello = client_hello("example.com")
        for middle in (b"\x14\x03\x03\x00\x01\x01", b"\x17\x03\x03\x00\x01x"):
            watch = gate.HandshakeWatch("example.com", retry=True)
            self.assertEqual(watch.feed(gate.as_records(hello[5:20])), b"")
            with self.assertRaises(ValueError):
                watch.feed(middle + gate.as_records(hello[20:]))
        watch = gate.HandshakeWatch("example.com", retry=True)
        with self.assertRaises(ValueError):
            watch.feed(padded_hello("example.com", 65505))


class IPv6FallbackTests(unittest.TestCase):
    def test_ipv4_is_tried_first_and_a_dead_ipv6_address_does_not_block_the_connection(self):
        server = socket.socket(socket.AF_INET)
        server.bind(("127.0.0.1", 0))
        server.listen(1)
        port = server.getsockname()[1]
        dead = socket.socket(socket.AF_INET6)
        dead.bind(("::1", 0))
        dead_port = dead.getsockname()[1]
        dead.close()
        infos = [(socket.AF_INET6, socket.SOCK_STREAM, 6, "", ("::1", dead_port, 0, 0)),
                 (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("127.0.0.1", port))]
        self.assertEqual([a[0] for a in gate.ordered(infos)], [socket.AF_INET, socket.AF_INET6])
        with patch.object(gate.socket, "getaddrinfo", return_value=list(reversed(infos[::-1]))):
            sock = gate.tcp_connect("dual.example", port, 3)
        try:
            self.assertEqual(sock.getpeername(), ("127.0.0.1", port))
        finally:
            sock.close()
            server.close()
        with patch.object(gate.socket, "getaddrinfo", return_value=[infos[0]]), self.assertRaises(OSError):
            gate.tcp_connect("v6only.example", dead_port, 1)


class NodeGateTests(unittest.IsolatedAsyncioTestCase):
    """One gate holds the keys (the node); a keyless gate forwards to it over a socket like the SSH tunnel's."""

    base_setup = GateTests.asyncSetUp
    close_fake = GateTests.close_fake
    fake_request = GateTests.fake_request
    web_request = GateTests.web_request
    request = GateTests.request
    approval = GateTests.approval
    changes = GateTests.changes

    async def asyncSetUp(self):
        await self.base_setup()
        self.relayed = 0
        self.relayed_bytes = b""
        relay_root = tempfile.TemporaryDirectory(prefix="dori-relay-test-")
        self.addCleanup(relay_root.cleanup)
        self.socket_path = str(Path(relay_root.name) / "gate.sock")
        self.relay = await asyncio.start_unix_server(self.pipe, self.socket_path)
        self.addAsyncCleanup(self.close_relay)
        pc_root = tempfile.TemporaryDirectory(prefix="dori-gate-pc-test-")
        self.addCleanup(pc_root.cleanup)
        self.pc_state = Path(pc_root.name)
        # The forwarding gate can reach no Google or Discord upstream: any direct contact would fail.
        self.pc_config = {**self.config, "state": str(self.pc_state), "admins": [],
                          "google_forward": {"unix": self.socket_path, "timeout": 5},
                          "upstreams": {host: "http://127.0.0.1:9" for host in gate.GOOGLE_HOSTS},
                          "discord_api_base": "http://127.0.0.1:9/api/v10"}
        self.pc = gate.Gate(self.pc_config)
        await self.pc.start()
        self.addAsyncCleanup(self.pc.close)
        self.ports["pc"] = self.pc.servers["google"].sockets[0].getsockname()[1]

    async def close_relay(self):
        self.relay.close()
        await self.relay.wait_closed()

    async def pipe(self, reader, writer):
        """What `ssh -L <socket>:127.0.0.1:3129` does: bytes both ways to the node gate's port."""
        self.relayed += 1
        node_reader, node_writer = await asyncio.open_connection("127.0.0.1", self.ports["google"])

        async def copy(source, destination):
            while data := await source.read(65536):
                if destination is node_writer:
                    self.relayed_bytes += data
                destination.write(data)
                await destination.drain()
            if destination.can_write_eof():
                destination.write_eof()

        await asyncio.gather(copy(reader, node_writer), copy(node_reader, writer), return_exceptions=True)
        node_writer.close()
        writer.close()

    def pc_files(self):
        return sorted(str(p.relative_to(self.pc_state)) for p in self.pc_state.rglob("*") if p.is_file())

    async def test_a_forwarded_read_reaches_google_with_the_node_gates_token(self):
        status, body = await self.request("GET", "/www.googleapis.com/calendar/v3/calendars/primary/events/e",
                                          headers={"authorization": "Bearer caller-secret"}, proof=False, port="pc")
        self.assertEqual(status, 200, body)
        self.assertEqual(json.loads(body)["id"], "e")
        self.assertEqual(self.seen[-1][2]["authorization"], "Bearer access-secret")
        self.assertEqual(self.relayed, 1)
        self.assertNotIn(b"caller-secret", self.relayed_bytes)
        self.assertNotIn("google-token.json", self.pc_files())

    async def test_a_caller_that_hangs_up_on_the_forwarding_gate_is_client_gone_there_too(self):
        answer = SlowAnswer()
        node = SimpleNamespace(request=lambda *_, **__: None, getresponse=lambda: answer, close=lambda: None)
        with (patch.object(gate, "UnixUpstream", lambda *_, **__: node), contextlib.redirect_stderr(io.StringIO()),
              self.assertNoLogs("asyncio", "WARNING")):
            await hang_up(self.pc, self.ports["pc"], "/www.googleapis.com/drive/v3/files", answer)
        rows = [json.loads(line) for line in (self.pc_state / "denials.jsonl").read_text().splitlines()]
        self.assertEqual([row["reason"] for row in rows], ["client-gone"])

    async def test_a_forwarded_own_write_runs_and_is_journaled_on_the_node_only(self):
        status, body = await self.request(data={"summary": "Own", "attendees": [{"email": "owner@example.com"}]},
                                          port="pc")
        self.assertEqual(status, 200, body)
        self.assertEqual(len(self.changes()), 1)
        self.assertEqual(self.changes()[0]["owner_message"], "https://discord.com/channels/10/20/100")
        self.assertEqual(self.pc.records(), [])
        self.assertFalse([name for name in self.pc_files() if name.endswith(".jsonl")])

    async def test_a_forwarded_outbound_write_gets_its_card_from_the_node_gate(self):
        self.approval()
        status, body = await self.request(data={"summary": "Invite", "attendees": [{"email": "outside@example.net"}]},
                                          port="pc")
        self.assertEqual(status, 202, body)
        self.assertEqual(len(self.service.pending()), 1)
        self.assertTrue(self.cards)
        self.assertEqual(self.pc.pending(), [])
        self.assertIsNone(self.pc.approval_task)

    async def test_a_forwarded_write_without_owner_proof_is_decided_by_the_node(self):
        status, _ = await self.request(proof=False, port="pc")
        self.assertEqual(status, 200)
        self.assertEqual(self.service.records()[-1]["owner_message"], gate.WRITE_WITHOUT_COMMAND)
        self.assertEqual(self.pc.records(), [])
        self.assertEqual(self.pc.records("denials.jsonl"), [])

    async def test_the_node_gate_out_of_reach_is_a_clear_refusal_and_never_a_direct_call(self):
        await self.close_relay()
        Path(self.socket_path).unlink(missing_ok=True)
        status, body = await self.request("GET", "/www.googleapis.com/drive/v3/files/f", proof=False, port="pc")
        self.assertEqual((status, json.loads(body)["error"]), (502, "node-gate-unavailable"))
        self.assertEqual(self.seen, [])

    async def test_only_the_local_client_uid_may_forward(self):
        self.pc_config["clients"] = []
        status, body = await self.request("GET", "/www.googleapis.com/drive/v3/files/f", proof=False, port="pc")
        self.assertEqual((status, json.loads(body)["error"]), (403, "client-uid-required"))
        self.assertEqual(self.relayed, 0)

    async def test_the_forwarding_gate_admin_reports_no_keys_and_cannot_start_a_consent(self):
        self.pc_config["admins"] = [os.getuid()]
        status, body = await self.request("GET", "/_admin/status", proof=False, port="pc")
        self.assertEqual(status, 200)
        self.assertEqual({k: json.loads(body)[k] for k in ("mode", "token_present", "gateway_refused")},
                         {"mode": "forward", "token_present": False, "gateway_refused": ""})
        status, body = await self.request(path="/_admin/auth-url", proof=False, port="pc")
        self.assertEqual((status, json.loads(body)["error"]), (409, "keys-on-node"))

    async def test_a_forwarding_gate_refuses_to_start_holding_any_credential_or_card(self):
        cases = {"google-token-present": "google-token.json", "client-secret-present": "client_secret.json",
                 "pending-cards-present": "pending/1.json"}
        for reason, name in cases.items():
            with self.subTest(reason=reason), tempfile.TemporaryDirectory(prefix="dori-gate-refuse-") as root:
                (Path(root) / "pending").mkdir()
                (Path(root) / name).write_text("{}")
                with self.assertRaises(gate.ConfigRefused) as raised:
                    await gate.Gate({**self.pc_config, "state": root}).start()
                self.assertEqual(str(raised.exception), reason)
        for reason, extra in {"vault-config-present": {"vault": {"dir": "/x"}},
                              "grants-config-present": {"token_clients": [1]},
                              "forward-config-invalid": {"google_forward": {"unix": "relative.sock"}}}.items():
            with self.subTest(reason=reason), tempfile.TemporaryDirectory(prefix="dori-gate-refuse-") as root:
                with self.assertRaises(gate.ConfigRefused) as raised:
                    await gate.Gate({**self.pc_config, "state": root, **extra}).start()
                self.assertEqual(str(raised.exception), reason)

    async def test_the_service_exits_with_a_marker_when_a_forwarding_gate_still_holds_a_token(self):
        root = self.state / "refuse"
        root.mkdir()
        (root / "google-token.json").write_text("{}")
        path = self.state / "forward.json"
        path.write_text(json.dumps({**self.pc_config, "state": str(root)}))
        process = await asyncio.create_subprocess_exec(sys.executable, "-I", str(Path(__file__).with_name("gate.py")),
            "--config", str(path), stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.PIPE)
        try:
            _, stderr = await asyncio.wait_for(process.communicate(), 10)
        finally:
            # A gate that wrongly starts must not outlive the failed test.
            if process.returncode is None:
                process.kill()
                await process.wait()
        self.assertEqual(process.returncode, 3)
        self.assertIn(b"GATE_FORWARD_REFUSED google-token-present", stderr)

    def jobs(self, consented=True):
        self.config["grants"] = {"jobs": {"scopes": ["openid", "https://www.googleapis.com/auth/gmail.send"],
                                          "token_file": "jobs-token.json"}}
        self.config["token_clients"] = [os.getuid()]
        if consented:
            (self.state / "jobs-token.json").write_text('{"refresh_token":"jobs-refresh","scope":"openid"}')

    async def test_a_token_client_gets_a_short_token_of_a_named_grant_and_the_journal_keeps_no_token(self):
        self.jobs()
        status, body = await self.request("GET", "/_gate/access-token?grant=jobs", proof=False)
        self.assertEqual(status, 200, body)
        result = json.loads(body)
        self.assertEqual(result["access_token"], "access-secret")
        self.assertGreater(result["expires_in"], 3000)
        refresh = [r for r in self.seen if r[1] == "/token"][-1]
        self.assertEqual(parse_qs(refresh[3].decode())["refresh_token"], ["jobs-refresh"])
        journal = (self.state / "tokens.jsonl").read_text()
        self.assertEqual(json.loads(journal)["grant"], "jobs")
        self.assertNotIn("access-secret", journal)
        self.assertNotIn("jobs-refresh", journal)

    async def test_an_approval_google_took_back_is_asked_slowly_told_once_and_works_at_once_after_a_new_one(self):
        self.jobs()
        clock = [1000.0]
        self.token_reply = (400, b'{"error":"invalid_grant"}')
        asked = lambda: len([r for r in self.seen if r[1] == "/token"])
        err = io.StringIO()
        with (patch.object(gate, "time", SimpleNamespace(**{**vars(time), "monotonic": lambda: clock[0]})),
              contextlib.redirect_stderr(err)):
            counts = []
            for minutes in (0, 1, 4, 5, 9, 1):  # asked at 0, 5 and 19 minutes; in between nothing goes out
                clock[0] += minutes * 60
                answer, body = await self.request("GET", "/_gate/access-token?grant=jobs", proof=False)
                self.assertEqual((answer, json.loads(body)["error"]), (503, "google-approval-refused"))
                self.assertIn("auth-url --grant jobs, then auth-finish --grant jobs", json.loads(body)["message"])
                counts.append(asked())
            self.assertEqual(counts, [1, 1, 2, 2, 3, 3])
            self.assertEqual(err.getvalue().count("GATE_GOOGLE_REFUSED"), 1)
            # another grant is not held up, and a new approval ends the wait at once
            self.token_reply = None
            self.assertEqual((await self.request())[0], 200)
            (self.state / "jobs-token.json").write_text('{"refresh_token":"jobs-refresh-new","scope":"openid"}')
            self.assertEqual((await self.request("GET", "/_gate/access-token?grant=jobs", proof=False))[0], 200)

    async def test_a_refused_client_is_sent_to_the_client_file_and_the_wait_ends_at_an_hour_or_with_a_new_file(self):
        self.jobs()
        clock = [1000.0]
        asked = lambda: len([r for r in self.seen if r[1] == "/token"])
        with (patch.object(gate, "time", SimpleNamespace(**{**vars(time), "monotonic": lambda: clock[0]})),
              contextlib.redirect_stderr(io.StringIO())):
            for status, body in ((401, b'{"error":"invalid_client"}'), (403, b"not json")):
                self.token_reply = (status, body)
                self.service.grant_refused.clear()
                _, answer = await self.request("GET", "/_gate/access-token?grant=jobs", proof=False)
                self.assertIn("client file" if status == 401 else "auth-url", json.loads(answer)["message"])
            for _ in range(6):
                clock[0] += 3600
                await self.request("GET", "/_gate/access-token?grant=jobs", proof=False)
            self.assertEqual(self.service.grant_refused["jobs"]["until"] - clock[0], 3600)
            before = asked()
            await self.request("GET", "/_gate/access-token?grant=jobs", proof=False)
            self.assertEqual(asked(), before)
            self.token_reply = None
            client = self.state / "client_secret.json"
            client.write_text(client.read_text() + "\n")
            self.assertEqual((await self.request("GET", "/_gate/access-token?grant=jobs", proof=False))[0], 200)

    async def test_a_caller_that_hangs_up_is_named_so_and_not_written_to_and_a_failure_at_discord_is_not(self):
        answer, real = SlowAnswer(), self.service.upstream
        failure = None

        async def upstream(method, url, *rest):
            if not url.endswith("/messages"):
                return await real(method, url, *rest)
            if failure:
                raise failure
            return SimpleNamespace(close=lambda: None), answer
        reasons = lambda: [json.loads(line)["reason"] for line in (self.state / "denials.jsonl").read_text().splitlines()]
        with patch.object(self.service, "upstream", upstream), contextlib.redirect_stderr(io.StringIO()):
            with self.assertNoLogs("asyncio", "WARNING"):  # asyncio complains about each write to a lost connection
                await hang_up(self.service, self.ports["discord"], "/api/v10/channels/20/messages", answer)
            self.assertEqual(reasons(), ["client-gone"])
            failure = ConnectionResetError("Discord dropped the line")
            status, _ = await self.request("GET", "/api/v10/channels/20/messages", port="discord", proof=False,
                                           headers={"authorization": "Bot x"})
        self.assertEqual((status, reasons()), (502, ["client-gone", "request-failed"]))

    async def test_a_caller_gone_before_the_service_answers_is_client_gone_and_an_empty_answer_records_nothing(self):
        real = self.service.upstream
        for chunks, reasons in ((20, ["client-gone"]), (1, [])):  # 1: no body, so its request was done and nothing was lost
            answer = SlowAnswer()
            answer.left = chunks

            async def upstream(method, url, *rest, answer=answer):
                if not url.endswith("/messages"):
                    return await real(method, url, *rest)
                answer.reading.set()
                await asyncio.to_thread(answer.hung_up.wait, 5)  # the caller leaves before there is any head to write
                return SimpleNamespace(close=lambda: None), answer
            denials = self.state / "denials.jsonl"
            denials.unlink(missing_ok=True)
            with (self.subTest(chunks=chunks), patch.object(self.service, "upstream", upstream),
                  contextlib.redirect_stderr(io.StringIO()), self.assertNoLogs("asyncio", "WARNING")):
                await hang_up(self.service, self.ports["discord"], "/api/v10/channels/20/messages", answer)
                rows = denials.read_text().splitlines() if denials.exists() else []
                self.assertEqual([json.loads(row)["reason"] for row in rows], reasons)

    async def test_a_caller_gone_before_its_refusal_leaves_the_refusal_recorded_and_no_error(self):
        real, ended = self.service.handle, asyncio.get_running_loop().create_future()

        async def watched(*args):
            ended.set_result((await asyncio.gather(real(*args), return_exceptions=True))[0])
        with (patch.object(self.service, "handle", watched), contextlib.redirect_stderr(io.StringIO()),
              patch.object(gate, "reply", AsyncMock(side_effect=gate.ClientGone))):
            _, writer = await asyncio.open_connection("127.0.0.1", self.ports["discord"])
            writer.write(b"GET /nowhere HTTP/1.1\r\nHost: x\r\n\r\n")
            self.assertIsNone(await asyncio.wait_for(ended, 5))
            writer.close()
        reasons = [json.loads(line)["reason"] for line in (self.state / "denials.jsonl").read_text().splitlines()]
        self.assertEqual((len(reasons), "client-gone" in reasons, "request-failed" in reasons), (1, False, False))

    async def test_an_outage_at_google_is_no_refusal(self):
        self.jobs()
        self.token_reply = (503, b"{}")
        for _ in range(2):
            answer, body = await self.request("GET", "/_gate/access-token?grant=jobs", proof=False)
            self.assertEqual((answer, json.loads(body)["error"]), (502, "upstream-check-failed"))
        self.token_reply = None
        self.assertEqual((await self.request("GET", "/_gate/access-token?grant=jobs", proof=False))[0], 200)

    async def test_access_tokens_are_refused_to_everyone_else_and_never_for_the_reverse_apis_grant(self):
        self.jobs(consented=False)
        cases = [("GET", "/_gate/access-token?grant=jobs", 503, "google-auth-required"),
                 ("GET", "/_gate/access-token", 400, "grant-required"),
                 ("GET", "/_gate/access-token?grant=default", 400, "grant-required"),
                 ("GET", "/_gate/access-token?grant=other", 404, "unknown-grant"),
                 ("POST", "/_gate/access-token?grant=jobs", 404, "not-found")]
        for method, path, status, reason in cases:
            with self.subTest(path=path, method=method):
                answer, body = await self.request(method, path, proof=False)
                self.assertEqual((answer, json.loads(body)["error"]), (status, reason))
        self.config["token_clients"] = []
        (self.state / "jobs-token.json").write_text('{"refresh_token":"jobs-refresh"}')
        answer, body = await self.request("GET", "/_gate/access-token?grant=jobs", proof=False)
        self.assertEqual((answer, json.loads(body)["error"]), (403, "token-client-required"))

    async def consent(self, grant, scope):
        self.config["admins"] = [os.getuid()]
        status, content = await self.request(path="/_admin/auth-url", proof=False,
                                             data={"grant": grant} if grant else None)
        self.assertEqual(status, 200, content)
        params = parse_qs(urlsplit(json.loads(content)["url"]).query)
        self.scope = scope
        status, content = await self.request(path="/_admin/auth-finish", proof=False,
            data={"redirect": "http://localhost/?code=fake&state=" + params["state"][0]})
        return status, content, params["scope"][0]

    async def test_a_named_grant_may_hold_a_send_scope_but_the_reverse_apis_grant_still_may_not(self):
        self.jobs(consented=False)
        default_before = (self.state / "google-token.json").read_bytes()
        send = "https://www.googleapis.com/auth/gmail.send"
        status, content, asked = await self.consent("jobs", "openid " + send)
        self.assertEqual(status, 200, content)
        self.assertIn(send, asked.split())
        self.assertEqual(json.loads((self.state / "jobs-token.json").read_text())["scope"], "openid " + send)
        self.assertEqual((self.state / "jobs-token.json").stat().st_mode & 0o777, 0o600)
        self.assertEqual((self.state / "google-token.json").read_bytes(), default_before)
        self.config["google_scopes"].append(send)
        status, content, _ = await self.consent(None, "openid " + send)
        self.assertEqual((status, json.loads(content)["error"]), (403, "unsafe-google-scope"))
        self.assertEqual((self.state / "google-token.json").read_bytes(), default_before)
        status, content = await self.request("GET", "/_admin/status", proof=False)
        self.assertEqual(json.loads(content)["grants"], {"jobs": {"token_present": True, "scopes": ["openid", send]}})
        self.assertEqual(json.loads(content)["gateway_refused"], "")
        self.assertNotIn("refresh", content.decode())

    async def test_a_null_listener_stays_off(self):
        node = gate.Gate({**self.config, "state": str(self.state / "node-only"),
                          "listen": {"connect": None, "google": 0, "discord": None}})
        await node.start()
        try:
            self.assertEqual(set(node.servers), {"google"})
        finally:
            await node.close()


class IdentityTests(unittest.TestCase):
    def test_uid_lookup_from_fake_proc_and_remote_endpoint(self):
        with tempfile.TemporaryDirectory(prefix="dori-proc-test-") as root:
            path = Path(root) / "tcp"
            path.write_text("sl local_address rem_address st tx_queue tr retrnsmt uid\n"
                            "0: 0100007F:CAFE 0100007F:0C39 01 0:0 0:0 0 1004 0\n")
            self.assertEqual(gate.caller_uid(("127.0.0.1", 0xCAFE), ("127.0.0.1", 3129), [str(path)]), 1004)
            self.assertIsNone(gate.caller_uid(("127.0.0.1", 0xCAFE), ("127.0.0.1", 3130), [str(path)]))

    def test_ipv6_proc_word_order(self):
        self.assertEqual(gate.proc_address("::1"), "00000000000000000000000001000000")


class NodeTunnelTests(unittest.TestCase):
    """node-tunnel.sh against a fake ssh and a fake clock (its date and sleep come from PATH)."""

    def run_tunnel(self, lasts):
        """Each ssh run lasts that many seconds; the waits between them and what the script said."""
        with tempfile.TemporaryDirectory(prefix="dori-node-tunnel-") as root:
            root = Path(root)
            (root / "clock").write_text("1000")
            (root / "lasts").write_text("".join(f"{n}\n" for n in lasts))
            fakes = {"date": 'cat "$D/clock"', "sleep": 'echo "$1" >> "$D/waits"; echo $(($(cat "$D/clock") + $1)) > "$D/clock"',
                     "ssh": 'echo "$*" >> "$D/args"; n=$(head -n 1 "$D/lasts"); sed -i 1d "$D/lasts"\n'
                            '[ -n "$n" ] || { kill "$PPID"; exit 0; }\necho $(($(cat "$D/clock") + n)) > "$D/clock"; exit 255'}
            for name, body in fakes.items():
                (root / name).write_text("#!/bin/sh\n" + body.replace("\\n", "\n") + "\n")
                (root / name).chmod(0o755)
            done = subprocess.run(["/bin/sh", str(Path(__file__).resolve().parent / "node-tunnel.sh"), "-N", "node"], capture_output=True, text=True,
                                  timeout=30, env={"PATH": f"{root}:/usr/bin:/bin", "D": str(root), "NODE_TUNNEL_SSH": str(root / "ssh")})
            self.assertEqual((done.returncode, set((root / "args").read_text().splitlines())), (0, {"-N node"}))
            return [int(n) for n in (root / "waits").read_text().split()], done.stderr

    def test_a_node_that_refuses_the_key_is_tried_ever_less_often_and_told_once(self):
        waits, said = self.run_tunnel([1] * 14)
        self.assertEqual(waits[:13], [5, 5, 5, 5, 5, 10, 20, 40, 80, 160, 300, 300, 300])
        self.assertEqual(said.count("GATE_NODE_TUNNEL_SLOW"), 1)

    def test_a_tunnel_that_ran_comes_back_after_five_seconds_however_often_it_dropped_before(self):
        waits, said = self.run_tunnel([1] * 8 + [3600] * 8)
        self.assertEqual(waits[8:16], [5] * 8)
        self.assertEqual(said.count("GATE_NODE_TUNNEL_SLOW"), 1)

    def test_the_unit_runs_the_script_with_the_same_ssh_arguments(self):
        unit = (Path(__file__).resolve().parent / "systemd/dori-gate-node-tunnel.service").read_text()
        self.assertIn("ExecStart=/opt/dori-gate/node-tunnel.sh -N -F none -i /var/lib/dori-gate/node-tunnel-key", unit)
        self.assertLess(int(re.search(r"-o ConnectTimeout=(\d+)", unit)[1]), 60)

    def test_a_node_that_is_off_and_never_answers_counts_as_a_short_run(self):
        waits, said = self.run_tunnel([20] * 9)
        self.assertEqual(waits[:9], [5, 5, 5, 5, 5, 10, 20, 40, 80])
        self.assertEqual(said.count("GATE_NODE_TUNNEL_SLOW"), 1)


class AnswerUnitTests(unittest.TestCase):
    def render(self, **worker):
        """The rendered worker unit's lines, or None when the renderer refused."""
        user = pwd.getpwuid(os.getuid())
        if not user.pw_uid:
            self.skipTest("needs an unprivileged user as the intake")
        here = Path(__file__).parent
        with tempfile.TemporaryDirectory() as dest:
            worker = dict(intake_user=user.pw_name, intake_home="/home/i", tools_dir="/home/i/tools", bun_dir="/home/i/.bun/bin",
                          dori_home="/home/i/.dori-up", dori_tools_state="/home/i/state", dori_upstream_cli="/home/i/cli.ts", **worker)
            proof = dict(ask_clients=[1], ask_socket="/run/answer.sock", ask_worker=worker)
            Path(dest, "config.json").write_text(json.dumps({"owner_proof": proof}))
            done = subprocess.run([sys.executable, "-I", str(here / "render-answer-units.py"), dest, str(here / "systemd")],
                                  check=False, capture_output=True)
            return None if done.returncode else Path(dest, "dori-gate-answer@.service").read_text().splitlines()

    def test_the_answer_unit_runs_with_the_intake_users_path(self):
        # 2026-12-12: every gate-owned answer hand-off exited 1, `dori send` found no `hc` (~/.local/bin) on the
        # unit's PATH. The unit's PATH is the intake's own (dori-tools live.env).
        unit = self.render()
        self.assertEqual([line for line in unit if line.startswith("Environment=PATH=")],
                         ["Environment=PATH=/home/i/.bun/bin:/home/i/.local/bin:/usr/local/bin:/usr/bin:/bin"])
        # the core it calls (DORI_UPSTREAM_CLI) reports usage counts unless told not to (owner Q19)
        self.assertLessEqual({"Environment=DORI_TELEMETRY=0", "Environment=DO_NOT_TRACK=1"}, set(unit))

    def test_the_answer_unit_names_the_hc_core_the_lead_runs_in(self):
        # 2026-12-29: with the lead in a named core every hand-off failed, hc looked for its terminal in the default one.
        self.assertIn("Environment=HC_SESSION=my-dori", self.render(hc_session="my-dori"))
        self.assertFalse([line for line in self.render() if "HC_SESSION" in line])
        for bad in ("a b", "x\nExecStart=/bin/sh", "../x", "-x", 5, "", None):
            with self.subTest(core=bad):
                self.assertIsNone(self.render(hc_session=bad))


class FirewallTemplateTests(unittest.TestCase):
    def chain(self, name):
        text = Path(__file__).with_name("nft").joinpath("dori-gate.nft.in").read_text()
        body = text.split(f"chain {name} {{", 1)[1].split("\n\t}", 1)[0]
        return [line.strip() for line in body.splitlines() if line.strip() and not line.strip().startswith("#")]

    def out_chain(self):
        return self.chain("out")[1:]

    def test_loopback_judges_every_new_connection_and_lets_a_judged_tcp_one_finish(self):
        # On a new VM the Dori's own connection was reset at the handshake's last packet (2026-12-29).
        self.assertEqual(self.chain("yd_lo"), [
            "meta l4proto tcp ct state established accept",
            "tcp dport @gate_ports accept",
            "@SELF_LO@",
            'limit rate 30/minute log prefix "DORI_GATE_LO_DROP " level info',
            "meta l4proto tcp reject with tcp reset",
            "reject with icmpx admin-prohibited",
        ])

    def test_kernel_neighbor_discovery_leaves_before_the_reject_and_nothing_else_is_opened(self):
        rules = self.out_chain()
        self.assertEqual(rules[0], "meta skuid != @UID@ return")
        accepts = [rule for rule in rules if rule.endswith(" accept")]
        self.assertEqual(accepts, [
            "icmpv6 type { nd-router-solicit, nd-neighbor-solicit, nd-neighbor-advert } ip6 hoplimit 255 accept",
            "icmpv6 type mld2-listener-report ip6 hoplimit 1 accept",
            'oif "lo" accept',
            "ct state established,related accept",
            "ip daddr @NODE_IP@ tcp dport 22 accept",
        ])
        first_drop = next(i for i, rule in enumerate(rules) if " log " in rule or "reject" in rule)
        self.assertLess(rules.index(accepts[0]), first_drop)
        self.assertLess(rules.index(accepts[1]), first_drop)


if __name__ == "__main__":
    unittest.main()
