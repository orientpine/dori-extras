# Egress gate

Python 3.12 standard-library-only asyncio gate for an isolated Dori Linux user.
It binds only `127.0.0.1`; firewall installation and service installation are
separate tasks. Run as the dedicated, unprivileged gate user:

```sh
python3 -I gate.py --config /etc/dori-gate/config.json
```

Configure client/admin UIDs, owner IDs/emails, and the approval channel before use. The example config serves nobody:
put the Dori account's UID in `clients` and the administrator's in `admins`, or every caller is refused.
Only client UIDs may proxy APIs; only admin UIDs may use `/_admin/*`.
Both may read `/_gate/*`; client restores require an owner message.
Unknown socket UIDs are disconnected. Identity comes from the caller-side
socket entry in `/proc/net/tcp` and `/proc/net/tcp6`, not HTTP headers.

| Port | Function |
| --- | --- |
| 3128 | CONNECT only; configured names/ports, public DNS addresses only |
| 3129 | Google reverse API, journal, restores, OAuth admin, optional vault |
| 3130 | Discord `/api/v10/*`, owner guild/owner-only DMs |
| 3131 | Web window: `GET /fetch?url=`, `GET /search?q=` (optional, `listen.web`) |

The Discord Gateway uses the CONNECT port, not the Discord REST port. CONNECT
copies opaque TLS bytes in both directions; it does not decode WebSocket frames,
opcodes, or zlib streams. The listener requests JSON without compression. A
`DISCORD_LISTENER_CLOSED code=4001` can also be a locally chosen close code: check
the listener's handling of Gateway reconnect/invalid-session events before
attributing it to an upstream unknown opcode.

A tunnel's name rules (the fixed Discord/Google refusals, then `connect_allow`,
`"*"` included) also cover the name its first client bytes ask for. What the
gate demands depends on who vouches for the host, never on how the bytes look:

- **Every tunnel.** An opening that is a TLS record (content type 20-23,
  version 3) must be a ClientHello the gate reads whole. Its SNI, if present,
  must pass the rules. An alert or any other record in front of it is refused
  (`connect-sni-unreadable`). When the opening has an SNI, the server-aware
  handshake check below applies to named entries as well as `"*"`.
- **A name a `connect_allow` entry names** (exactly, or as `*.domain`). The
  owner chose this host, so it keeps the tunnel it had before `"*"`. The order
  stays the same: name check, public DNS, dial, then `200`. Bytes other than
  TLS pass opaque: any protocol, server-first ones, SSH, SMTP, or plain HTTP.
- **A name only `"*"` admits.** No owner choice vouches for this host, so the
  tunnel must speak TLS: it opens with a ClientHello whose SNI names a host the
  rules allow, and a retry ClientHello after a HelloRetryRequest must keep that name; a
  ClientHello with no SNI is refused (`connect-sni-required`), anything that is not
  a readable ClientHello at its first byte (`connect-sni-unreadable`). That includes plain
  HTTP, because a checked `Host` covers only the first request on a kept-alive
  connection. Other protocols, plain HTTP among them, need a named entry.
- **CONNECT to an address that only `"*"` admits.** This covers any numeric spelling, such as
  `162.159.128.233`, `0xa2.0x9f.0x80.0xe9` or `1572395042`. An address names no
  host, so the gate answers `200` and dials nothing until a ClientHello's SNI
  names a host. That name must pass the rules, and its public DNS answer must
  hold that very address. Otherwise the tunnel closes and nothing is dialed:
  - no SNI, or an address as the SNI: `connect-sni-required`
  - not TLS, an unreadable ClientHello, or nothing within 30 s: `connect-sni-unreadable`
  - a refused name: `connect-host-denied`
  - an address the name does not resolve to: `connect-sni-address-mismatch`

  The last rule stops pointing an allowed name at another host's address. An
  address written into `connect_allow` is a named entry, so it gets the rules
  above for named entries. A host behind DNS load balancing can answer with a
  rotating or regional set of addresses, so the one a client reached may be
  absent from the answer the gate resolves moments later; that CONNECT is then
  refused (`connect-sni-address-mismatch`) even though the name is allowed. A
  host the owner needs this way goes in `connect_allow` as a named entry, which
  dials the resolved address without the address-match step.

Two things stay out of reach, because the gate never decrypts the tunnel: a
Host header inside TLS that differs from the SNI (domain fronting, which the
major CDNs refuse), and Encrypted Client Hello, whose inner SNI is encrypted.

On a TLS tunnel with an SNI, the gate binds to the first ClientHello's checked
name and reads the server's first handshake message. It must be a readable
ServerHello; its random identifies a TLS 1.3 HelloRetryRequest (RFC 8446
section 4.1.3). After a normal ServerHello, the remaining client stream is
opaque. This includes TLS 1.2 ClientKeyExchange, real ChangeCipherSpec and
encrypted Finished; a client-side ChangeCipherSpec alone cannot distinguish
them from TLS 1.3's dummy ChangeCipherSpec.

Only after a HelloRetryRequest does the gate check a second ClientHello against
the bound SNI. A changed or missing name is refused (`connect-sni-changed`)
before any fragment of that hello is forwarded. Dummy `change_cipher_spec` and
in-flight 0-RTT `application_data` may pass between the two hellos, but cannot
split a hello. Once the retry hello passes, the remaining stream is opaque.
This covers named-entry TLS tunnels too; named non-TLS protocols remain opaque.
Encrypted content, including TLS 1.2 renegotiation, is not inspected.

The gate holds pipelined client bytes until the server's decision and reassembles
hellos across records, with a 64 KiB cap. An unreadable, truncated or non-ServerHello
first server message, server EOF before that message, or no complete ServerHello
within 30 seconds fails closed (`connect-sni-unreadable`). The server wait applies
even if the client sends nothing after its first hello. RFC 8446 asks the client
to repeat its SNI after a retry, but the gate enforces that rather than relying on it.
What a named host does with the bytes it is sent, a plain `Host` included,
rests on the owner's choice of that host, as it did before `"*"`.

Owner DM history is available through `POST /api/v10/users/@me/channels` with
the owner's `recipient_id`, then `GET /api/v10/channels/<id>/messages`. The gate
checks the DM recipients on history reads too; another person's DM is refused.

Google paths look like `/www.googleapis.com/calendar/v3/calendars/primary/events`.
The gate supplies Google authorization and strips caller credentials.
Writes inside the owner's own accounts need no owner command (owner Q850 pick 2, 2026-12-09: the Dori may
write on its own judgement and only what goes outside needs a card, retiring ledger key `writes-owner-command-only`). A write that cites no basis, or
one whose basis does not hold, is journaled with `owner_message: "owner-command-not-required"`; every write still
leaves its `changes.jsonl` row (uid, api, operation, path, resource id, status, time; never the body). Outbound
writes (mail to others, outside invites, new shares) still park on their approval card, and `limits.deletes_per_hour`
still applies. The web window and other reads that need a basis still require
`X-Dori-Owner-Message: channel_id/message_id`: an owner message in the owner guild, no older than 24 hours.
Successful proofs and channel/calendar checks are cached for at most ten minutes.

The owner's one voice webhook also counts as an owner message (owner 2026-10-31 20:18 KST Q425 "받기: 그 웹훅 하나만,
24시간 한도·바깥 쓰기 승인 카드 그대로, 형 sudo 한 줄"). With `owner_proof.owner_webhook_id` and
`owner_proof.owner_webhook_channel` both set, a message passes when its `webhook_id` and `author.id` both equal
that id and the proof's channel is that channel. A thread of the channel does not count. Another webhook, another
channel or a bot's post is refused with `owner-message-required`, and with either key empty only the owner's account
counts. Everything else about a proof stays: the 24 hours, the write limit per message (when configured), the outbound cards. Card
buttons and reactions are still the owner's account only. The id goes in the root-owned config and nowhere else.

The owner's tap on a question card (`dori ask`) counts as his message too (owner 2026-11-07 13:53 KST Q523 "응,
문지기도 버튼 답 받게 (추천)"): `X-Dori-Owner-Message: <card channel>/<card message>` passes when the gate holds its
own receipt of the owner's tap on that card (`card-receipts.jsonl` in the state directory: channel, message, question
id, the chosen option's text) and the message read at those coordinates is still this gate bot's own post (`GET
/users/@me` with the proof token; not a webhook). The card's text proves nothing: Discord could read a write the gate
checked differently, and a card forged before a fix stays forged, so only what the gate saw itself counts (review 6 of
#370). A card with no receipt, a receipt for other coordinates or another channel, a channel outside the owner guild,
or a card posted more than 24 hours ago (counted from the card's posting, the message id's time: a later edit moves
`edited_timestamp`, never the id) is refused with `owner-message-required`, and the Dori asks again. On a card
answer, the web window's first-fetch rule takes the URLs in the receipt's chosen answer only, never the question's.
The 24 hours, the write limit per message and the outbound cards stay as for a typed message.

An optional `owner_proof.kakao_relay` accepts an owner's KakaoTalk request handed over by one configured Discord bot.
Omit this object to keep the feature off. Set `bot_id` to that bot's user id, `owner_ids` to the owner's KakaoTalk
user ids, `watcher_user` to the account running `kakao-watch.ts`, and `socket` to its abstract socket name
(`dori-kakao-proof` by default). The example uses placeholders and must be filled locally.
The relay must be the owner's text verbatim and nothing else, plus one line `-# 카톡 근거 kakao:<chat_id>/<log_id>`
for each of its 1 to 5 distinct cited messages; the watcher answers `quoted:true` only when the rest of the post equals
those messages in order (quote marks, markdown escapes and whitespace aside), so the relaying bot's own words go in a
separate post and are never part of the basis. Use the relay post's own
`channel_id/message_id` as `X-Dori-Owner-Message`; the original owner-message and card-answer branches still run first.
The relay must be that bot's post, never a webhook, at the requested coordinates in the owner's guild. Its posting
time (from the message id) and every cited message must be within `owner_proof.max_age_hours` (24 by default).
Within 3 seconds total the gate checks each citation through the abstract Unix socket, first matching Linux
`SO_PEERCRED` UID to `watcher_user`, then requiring the echoed chat/log, an owner author in `owner_ids`, and `quoted:true`.
Only the watcher's process-local messages count: the writable inbox cannot supply proof, and after a watcher restart
only newly received messages can be cited. Missing settings, a different peer, malformed replies, stale records or any
failed citation refuse with `owner-message-required`. The oldest relay/citation time bounds the proof cache.
The basis link is the relay's Discord link; change records keep `owner_kakao: {"kakao":[{"chat","log","sent_at"}]}`,
including after an approval card, with no KakaoTalk text. Outbound mail, outside invites and shares still require cards.
A relay is a basis for writes only: the web window takes no URL from it (the bot writes the post around the quote).
The UID check proves the peer is `watcher_user`, not that it is the real watcher, so the watcher, its KakaoTalk login
and its code must live under an account the relay Dori's agent cannot use (`../discord-aoe/kakao-system/`). Set
`relay_user` to the relay Dori's own account: when it is missing, unknown or the same account as `watcher_user`, the
feature is off, because that agent could stop the watcher and answer in its place.

An optional `owner_proof.owner_call` accepts what the owner said on a phone call from or to his own number as his
command (owner 2026-12-04 09:06 KST "통할 때 내가 시키는 것도 디스코드에서 이렇게 시키는 것과 동등한 권한", "내 전화번호만", ledger
`call-owner-authority`). Omit it to keep it off. It is a list of relays, one per voice bot (the bot may move to
another Dori's account, owner 2026-12-04: add that Dori's relay, no code change): `bot_id` the
bot's user id, `channels` the channel ids its handoff posts go to (a thread of them does not count), and `kat_file` a
file only the gate user can read holding `KAT_API_KEY` and `OWNER_PHONE` lines in the voice bot's `kat.env` form
(`api_base`, `call_seconds` 900 and `grace_seconds` 120 are optional). A relay speaks for its own bot in its own
channels only. `group_id` is the KAT group (project) id the key is bound to, an integer (`GET /group` lists it);
KAT refuses a call lookup without it. A Dori's inbox row of the call (`owner_call`, `call_id`) is not proof by itself, since that Dori can
write it; the row's post link is what the gate checks. A post passes when it is that bot's own post (never a webhook) at the requested
coordinates, opens with `형 통화 지시: ` or `형 통화 지시 (전화로 알림): ` (so a `[시험]` post or a `형 통화 받아쓰기` post never
does) and ends with the one line the bot adds for a call with his number, `(형 번호 통화 <call id>)`. The bot and its phone bridge run under the relay Dori's
account, so nothing they write proves the number: the gate asks KAT itself (`GET /call-history/<call id>?groupId=<group_id>`, 5 seconds)
and needs that very call id back, `connection: STREAM` (the bridge's media stream), `callPhase` `AI_TALKING`, `TALKING` or
`ANSWERED` (a call that connected: one he never picked up is `MISSED`, `RINGING`, `REJECTED` and so on, and the legacy
`status` reads `ANSWERED` for every outbound call, so it is not used), and the other party (`fromNumber`
of an inbound call, `toNumber` of an outbound one) equal to `OWNER_PHONE`, a Korean mobile number. The post's time (its
message id) must lie between a minute before the call began and its end plus `grace_seconds` (a call not yet `ANSWERED` counts
as `call_seconds` long, an ended call without a duration as none), and so must its last edit (`edited_timestamp`, checked afresh on every write: a call handoff's proof is not cached;
the bot edits a handoff only to add the phone-reply mark while he talks, and a later edit could turn any post of
that call into an order), and within `owner_proof.max_age_hours`. Anything else, another number, a post without that last line or with a
second one, a KAT error or a missing setting, refuses with `owner-message-required`. Use the post's own `channel_id/message_id`
as `X-Dori-Owner-Message` (a Dori handed the link through the pair channel uses that link); the owner-message,
card-answer and KakaoTalk branches run first. Change records keep `owner_call: {"kat", "direction", "call_at"}`, also
after an approval card, never a phone number. Outbound mail, outside invites and shares still need their cards, and
the web window takes no URL from such a post. Only the number is proven, not the words: the post is the voice bot's
transcript, so the relay Dori's account can still word a post during a real call of his.

**Gate-posted phone handoffs** (design of 2026-12-09). The relay above
trusts a voice bot whose token and bridge sit in an account the lead can reach. With this feature the gate's own bot
posts the handoff, and only that post counts. It is **off by default** and needs three settings (the fourth, `lead_reachable_uids`, widens the check):

- `owner_proof.handoff_clients` (default `[]`): the UIDs that may call `POST /_gate/handoff` on the Discord loopback
  listener. Empty means every call is refused with `403 handoff-client-required`.
- `owner_proof.phone_handoff` (default absent): `on` (the switch, default `false`), `channel` (the handoff channel
  id), `kat_file`, `group_id` (and optional `api_base`, `call_seconds` 900, `grace_seconds` 120), exactly as in an
  `owner_call` relay, and `max_per_call` (10). It reuses `owner_proof.release_receipt_key` to sign receipts.
- `owner_proof.lead_uid`: the UID of the lead's own account. Missing, or not an integer, turns the feature off.
- `owner_proof.lead_reachable_uids` (default `[]`): every account the lead can `sudo` into (`sudo -n -l` of the
  lead's account).

A handoff client must be out of the lead's reach. The gate drops the whole `handoff_clients` list, logs
`GATE_HANDOFF_OFF overlap` (at start and on each call) and refuses every caller when any entry is
`lead_uid`, a UID in `lead_reachable_uids` or a UID the gate already serves for anything else:
`clients`, `admins`, `token_clients`, `ask_clients`, `receipt_clients` or `pick_clients`.
If `handoff_clients` or any of those lists is present but is not a list of integer UIDs (a single number, a name
such as `"dori-voice"`, `"1002"`, `true`, a nested list), the list is off too (`GATE_HANDOFF_OFF invalid`): a reach
the gate cannot read never lets a client through. The same holds when `lead_uid` is missing
(`GATE_HANDOFF_OFF lead-uid-missing`). **Upgrading:** earlier gates had one lead account built in. A host that uses
`handoff_clients` must add `owner_proof.lead_uid` before it installs this `gate.py`; until then every handoff is refused
with `403 handoff-client-required` and nothing else changes.

`POST /_gate/handoff` takes exactly `{"call_id": "<KAT call id>", "text": "<what he ordered>", "phone_mark": false}`
(16 KiB at most, room for 1500 Korean characters escaped as `\uXXXX`). `text` is one line of 1 to 1500 printable
characters with no `<`, `>`, `@`, backtick, backslash or link, and `call_id` is a KAT id that is not only dots. `phone_mark: true` adds the ` (전화로 알림)` head. The bridge's own flags prove nothing. The gate asks KAT itself
for the call, with the same checks as an `owner_call` relay (stream call, connected, the other party `OWNER_PHONE`),
and the request must arrive inside that call's window. It then posts
`형 통화 지시[ (전화로 알림)]: <text>\n(형 번호 통화 <call id>)` with its own bot (`allowed_mentions` none, no embeds)
to `phone_handoff.channel`, and never edits that post afterwards. Next it appends a row to `handoff-receipts.jsonl`
holding a signed receipt and returns `{"message_id": "…"}`. The receipt is
`{"app","call","call_at","channel","direction","guild","kind":"dori-gate/phone-handoff","mark","message","text_sha256","ts","v":1}`,
serialised as canonical JSON and signed with Ed25519, the same way as release-ask receipts, under a different
`kind`. It never carries a phone number. Errors:

- `403 handoff-client-required`.
- `503 handoff-unavailable`: the switch is off, there is no channel or receipt key, the channel is outside the owner
  guild, or signing failed. In the last case the post stands without a receipt and never counts.
- `400 invalid-handoff`.
- `403 handoff-call-unverified`: nothing was posted.
- `429 handoff-call-cap`: more than `max_per_call` posts for one call within `max_age_hours`.
- `502 handoff-not-confirmed`: Discord's answer was not the gate bot's post of that exact text.

A `receipt_clients` UID reads a receipt with `GET /_gate/handoff-receipt?message=<id>`, which returns
`{"receipt","signature"}` or `404 receipt-unknown`.

With `phone_handoff.on` true, `proof()` accepts a phone call basis only when all of these hold:

- the post is the gate bot's own (no webhook) in `phone_handoff.channel`;
- it is unedited (no `edited_timestamp`) and shaped exactly as the head, one line of text and the call line;
- exactly one receipt row names that channel and message within `max_age_hours`, and its signature verifies under the
  gate key;
- the receipt's call id, mark and `text_sha256` match the post, and its `guild` is `owner_guild`, its `app` the
  post's author and its `v` the integer 1.

The `owner_call` relay branch is skipped then, so no other bot's post counts, the lead's and the voice bot's
included. Change records keep the same `owner_call: {"kat", "direction", "call_at"}`. With the switch off (or
`phone_handoff` absent) nothing changes: the `owner_call` relay works as above and gate posts are not a basis.

Not in this change: the root install line. It comes later together with step ④ of the move, when the phone bridge
moves to a new `dori-phone` system account that is in no sudoers runas list of the lead. Root then installs this
`gate.py`, sets `lead_uid`, `lead_reachable_uids`, `phone_handoff` (with `on: true`) and `handoff_clients: [uid(dori-phone)]`,
and restarts the gate. Until then `handoff_clients` stays empty and the relay keeps working.

The receipt comes from the gate's own Discord gateway session with the proof token (`owner_proof.gateway_url`, default
`wss://gateway.discord.gg/?v=10&encoding=json`; Discord sends every session of a bot the same events), which records
each `INTERACTION_CREATE`: who tapped, which button, on which message in which channel. Only an `UPDATE_MESSAGE`
(type 7) interaction callback may fold a card into a button answer, and it passes only when that tap was the owner's
account pressing a button (a component interaction of button type; a modal submit or a select is no pick), on a
`q:<Q id>:<n>` pick button of this bot's question card, the question id is the card's and the folded answer is that
option's text exactly as written in the card Discord attached to the press (no unescaping; a later edit of the card
changes nothing). A card's text is read from its end: the last line is the footer and the answer the `→` line before
it, so lines in the question that read like an answer change nothing. The receipt is written only once Discord took
that callback (2xx). A repeated tap on a card that already reads exactly that answer passes and leaves no new receipt.
The gate waits up to `owner_proof.tap_wait_seconds` (2.5) for its copy of the tap. With its gateway session down, taps
fail (the owner sees Discord's interaction failure) and his typed messages keep working. `owner_proof.card_answers:
false` turns card answers off (no session, no card proof). `GATE_GATEWAY_READY` / `GATE_GATEWAY_DOWN <error>` log the
session. When Discord refuses it (a bad token) the gate says so once (`GATE_GATEWAY_REFUSED ...`, and `gateway_refused`
in `/_admin/status`) and tries again after 5 min, doubled up to 1 h, or within 30 s of a new `owner_proof.token_file`.

With `owner_proof.intake_picks: true`, **intake owns all card callbacks**: it ACKs directly at Discord's
interaction endpoint and edits the original via the webhook endpoint. Neither request uses the gate. A type-7
button-answer fold through the proxy is refused (`card-answer-forged`), even for an observed owner tap.
The gate independently
records the owner's numbered pick (`q:Q<n>:<i>`) or answer form (`m:Q<n>`, the form's `answer` text) from its
authenticated Gateway session, not from a local API. Only who answered is checked (lead decision 2026-12-09): the
owner, in the owner guild, on this app's own bot card (READY's bot/app ID, the dispatch application and the message
author agree). The option text is the receipt's answer only when it comes from Discord's *unedited* original card
snapshot and holds no outside link; otherwise the receipt keeps the pick number. A first decision is fsynced before
returning; dispatch replay cannot replace it. Receipt freshness is independent of the callback deadline. The
historical wake route is retired; `pick_clients` grants no access.

Cards from other bots count too: `owner_proof.card_bots` lists their user IDs (the lead's app). A message such a
bot (or the gate bot) posted as the response or follow-up to an interaction carries Discord's own
`interaction_metadata`; when its user is the owner, its type is a button press (3) or a form submit (5) and the
pressed message (`interacted_message_id`, for a form the triggering press's) is that bot's question card, open with
its pick buttons or folded into its answer, citing that message is the owner's basis. The bot cannot choose that
user. A dashboard todo button is no answer. dori-tools intake posts one such `형 답: <label>` follow-up per owner
answer. Only the press's first follow-up counts (the interaction token can post more for 15 minutes), and not once
the bot has edited it (`edited_timestamp`): its text is the bot's, only Discord's metadata is the owner's.

A read (the web window) citing an open question card of the gate bot is held until its gateway session records the
owner's answer, up to `owner_proof.card_wait_read_seconds` (120), instead of being refused at Discord's 3 s ACK. At
most 8 reads wait on one card and 64 in all; more are refused at once with `429 card-wait-busy`. Writes never wait:
they need no basis, so one citing an open card goes at once as `owner-command-not-required`. An open card of another card bot never gets a receipt in the gate, so citing it is refused at
once with `cite-answer-followup`: cite the owner's answer follow-up instead. A write that cites nothing, or a basis
that does not hold, carries no owner message, so its outbound cards neither share a thread nor merge into a batch
with other such cards.

For **gate-owned basis cards**, set `owner_proof.ask_clients` to the caller UIDs, `ask_app_id` to the gate-only
application ID, `ask_channels` to its allowed channel IDs and `ask_socket` to the absolute private socket path.
Start from `config.example.json` in the admin's private staging directory. For a nonempty `ask_clients`,
add `ask_worker` **inside `owner_proof`**. Substitute the existing unprivileged intake account (not root or
`dori-gate`) and the absolute paths from its working installation; the tools checkout must contain
`src/inbox/contract.ts` and the state directory must already exist and be writable by intake. For example:

```json
"ask_worker": {
  "intake_user": "intake",
  "intake_home": "/home/intake",
  "tools_dir": "/home/intake/dori-tools",
  "bun_dir": "/home/intake/.bun/bin",
  "dori_home": "/home/intake/.dori",
  "dori_upstream_cli": "/home/intake/upstream/src/cli.ts",
  "dori_tools_state": "/home/intake/dori-tools/state"
}
```

From the `egress-gate` directory, with the normal gate state files staged, run:

```sh
set -- --dori "$DORI" --admin "$ADMIN" --node-ip "$NODE_IP" --staging "$STAGING"
sudo sh install.sh "$@" --dry-run
sudo sh install.sh "$@"
sudo systemctl restart dori-gate.service  # reload config on an existing installation
systemctl is-active dori-gate-answer.socket
```

**When the lead runs in a named hc core** (`HC_SESSION` in its `dori.env`), add `"hc_session": "<that name>"` to
`ask_worker`. A systemd unit does not inherit it, and without it `hc` looks in the default core, finds no such
terminal and every answer ends `delivery: "failed"` (2026-12-29: 73 of 73 on one host; they reached the lead only by
another way, up to 98 s later). Leave it out for the default core.

The installer copies `gate-answer-handoff.mjs` beside `gate.py` (admin-owned, 0644), renders both units,
checks `ListenStream` against the staged `ask_socket`, and enables only the socket; each connection starts
one intake worker. Empty or absent `ask_clients` needs no worker configuration. To roll back, run
`sudo sh install.sh --rollback`: it disables and removes both answer units, keeping code and private state.

POST JSON to the Discord loopback listener `/_gate/ask` with exactly `channel_id`, `qid` (`QG` plus 1–9 digits,
no leading zero; intake's `Q` plus digits is reserved for ordinary cards),
`text` (1–300 plain characters) and `options` (1–5 plain strings, 100 characters each). Use a fresh QID:
the gate checks its ask files, all retained receipts and the intake worker's fork-answer store before posting.
There is no per-minute card limit (lead decision 2026-12-09); a QID still posts at most one card.
No client token or Discord body is accepted. Response: `{"message_id":"…"}`. Cite that message, not the question number.
The configured gate-only bot posts the card and handles its authenticated numbered click. The owner's press is the
answer whenever it arrives: inside Discord's 3 s window the card folds by interaction callback; a late press or a
lost callback (`GATE_ASK callback-lost <qid>`) folds by editing the card (`GATE_ASK fold-failed <qid>` if that fails
too), and the receipt and answer are recorded either way. A press counts while the card can still be cited,
`owner_proof.max_age_hours` (24) from its posting; a later one gets the private "card already closed" note when
Discord's window allows it and is neither recorded nor delivered.
A non-owner gets a private refusal. The socket worker runs as the intake UID, exclusively creates its fork-answer
file and invokes intake's `handoffFromEnv`; it cannot issue proof. The answered `ask-<qid>.json` records
`delivery: "ok"` on worker confirmation or `"failed"` when confirmation fails (`GATE_ASK delivery-failed <qid>`:
the press is recorded, only the hand-off failed). A `HELD` send (the upstream `send` exits 3: the answer may already
be in the lead's pane and must not be sent again) counts as `"ok"`. The worker unit's `PATH` is the intake's own
(`<bun_dir>:<intake_home>/.local/bin:/usr/local/bin:/usr/bin:/bin`), so `dori send` finds `hc`; it also sets
`DORI_TELEMETRY=0` and `DO_NOT_TRACK=1`, since the upstream core it calls reports usage counts otherwise (owner Q19). A receipt proves the pick,
not delivery. There is no automatic resend; check the private card, receipt and lead queue before manual
recovery, including if the gate stopped before writing a delivery result. Ordinary intake cards stay direct.

**Release-ask cards** (lead decision 2026-12-09, owner "답을 이렇게 반복하는건 하지마": no
visible Discord message may prove the press). Add `meanings` to the `/_gate/ask` body: one of `go`, `later`, `no`
per option, same order and count, options all different (anything else is `invalid-ask`; askers can never write
`[release-ask]` themselves, `[` is not plain). The title becomes `<@owner> **QG12** [release-ask] <text>`, the
meanings stay in the card record (`ask-<qid>.json`), off the card, and the fold keeps the marker
(`✅ **QG12** [release-ask] <text>\n→ **1. <option>**`). Nothing else is posted: no follow-up, no reply. The owner's
first press (the same rules as any gate card: owner, fresh, unedited, once) adds `release_ask: true`, `index`
(0-based option) and `meaning` to its card receipt; a non-owner press writes no receipt. A `text` naming `ROOT-RUN`
is refused with `400 root-run-needs-go-meaning` unless `meanings` holds a `go`: root.run accepts only a release-ask
receipt meaning go, so such a card without one could never be run. The card on Discord leaves the `ROOT-RUN path=… sha256=…`
part out (owner 2026-12-26); it stays in `ask-<qid>.json`, where the executor reads it. So the text must also say in plain
words what runs: without them, or with a malformed part, it is `400 root-run-needs-plain-words`.

**How a gate card ended** (owner Q1114, 2026-12-26). The press folds a card to ✅, which says only that the owner
answered. POST `{"qid","outcome","line"}` to `/_gate/ask-result` on the same listener (an `ask_clients` UID or root)
to show the rest on the card: `done` adds `실행 완료 · <line>`, `failed` turns ✅ into ❗ and adds `실행 실패 · <line>`
(both need the owner's go, or a plain card's answer; a later result replaces the earlier one, for a retry), and
`withdrawn` closes a card nobody pressed as `💤 … 답 없이 닫음 · <line>`, after which a press is not taken. `line` is 1–200
plain characters. The root-run executor reports its own runs; only root may report a `ROOT-RUN` card `done`. A lane that
ran the approved work itself reports it. The answer and its receipt never change. `409 ask-not-approved`,
`ask-already-answered` or `ask-busy`, `404 ask-unknown`; `502 ask-result-not-shown` means it is recorded but Discord
refused the edit, also after two more tries for a 429 or 5xx: send it again.

The release host reads it as a **signed receipt**, so it needs no connection to the gate: a UID in
`owner_proof.receipt_clients` calls `GET /_gate/ask-receipt?message=<card message id>` on the Discord loopback
listener and gets `{"receipt": "<canonical JSON>", "signature": "<base64>"}`, or `404 receipt-unknown` (no
release-ask receipt for that card in `max_age_hours`), `400 invalid-receipt-query`, `403 receipt-client-required`,
`503 release-receipt-unavailable` (no key, or openssl failed). The receipt is
`{"app","card","channel","guild","index","interaction","kind":"dori-gate/release-ask","meaning","presser","qid","ts","v":1}`
with sorted keys, no spaces, ASCII; the signature is Ed25519 over exactly those bytes by
`owner_proof.release_receipt_key` (a PEM private key only `dori-gate` reads; `/usr/bin/openssl`, or config `openssl`).
Make the key once and give the release host only the public half:

```sh
sudo -u dori-gate openssl genpkey -algorithm ed25519 -out /var/lib/dori-gate/release-receipt-key.pem
sudo -u dori-gate openssl pkey -in /var/lib/dori-gate/release-receipt-key.pem -pubout
```

Check a receipt anywhere with `openssl pkeyutl -verify -pubin -inkey pub.pem -rawin -in receipt -sigfile sig`.

When the message is cited, the gate still checks the card author, guild and posting age with its own credential.
REST readback of folded bot text alone **cannot** identify the owner and selected button. `GATE_GATEWAY_READY`
is not evidence a click arrived: look for `GATE_PICK recorded` and a private receipt at the exact coordinates.
If the gate misses the dispatch, intake still ACKs and records the answer; hold the write. Do not import intake
state. Native, typed and modal answers do not become numbered-pick proof. Existing verified receipts remain valid.
Without the intake profile, the older proxied fold policy above is unchanged.

Separately, under Q808 pick 1
the combined one-lead migration also adds the lead's UID (1001 on that host)
to **`clients`**, retaining the former secretary's (1005). Every process with UID 1001 gains the gate-level reads
(including Gmail and Calendar), allowed CONNECT and Discord proxy access previously available to lanes
by borrowing 1005. Writes retain their existing owner-basis, approval and rate-limit checks; Gmail send remains refused.
The main account runs other services: imposing 1005's account-wide nft confinement on 1001 would disrupt them.
Firewall rules are unchanged. These are equal **gate client rights**, not equal network isolation.

After cutover, run writes directly as the lead (no bearer token). Example for an authorized Calendar insert:

```sh
curl -q --noproxy '*' --fail-with-body -sS -H "X-Dori-Owner-Message: ${CHANNEL_ID:?}/${MESSAGE_ID:?}" -H 'Content-Type: application/json' --data-binary "@${EVENT_JSON:?}" 'http://127.0.0.1:3129/www.googleapis.com/calendar/v3/calendars/primary/events'
```

Use the owner message or verified card's own channel/message IDs, not the interaction ID.
For a **fresh one-lead migration from the pre-v4 baseline**, use `migrations/one-lead/root-gate-apply-v5.sh`
with `root-gate-rollback-v5.sh`. Its default dry run checks the payload pins in the same checkout. Apply requires
the matching payloads on merged local main; v5 checks the retired route returns 404, then runs the named gate
fixtures offline. It removes obsolete `pick_clients` from the migrated config and stores a distinct v5 backup.
The v4 installer/rollback are historical pinned payloads, not installers for this gate. For an already migrated
v4 host, use the separately pinned **gate-only** upgrade fragment in the keeper transaction, not this cold migration.

The observer identity check is required only in the intake profile. A mismatched READY grants no intake proof;
legacy tap observation does not require equal application and bot IDs. `GATE_PICK error` signals that the pick
could not be recorded (for example an unreadable receipt ledger); the observer keeps its session, and no new
proof is issued. Diagnose the ledger rather than trusting intake's fold.

Every other Discord write carrying a button answer (`-# <button word> ·` beside `→`: a message, an edit, a webhook, a
callback that posts) is refused `card-answer-forged`, since the node (cytoplasm's owner_origin) reads card text, not
the gate's receipts. So that check sees what Discord gets, every Discord write with a body is read strictly and goes
out as the gate rebuilt it: JSON (UTF-8, no repeated key, no NaN or Infinity) is re-serialized, and
`multipart/form-data` is taken only in the shape the Dori's clients send (one `payload_json`, no file name, typed
`application/json` or untyped, and `files[n]` each with a file name; each part carrying only `Content-Disposition` and
`Content-Type`) and rebuilt with a fresh boundary (WAFFLED, arXiv 2503.10846: a reader that checks one parse and
forwards the bytes is bypassed wherever parsers disagree). The parts are split at the boundary only: a file goes out
as its bytes whatever its type (a `.eml` file is `message/rfc822`), and only `payload_json` is read. Any other body
(form-encoded, other multipart fields, a structured or transfer-encoded `payload_json`, a second `payload_json`, a file
part without a name, JSON that does not parse, a close delimiter before the end, a padded delimiter, a preamble, a
folded or repeated part header) is refused before it is sent (`415 unsupported-body-encoding`).

A dashboard order is the other proof (owner 2026-10-21 23:23 KST "문지기가 대시보드 지시도
형 명령으로 인정"): `X-Dori-Owner-Order: <n>` (the dashboard order number, 1-999999999) when no
`X-Dori-Owner-Message` is sent; an owner message always wins. With `owner_order` set, the gate
asks the project-board dashboard on every write, never cached:
`GET <api_base>/api/orders/<n>` with `X-PB-Gate-Token: <token_file contents>` (`token_header`).
The answer must be a JSON object with `number` equal to the asked number, `via` `"owner-device"` (made in
the browser through `tailscale serve` on one of the owner's own devices, as the board decides from its
`owner_devices`; `tailnet` - a server or other device under the owner's login - and `local` are refused),
`device` the sending device's tailnet stable node id (and, when the gate config lists `owner_devices`,
one of them, case-insensitive; the servers share the owner's login, so the login alone cannot tell
them apart), `created_by` one of `owner_logins` (the owner's tailnet login, case-insensitive), `created_at` an ISO time with zone no older than
`max_age_hours` (24) and not in the future, `status` one of `open_statuses` (default `받음`, `넘김`,
`처리 중`; `끝` is refused) and `body_sha256` 64 hex characters.
Anything else, a non-2xx answer, no answer within `timeout_seconds` (5) or a missing setting is
`403 owner-order-required` before Google. An order has no write count limit, only the time window
(owner 2026-10-21 23:55 KST Q353 "횟수 제한 없애고 24시간 창만"; the owner-message write limit below does
not apply to orders either). Then the gate records the use on the dashboard
(`POST <api_base>/api/orders/<n>/use`, same header; the answer's `number` must match) and refuses
the write if that fails; the use is recorded when the proof is accepted, so a write the policy then
parks or refuses is still recorded. The order changes only the proof: outbound writes still park on the
approval card, and Gmail send stays refused. The dashboard keeps its gate token in the agent
account (0600); the owner's root apply copies it to `/etc/dori-gate/dashboard-orders-token`
(root:dori-gate 0640) and again whenever the dashboard makes a new one.

A todo the owner approved by its card is the third proof (owner 2026-11-03 06:09 KST Q2 "고친다: 카드 승인 할 일도
근거로 받음", after Q454/Q455: a todo approved by card goes at once, one the board took in without a card asks
first): `X-Dori-Owner-Todo: <todo id>` (the dashboard todo id, `pb-<12 hex>-<n>`) when neither
`X-Dori-Owner-Message` nor `X-Dori-Owner-Order` is sent. With `owner_todo` set, the gate asks the dashboard on
every write, never cached: `GET <api_base>/api/todos/<id>` with the same gate token header (`token_file`,
`token_header`). The answer must be a JSON object with `todo_id` equal to the asked id, `auto_applied` exactly
`false` (the board took it in through the owner's approval card, not by its own auto-apply switch), `card` with the
card's `channel_id` and `message_id` (digits), `status` one of `open_statuses` (default `열림`, `진행`; `완료` and
`보류` are refused) and `approved_at` an ISO time with zone, not in the future. There is no 24-hour window: the
todo is the owner's basis while it is open, and finishing, holding or deleting it ends that (owner 2026-11-03 10:53
KST "그래 열려있는동안 해"); `owner_todo.max_age_hours` is no longer read, so an installed config that still has it
keeps working. Then the gate checks the card on Discord itself, with the owner-proof bot token: the
channel is in the owner's guild, the owner's own account (`owner_id`, not a bot) reacted ✅ on that message and did
not react ⛔. Anything else, a non-2xx answer, no answer within `timeout_seconds` (5), a card the bot cannot read
or a missing setting is `403 owner-todo-required` before Google. The gate then records the use
(`POST <api_base>/api/todos/<id>/use`, same header; the answer's `todo_id` must match) and refuses the write if
that fails. Like an order, a todo has no write count limit, and it changes only the proof: outbound
writes still park on the approval card and Gmail send stays refused. The journal row keeps `owner_todo` (id, link,
`approved_at`, card link). The Dori's backlog puts the header in each card-approved todo lane's brief
(`references/scripts.md`, backlog feed). `owner_todo` usually shares `owner_order`'s `api_base` and token file.

A card is only for a write that reaches someone other than the owner (owner 2026-11-02 21:35 KST Q447
"바깥 사람에게 가는 것만: 메일·바깥 초대·바깥 공유", and 21:41 KST "파일 바꾸는 것도 승인 없이 구글 드라이브 다 승인 없이").
Writes inside the owner's account (spreadsheets, conversions, images by URL, any number of writes or deletes)
go straight and keep the journal, snapshots and restores. The two count limits below are off
unless the config sets `limits`. An owner-owned file already shared with named people, groups or a domain is
edited without a card (the owner made that share, 21:41 KST); a new share, a public (`anyone`) target, a shared
drive and a file that is not the owner's still need one.

| API | Direct writes | Approval card | Always refused |
| --- | --- | --- | --- |
| Calendar | Own/private events, calendars.create, owner ACL, ACL removal | External attendees, foreign organizer, public/non-owned calendar, external ACL | watch, quickAdd, import, move, calendar deletion/update, calendarList writes |
| Tasks | Tasklist create/update; task create/update/delete/move | Configured limits only | clear, tasklist deletion |
| Drive | Own/private files create/update/copy/trash, spreadsheets and conversions, comments/replies on own files, owner permission, permission removal | Public/shared/non-owned targets/parents, external permission, comments/replies with a mention (`+name`, `@name`, a mail address) or on a non-owned file | Permanent file deletion, emptyTrash, watch, shared-drive management |
| Docs | Create and owned/private batchUpdate, images and links by URL included | Public/non-owned documents | Other writes |
| Sheets | Create and writes on owned/private spreadsheets | Public/shared/non-owned spreadsheets, also as a `copyTo` destination | Non-API routes, `copyTo` without a valid destination |
| Forms (`forms.googleapis.com`) | GET `v1/forms/<id>` and POST `v1/forms/<id>:batchUpdate` (info, settings, item create, move, delete, update) on the owner's own form, also one open to responders; writes need owner proof and keep the whole form as a snapshot, no one-call restore | Never | Other people's, shared-drive and anyone-can-edit forms, also reads (`drive-not-owned`, `public-drive-target`); responses, `setPublishSettings`, watches, `forms.create` (`forms-route-not-allowed`). Responses stay shut because they are other people's data and no owner task needs them. The Drive scope is enough; no `forms.body` consent |
| Gmail | Reads | A plain-text mail through `POST /_gate/mail`, only with `mail_send` (see [Mail](#mail)) | Every write on the Gmail API routes, with `mail_send` on or off; send-capable scopes in the default grant |
| Contacts (`people.googleapis.com`) | GET `people:searchContacts`, `people:batchGet`, `people/<id>`, `people/me/connections`, `otherContacts`, `otherContacts:search` | Never | Every write, contact groups, directory, other paths (`403 contacts-read-only`) |
| Vault | Owner-initiated Markdown writes | Configured limits only | Delete API, traversal, hidden paths, symlinks |

Direct event writes force `sendUpdates=none` and disable legacy notifications.
Approved external invites use `sendUpdates=all`. Attachments remain refused.
Drive uploads support media and multipart; resumable sessions are refused because
their opaque upload URLs do not preserve the checked metadata endpoint.
Other unlisted endpoints are denied. Request bodies are capped at 25 MiB;
vault writes at 1 MiB. Chunked requests are decoded; trailers cannot alter headers.

## Mail

Off unless the config has `mail_send`; without it `POST /_gate/mail` answers `403 mail-send-off`. One rule holds either way: `/_gate/access-token`
no longer hands out a token of a grant whose only scope is `gmail.send` (`403 mail-grant-stays-in-gate`); check
`token_clients` jobs that use such a grant before upgrading.
With it, a `clients` UID may ask for one plain-text mail and the owner's ✅ on its card sends it:

```json
"mail_send": {"grant": "mail-send"},
"grants": {"mail-send": {"scopes": ["https://www.googleapis.com/auth/gmail.send"]}}
```

```sh
gatectl.py mail --to friend@example.net --subject '회의 시간' --text-file body.txt
```

- **What is asked.** `{"to", "cc", "bcc", "subject", "text"}` and nothing else: at most 20 addresses in all, a one-line
  subject and up to 100,000 characters of text. No attachments, HTML, display names or reply threading. Characters a card
  would not show (controls, direction changes, zero-width and blank letters) are refused with `400 invalid-mail`. Emoji and
  some scripts need a joiner (U+200C, U+200D) or a variation selector (U+FE00-FE0F): a selector, a joiner or both in that order may
  follow a visible character, never a longer run. An address may not hold `=?`; a subject may, and arrives as those very characters.
- **What the owner sees.** Every mail parks on a card, whoever it goes to. The first line counts all recipients; To, Cc,
  Bcc and the subject follow in full, then the text as written in a code block. Text that does not fit goes whole into the
  card's `mail.txt`, and the card says so.
- **What goes.** The gate writes the MIME itself from the parked fields, so what was shown is what goes. A caller's own
  MIME is never taken, and the Gmail send routes stay refused.
- **Once.** ✅ sends it one time. ⛔, a day without an answer (`💤 시간이 지나 취소됨`), a deleted card or an edited card
  never sends. When Gmail gives no clear answer, or the gate stopped while sending, the mail may have gone: it is not sent
  again and the card says to look in the sent mail folder.
- **Keys.** The send consent is a grant of its own (`gatectl.py auth-url --grant mail-send`). Until it is given, a mail is
  refused with `503 mail-not-ready` and no card is posted. Its token never leaves the
  gate: `/_gate/access-token` refuses that grant, and any grant for `gmail.send` alone, also for `token_clients` and
  after `mail_send` was removed. A mixed grant such as `jobs` may hold a send scope and is still minted, so do not give
  `token_clients` one on a host that relies on these cards.
- **The right listener.** `gatectl.py` sends nothing until the kernel says that the other end of its own connection is
  the gate's account (`--gate-user`, `dori-gate` by default): any account can open the port while the gate is down.
- **The card's bot.** `owner_proof.token_file` must hold a bot of the gate's own. With the Dori's bot, the Dori could
  reword a card while the owner reads it and put the text back before the gate checks it.

## Web window

Owner 2026-10-29 10:02 KST "그래 그럼 그렇게 한번 해보자" (stage 1 of the web window, for the gated Dori only).
The gate reads pages and searches for the Dori; the Dori itself still has no DNS and no web. Off unless
`listen.web` is set. Both calls are `GET` only and need the same owner proof as a write
(`X-Dori-Owner-Message`, `X-Dori-Owner-Order` or `X-Dori-Owner-Todo`); one owner message (or order, or todo) is
one task.

```sh
W=http://127.0.0.1:3131; O='X-Dori-Owner-Message: <channel id>/<message id>'
curl -sG -H "$O" --data-urlencode 'url=https://arxiv.org/abs/2503.18813' "$W/fetch"
curl -sG -H "$O" --data-urlencode 'q=prompt injection defenses' "$W/search"
```

- **Which URLs open.** Only a URL that is, character for character (fragment aside), one of:
  (a) a URL written in the owner message of the proof (an order has none); on the owner's card answer, a URL in the
      answer he chose, never one in the bot-written question;
  (b) a search result or page link the window returned earlier in the same task, or a redirect target;
  (c) an `https` URL without `?` on a host in `web.public_sites`.
  Anything else is `403 url-without-source` with `"message": "출처 없는 주소. 검색으로 찾아"`.
  Userinfo and ports other than the scheme's own are refused.
- **How it fetches.** The gate resolves the name, refuses if any address is not public
  (`web-private-address`), connects to that checked address (no second lookup), and sends a fixed
  `GET` with no body, cookie, authorization or caller header. Redirects are followed up to
  `max_redirects` (3), each hop resolved and checked again; one more is `502 too-many-redirects`.
  The body is read up to `max_bytes` (2 MiB) and cut there. HTML becomes text (scripts, styles, frames
  dropped, never run) plus its absolute links; text, JSON and XML pass as text; anything else is
  `415 unsupported-content-type`.
- **What it returns.** `text/plain`: the address, status and size, then the content between
  `[남의 글 시작 - ...]` and `[남의 글 끝]`, then the links the task may open next.
- **Search.** The query is refused before it leaves when it is empty or longer than `max_query_chars`
  (120), carries a key shape (`query-secret-shape`) or a mail address, phone, resident or account
  number shape (`query-personal-shape`). Without a provider in `web.search` the answer is then
  `503 search-off`, and the window still fetches. With one, a name, address or phone of the owner's
  contacts is `query-contact` (read through the gate's own Contacts grant, plus `owner_emails` and
  `owner_names`; `503 contacts-check-unavailable` when they cannot be read), and only then is the
  provider asked:
  - `"provider": "duckduckgo-html"` (owner 2026-10-29 14:12 KST Q377: no key, no cost, not an official
    API): the gate posts `q` to `https://html.duckduckgo.com/html/` (`kl` from `region`, default `wt-wt`)
    with its own User-Agent, the page itself as `Referer` (as its own form does; without it DuckDuckGo answers
    its bot check) and no cookie, reads the result titles, links and snippets, unwraps
    `duckduckgo.com/l/?uddg=` hops to the real address (that address becomes a rule (b) source; the
    hop itself never does) and drops ads. DuckDuckGo's bot check (an `anomaly` page, or 202/403/429)
    is `503 search-blocked`, logged as status `blocked`, and every search answers the same for
    `rest_seconds` (600) without asking DuckDuckGo again.
  - `"provider": "brave"` with `key_file` (readable by the gate user only): the Brave Search API;
    no key file is `503 search-off`. The key never leaves the gate.
- **Limits per task.** `max_opens_per_task` (40) fetches and `max_searches_per_task` (20) searches,
  then `429`. Tasks are kept in memory for 24 hours; a restart empties them (rule (b) starts over).
- **Log.** Every fetch hop and search appends `{ts, uid, kind, owner_message, host, status, bytes}` to
  `web.jsonl` (0600) and prints `GATE_WEB <kind> <host> <status> <bytes>`; never a path, query or
  content. Refusals go to `denials.jsonl` as `GET /fetch` or `GET /search` with the reason.

The firewall must let the Dori reach the new port: `install.sh` adds `listen.web` to `gate_ports`.

**omo's own tools through the window** (owner 2026-10-29 14:55 KST Q379 "다섯 도리 다 omo 웹 도구(검색·읽기)를
그대로 쓰되, 속은 창구(검문소)를 거치게"). `omo-web-window.js` is an omo extension that registers `web_search`
and `webfetch` under omo's own names; a user extension's tool replaces the builtin tool of the same name
(senpi `ExtensionRunner.getAllRegisteredTools`). Both call this window over plain loopback HTTP (never through
`HTTP(S)_PROXY`), with an optional `owner_message` argument (`<channel id>/<message id>`, or `order:<n>`; else
`DORI_OWNER_MESSAGE`) sent as the owner-proof header; without one nothing is sent. A refusal comes back to the
model as a tool error with the gate's reason and message. The extension also sets `PI_ANTHROPIC_WEB_SEARCH=0`
and `PI_OPENAI_WEB_SEARCH=0`: otherwise omo hands searches to the model company's server-side search, which
runs outside the gate. Enable it for one account with one file, `~/.omo/agent/extensions/dori-web-window.js`:

```js
export { default } from "file:///home/<account>/.dori/extras/skills/dori-mode/setups/egress-gate/omo-web-window.js";
```

Test: `bun test omo-web-window.test.js` (a loopback fake window; `DORI_WEB_WINDOW` points the extension at it).

## Approval and journal

Outbound changes and the 11th delete/hour or 31st write/owner message are parked,
returning `202` with a card link. The gate posts short Korean cards (kind, recipients, title,
✅/⛔ only; the reason, owner-message link and expiry stay in the pending record) and checks every
20 seconds. A sharing or comment card on a Drive file shows that file's name and the access asked for
(`내용: <file> 공유(보기)`; an unreadable name says so with the file id), so the card alone tells who gets what. Only the owner's non-bot reaction counts. Cancel wins over approve.
Cards expire after 24 hours. Missing/tampered cards never execute. A SHA-256
content check precedes reactions. Clients cannot edit/delete pending cards or
add/remove their reactions through the Discord port. On any message, a client may remove only its own reaction
(`@me`); removing another account's reaction, all reactions of an emoji or all reactions is
`403 reaction-removal-not-allowed`, so the owner's ⛔ on a dashboard todo card stays for the todo proof.

Each card lives in a thread, and its result is written on the card there. A request
written inside a thread under the approval channel keeps its card in that thread; one
written in the approval channel gets a thread on that message; anything else opens a new
thread in the approval channel (any thread failure falls back to the channel); a new thread is named
`🔔 🔐 <kind> · <what>` (🔔: a card in it waits on the owner). When the card joins a thread a Dori opened
first (`dori thread open --from` on the owner's message, or a Dori thread the request was written in), that
thread is renamed to the same shape with the Dori's title kept: `🔔 문의 답장` becomes
`🔔 🔐 문의 답장`, so the decision later marks it like any card thread (2026-11-04). A name
already in that shape (🔔, or a standing 📌, then `🔐`, `✉️` or `📬`) and a thread the owner opened himself keep their
name; a card thread showing another mark (`🔄 ✉️ Reply`) gets 🔔, since a card thread's 🔔 is its card writers' and the Dori
receiver leaves it to them (#467). The gate keeps each 🔔 it set in `state/thread-marks.json` and, when its last card
there is decided, gives that thread its end mark only while the name is still the one it set, so a 🔔 another
writer set or renamed stays theirs; a failed rename is logged (`GATE_CARD_THREAD_RENAME_FAILED`) and the card is posted anyway. The cards one owner message asks for
share one thread (owner Q474, 2026-11-03; one request had made eighteen Drive sharing threads in two
minutes): a card or a batch card whose owner message already has an undecided card or batch card in a
thread goes into that thread, in any order and also when they arrive at once. Choosing the thread until the
card is on record holds the approval lock, so neither another card nor the poller's decisions (which close
threads) run in between. A thread whose cards were all decided is not reused. A newer card
for the same work in the same thread (same API, operation and path; for creates, the same
title) replaces the older undecided card: it is marked `🔁 새 판으로 대체됨` and never runs.
Once the last card in a thread the gate opened (its name starts `🔐 ` after any leading mark) is decided,
the thread gets one leading mark, `✅` (executed, 2xx), `⛔` (cancelled), `💤` (a day with no answer) or `❗`
(failed), in place of any mark it had (also the older `✅ 완료 · `-style words, so a name never shows two),
and is archived; the
owner's own threads and threads with an open card keep their title. At start the gate also titles
open card threads whose cards were all decided earlier (owner 2026-10-19 "승인 결과를 스레드 제목에
반영하게 해줘").
Discord reopens an archived thread on any new message. When a message posted through the
Discord port goes into a thread that was archived under one of those end marks (or an older
`✅ 완료 · `-style title; the gate's own card threads and the node's request threads use the same marks), the gate archives it again
right after the post. A decided thread someone else reopened, or one without a status title,
stays as it is. So does a decided thread that holds a live card: a message newer than the
thread's last title change that carries both ✅ and ⛔ reactions (a newer card for the same work
can land in a thread already titled decided). If the thread's history cannot be read, the gate
leaves it open rather than hide a card.
A card the owner already reacted to is left to the poller.

Pending requests are private JSON files in `pending/`. Execution is marked
durably before sending: an interrupted, uncertain write is never automatically
replayed after restart. Confirm its real upstream state before resubmitting.
An approved write is replayed with its original query string. The poller keeps running when
one check fails: a failure it does not expect is logged as `GATE_APPROVAL_CHECK_FAILED <type>`
(never the error text). On 2026-10-25 a Drive share with a query string ended the poller with
an unlogged TypeError, and no card ran after it until a restart.
`GET /_gate/pending` lists IDs, reasons, links, owner messages, ages, and `status` (`merged` with its `batch`
for a card waiting on a batch). A Drive card parked only by the owner-message limit (gates before 2026-11-23
parked them; such cards can still wait after an upgrade) also shows `item`: the batch item that write is, ready
to copy onto a batch list so the card merges.

Past the owner-message write limit (owner 2026-11-23 "낱개로 쏟아지는거 다 수정해야해": a 76-file upload sent write by
write posted about 40 cards, the same file again on each retry, and every file under a parked folder failed):

- A write the limit alone holds that is one of the batch kinds below (folder create, multipart upload, move) gets
  no card: `403 {"error": "owner-message-write-limit", "next": "POST /_gate/batch", "item": {...}}`, `item` being
  that write as a batch list item. The whole job goes on one batch card, where folders made in the job are named by
  `ref`, which single cards cannot do. A write whose item a batch list would refuse (a name holding `://`, a name
  the list does not take, a Drive id not the owner's, a move's source folder included) is not sent there: it waits
  on a card like any other write below.
- Any other write the limit alone holds gets a card, one at a time per owner message: while that card waits,
  another such write is `403 {"error": "owner-message-limit-card-waiting", "card": "<link>", "id": "<id>"}`
  (wait for the decision or a new owner message); a newer version of the same work still replaces the card, in the
  place that card waits (the approval channel itself when its thread could not be made), and the same write sent
  again (the same body and the same `Content-Type` and `Accept` the card replays) gets the waiting card's own
  `202` answer, no second card; a write differing only in those headers is a newer version and replaces the card. A vault restore is the same write only with the
  same content: restoring another revision of the note is a newer version and replaces the card. A note write is
  the same work only for the same note path: another note waits on the card and replaces nothing.
- A write with any other reason (sharing, outside attendees, not owned) still gets its own card as before.

### Batch approval

Owner 2026-10-30 10:56 KST Q390 "묶음 승인 만들기: 정리 목록 전체를 카드 하나로 보여 주고 ✅ 한 번이면 그 목록만 실행,
지금 29장도 거기 합침". A cleanup with more in-account Drive writes than the owner-message limit goes on one card.
Since Q447 (2026-11-02) that limit is off unless `limits.writes_per_owner_message` is set, so with the default
config no in-account write is parked and a batch is not needed; it stays for a config that sets the limit:

```
POST /_gate/batch                      (google port, X-Dori-Owner-Message: <channel>/<message>)
{"title": "도리집 정리", "items": [
  {"kind": "folder", "ref": "f1", "name": "도리", "parent": "<folder id>"},
  {"kind": "folder", "name": "2026-10", "parent_ref": "f1"},
  {"kind": "upload", "name": "a.md", "parent_ref": "f1", "size": 5, "sha256": "<hex of the bytes>"},
  {"kind": "move", "file": "<file id>", "from": "<folder id>", "to_ref": "f1"}]}
-> 202 {"status": "pending_approval", "batch": "<sha256>", "card": "<link>", "merged": <n>}
```

Only these three kinds exist. A folder made in the batch is named by its `ref`; a later item points at it
with `parent_ref`/`to_ref`. The whole list is refused (`403 batch-refused` with `reasons`) when an item
deletes or trashes (`batch-delete`), shares or comments (`batch-sharing`), invites (`batch-calendar`) or mails
(`batch-mail`), holds a URL (`batch-external-url`), points at a ref the list does not make
(`batch-parent-not-listed`), or names an existing file or folder that is not the owner's own, is in a shared
drive or is public (`batch-not-owned`); any other kind or field is `batch-kind-not-allowed`/`batch-invalid`.

The card goes where any card goes (the card-thread rules above). Its first line is
`묶음 승인 · 형 계정 안 쓰기 · 지우기 없음`, then the counts per kind and the upload total, the folder tree
(each existing folder with the new top folders under it), the number of merged waiting cards, and the owner
message. The batch id is the SHA-256 of the owner message, title and items; the same list again returns the
same card.

After the owner's ✅ a write carrying `X-Dori-Batch: <batch>` (no owner-message header needed) runs for 24
hours when it is exactly one open listed item: a folder create (`POST /drive/v3/files`, name, folder
mimeType, one parent), a multipart upload (`uploadType=multipart`, name, one parent, the same size and
SHA-256), or a move (`PATCH /drive/v3/files/<id>?addParents=<to>&removeParents=<from>`, empty body). It
skips only the owner-message write limit; any other reason (not owned, public, spreadsheet) is
`batch-write-needs-card`. Other writes are `batch-item-not-listed`, a second run of a done (or uncertain)
item `batch-item-used`, a wrong id `batch-unknown`, before ✅ or after ⛔/expiry `batch-not-approved`, after
the day `batch-expired`. A listed write the service refused (non-2xx) can be sent again; a folder create or
upload whose answer never came is never sent again. A move is different, because sending it twice changes
nothing: when its answer does not come, the gate reads the file's parents back (`root` is resolved to the
real My Drive id). If the file sits under the new parent and not the old one, the write is journaled as 200
with `"verified": "read-back-moved"`, the item is done, and the caller gets 200. If it is still under the
old parent, the item goes back to open and the caller gets 502 `{"error": "upstream-unavailable",
"moved": false}`, so it can send the move again. Otherwise the item is uncertain (`"moved": null`). An
uncertain move can be sent again. The gate checks its parents first, and if the move already landed it
answers 200 with `"alreadyMoved": true` without writing. The journal line is
`GATE_MOVE_READBACK moved|not-moved|unclear|already-moved <file id>`.

Google writes wait up to `google_write_timeout_seconds` (default 300) for Google's answer. On 2026-11-01
Drive folder moves took 14-28 s, and many took longer than the old fixed 30 s. The gate gave up on them as
`upstream-unavailable` while Google was still working, so 42 PARA moves went uncertain. Each write is journaled as usual with `approved_by` (the batch card) and
`batch`. `GET /_gate/batch/<batch>` shows the status, each item's state and the ids of folders made so far.
Writes without the header are judged exactly as before.

Undecided cards the owner-message limit parked for the same owner message that are on the list are merged
when the batch is posted: the card gets `🔗 묶음 카드로 합침 → <batch card>` on top and stops answering its own
reactions. When the batch card is decided they close with it: ✅ runs each once under the batch
(`✅ 실행됨`), ⛔ or expiry closes them unrun, and their threads follow the thread rules. Cards with any other
reason and cards not on the list stay as they are. If the batch card goes missing or is edited, its merged
cards go back to waiting on their own.

For the Dori, only when the config sets the write limit: "한 형 글에서 형 드라이브 안 쓰기(폴더 만들기·올리기·옮기기)가 30건을 넘을 것 같으면 하나씩 카드를 만들지 말고
목록 전체를 POST /_gate/batch로 한 번 내고, 형 ✅ 뒤 각 쓰기에 X-Dori-Batch 머리를 붙인다. 쓰기가 owner-message-write-limit로 거절되면
그 응답의 item을 목록에 넣고 남은 작업 전체를 한 목록으로 낸다(하나씩 다시 보내지 않는다)."

A denial `client-gone` is a caller found gone while its answer was being written; `request-failed` is a request that failed.
Changes/denials are in `changes.jsonl`/`denials.jsonl` (0600), snapshots in
`snapshots/` (0700 directory, 0600 files). Each Google write carries its original
owner-message link, pre-change snapshot where applicable, and approval-card link
when approved. A write on a dashboard order has the order link as `owner_message` and
`owner_order` `{id, url, body_sha256, created_at, device}` (`url` is `owner_order.link` with `{id}`
filled in, else the API address), next to the written resource's title, so each change can be
matched with the order's text. A write on a card-approved todo has the todo link as `owner_message` and
`owner_todo` `{id, url, approved_at, card}` (`card` the approval card's Discord link). Logs exclude request bodies, authorization and query credentials;
snapshots and parked bodies are confidential state, not diagnostic logs.
New-resource creation has no previous state, so its snapshot is null.

```sh
python3 -I gatectl.py status
python3 -I gatectl.py auth-url
python3 -I gatectl.py auth-finish 'http://localhost/?code=...&state=...'
python3 -I gatectl.py tokeninfo
python3 -I gatectl.py changes --since 24h
python3 -I gatectl.py restore CHANGE_ID
python3 -I gatectl.py restore CHANGE_ID --owner-message CHANNEL_ID/MESSAGE_ID
```

OAuth uses installed-app `client_secret.json` in the state directory, PKCE S256,
offline consent, and `http://localhost`. Keep it and `owner-bot-token` at 0600.
Refresh tokens are stored in `google-token.json` (0600), access tokens in memory.
`auth-finish` rejects sending Gmail scopes and every scope outside the config.
Contacts lookup needs `contacts.readonly` and `contacts.other.readonly` in `google_scopes`;
after adding them, run `auth-url` again and have the owner consent once (the old token keeps
working until then, and contacts reads return Google's 403 until it is replaced).
Do not put credentials in config, command-line logs, or environment dumps.

`GET /_gate/changes?since=24h` also accepts an ISO timestamp.
`POST /_gate/restore/ID` reinserts deleted events/tasks, restores event/task
updates, reverses Drive trash and metadata/parent changes, or restores vault
content. Restores are writes, checked and journaled, and may themselves need a
card. Docs uses version history (409). Drive binary contents, ACL/permission
edits, and comment edits cannot be restored by this metadata journal.

## Optional vault

Add `"vault": {"dir": "/private/vault-clone", "remote": "git@host:repo.git",
"ssh_key": "/private/vault-key", "allowed_prefix": "Notes"}`.
The gate operates only its dedicated clone, pulls with rebase, commits and pushes
with that SSH key. Git operations have a 120-second timeout; push failure fetches
and resets the gate's clone to its upstream. Never point this at a human checkout.
`GET /_vault/note?path=Notes/example.md` reads;
`PUT` writes UTF-8 Markdown with owner proof. Without vault config: 503.

## Journal reading

The gate posts no daily summary (owner Q740, 2026-12-04, removed with `summary.py` and `dori-gate-summary.timer`).
The journal keeps every write, refused request and waiting card; the Dori reads it from `GET /_gate/changes` and
`GET /_gate/pending`.

## One gate holds the keys: forward mode and named grants

When the Dori host and the machine that keeps the owner's keys are different, run this same gate on
both and keep every Google (and vault) credential, every approval card and the journal on one of them
("the node gate"). Without the keys below in the config nothing changes.

**Forward mode** (the keyless gate, on the Dori host). Add
`"google_forward": {"unix": "/run/dori-gate-node/gate.sock"}` (`timeout` defaults to 360 s, longer than the
node gate's Google write wait). The Google port then
checks only the caller uid (`clients`) and passes the request (path, query, body,
`X-Dori-Owner-Message`; never `Authorization`) unchanged to the node gate, which does the owner proof,
the direct-or-card decision, the card, the write and the journal. The CONNECT allow list and the Discord
port stay local and unchanged. It parks nothing and runs no approval poller. `/_admin/status` answers
`mode: forward`; every other admin path answers `409 keys-on-node`. A node gate out of reach is
`502 node-gate-unavailable`, never a direct Google call. It refuses to start (`GATE_FORWARD_REFUSED
<reason>`, exit 3) while its state still holds `*-token.json` or `client_secret.json`, an open card in
`pending/`, or the config still has `vault`, `grants` or `token_clients`: move those first.

The socket comes from `systemd/dori-gate-node-tunnel.service` (`node-tunnel.sh`, copied to `/opt/dori-gate/`, runs
`ssh -N -L <socket>:127.0.0.1:3129` and, when it keeps ending at once, tries it less often, at least every 5 min; as
the gate user, its own key `/var/lib/dori-gate/node-tunnel-key` and a pinned `node-known-hosts`; the
socket is 0600) plus the drop-in `systemd/dori-gate.service.d/forward.conf`. On the node, a relay account
with one authorized_keys line that allows only this forward:
`restrict,port-forwarding,permitopen="127.0.0.1:3129",command="/usr/bin/false",from="<dori host>" <key>`.
The node gate sees the relay account's uid, so its `clients` is `[<relay uid>]`.

**Node gate.** A listener whose port is `null` stays off (`"listen": {"connect": null, "google": 3129,
"discord": null}` until the Dori itself lives there). Named grants hold other refresh tokens for local
jobs that cannot carry an owner message (scheduled reminders, Drive publishing):

```json
"grants": {"jobs": {"scopes": ["openid", "https://www.googleapis.com/auth/calendar", "..."],
                    "token_file": "jobs-token.json"}},
"token_clients": [1002]
```

`GET /_gate/access-token?grant=jobs` from a `token_clients` uid returns
`{"access_token", "expires_in", "scope"}` (never a refresh token) and appends
`{ts, uid, grant}` to `tokens.jsonl`; everyone else gets `403 token-client-required`, a grant not yet
consented `503 google-auth-required`, and the reverse API's own grant is never minted
(`400 grant-required`). When Google refuses a grant's refresh token (the approval was taken back) the answer is
`503 google-approval-refused` with what to do, the gate says it once (`GATE_GOOGLE_REFUSED ...`) and asks Google again
after 5 min, doubled up to 1 h, or at once after a new consent. A named grant may hold send-capable scopes (the jobs it serves send approved
mail themselves); the reverse API's grant still may not. Consent per grant:
`gatectl.py auth-url --grant jobs`, then `gatectl.py auth-finish --grant jobs '<redirect>'`.
`gatectl.py status` lists `grants` with presence and scopes only.

**Workspace MCP trial.** From 2027-02-01 Google wants AI agents on Gmail, Drive and Calendar through the
Workspace MCP servers (`https://<product>mcp.googleapis.com/mcp/v1`), which accept only an OAuth client marked
**Use this client for an AI-powered agent**. The switch is `workspace_mcp`; while it is absent the MCP hosts
stay `403 google-host-denied`. On the gate that holds the keys:

```json
"grants": {"mcp": {"scopes": ["https://www.googleapis.com/auth/gmail.readonly",
                             "https://www.googleapis.com/auth/calendar.calendarlist.readonly",
                             "https://www.googleapis.com/auth/calendar.events.readonly",
                             "https://www.googleapis.com/auth/calendar.events.freebusy",
                             "https://www.googleapis.com/auth/drive.readonly"],
                  "client_secret": "mcp-client_secret.json"}},
"workspace_mcp": {"grant": "mcp"}
```

`mcp-client_secret.json` (0600 in the state directory) is the agent client's download (a Desktop app client:
the consent redirect is `http://localhost`); a grant without `client_secret` keeps `client_secret.json`.
Consent with `gatectl.py auth-url --grant mcp` and `auth-finish --grant mcp '<redirect>'`. Then a client posts one
JSON-RPC message to `/gmailmcp.googleapis.com/mcp/v1` (likewise `calendarmcp`, `drivemcp`) on the Google port:
`initialize`, `ping`, `tools/list` and `notifications/*` pass, and `tools/call` passes only for the read tools
in `MCP_READS` (search, get and list tools; Drive file reads). Send, reply, forward, drafts, labels, trash,
event writes, sharing and every other tool are `403 mcp-tool-not-allowed`; other methods
`403 mcp-method-not-allowed`, batches or non-JSON-RPC bodies `400 mcp-body-invalid`, and any other route or
method (`GET` streams, `/mcp/v1self`) `405 mcp-route-not-allowed`, all before Google. Writes keep going through
the reverse API and the owner's card. The gate swaps in the grant's token, passes `Mcp-Session-Id` and
`Mcp-Protocol-Version`, and appends `{ts, uid, host, method, tool, status}` (never arguments or results) to
`mcp.jsonl`, the daily call count to hold against Google's usage tier. The MCP grant is never minted as a raw
token (`403 mcp-grant-stays-in-gate`), since that would skip the tool check. Smoke test from a client uid:

```sh
curl -s http://127.0.0.1:3129/gmailmcp.googleapis.com/mcp/v1 -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
curl -s http://127.0.0.1:3129/gmailmcp.googleapis.com/mcp/v1 -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"send_message"}}'  # mcp-tool-not-allowed
```

## Tests

```sh
python3 -I -m unittest discover -s . -p test_gate.py -v
python3 -I -m py_compile gate.py gatectl.py test_gate.py
```

Tests use ephemeral loopback fake Google/Discord upstreams and temporary private
state. Trusted test injection points: `upstreams` (host to base URL),
`web.dial` (checked public address to a loopback plain-HTTP `[host, port]`), `web.search.endpoint`,
`discord_api_base`, `tokeninfo_url`, `proc_tcp_paths`, installed-client `token_uri`,
and ephemeral listener ports (`0`). Never make config writable by the client UID.

Python's isolated mode removes the current directory from the import search
path, so `python3 -I -m unittest test_gate.py -v` fails to import the test module.
Discovery explicitly adds its start directory while retaining isolated mode.
