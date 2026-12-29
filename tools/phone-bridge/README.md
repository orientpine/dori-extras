# phone-bridge

The KAT phone bridge: one node process (`bot.mjs`) that answers and places calls on the 070 line through KAT media
streams (`phone.mjs`, echo canceller `aec.mjs`), carries the audio to the voice server over `relay.mjs`, and reads the
owner thread on Discord for the lead's replies.

## Who posts what

- An order 형 confirmed on a call from his own number goes only to the egress gate: `POST /_gate/handoff` on the gate's
  Discord loopback listener (`VC_GATE_HANDOFF_URL`, default `http://127.0.0.1:3130/_gate/handoff`) with exactly
  `{call_id, text, phone_mark}`. The gate asks KAT about the call itself and posts `형 통화 지시…` with its own bot
  (design OKDORI-HANDOFF-AUTHORITY option A). `handoff.mjs` cleans the text to the gate's rule first.
- A refused order is never posted another way. The call hears the fixed failure line (the voice server's own, on any
  not-ok handoff result) and the owner thread gets one display-only `phone_handoff_refused` note. Hanging up adds nothing,
  even before the gate answers: a read-back he confirmed is settled as the order arrives, so it is not posted again as
  unconfirmed.
- Everything else (dictation, a question, an unconfirmed read-back, another number's message, a review note, late-reply
  and relay-result notices) goes through the phone-poster spool (`VC_PHONE_POST_SPOOL`, `src/phone-poster`), whose poster
  prefixes `INFO_PREFIX`. With no answer from the poster the note stays unposted.
- This bot never sends or edits a Discord message. Its token reads the owner thread (lead replies, `status`, his
  "전화로 알려 줘" replies, which mark an order in `VC_PHONE_MARKED` because gate posts are never edited).
- The bot it logs in as gives no authority by itself (since 2026-12-10 it is the lead's bot, which also posts the
  poster's notes). A lead reply is a post by a bot in `VC_LEAD_REPLY_BOTS` that replies to one of this bridge's handoff
  posts, is not one itself and starts with neither `INFO_PREFIX` nor an order prefix (`isLeadReplyPost`); only the
  gate's (`VC_GATE_BOT_ID`) order post lets a lead reply ring him (`phoneAskedOrder`).
- A fake call is a test: it never reaches Discord.
- One stream per call id (`stream-guard.mjs`): a second signed connection for a call already on the line is refused (409).
  A failed WebSocket handshake frees the id when its socket closes; a call id that had a session stays refused for 10
  minutes, longer than a signature stays valid, so a replayed header set cannot open a second session.

- A voice server that does not answer is tried every 2 s for a minute, then less often, at least once a minute
  (`reconnect.mjs`; each try is one SSH login on its host). `server_closed` logs `retry_ms`. A call in progress keeps its
  own 2 s retries.

## Running

`run-bot.sh` loads `dvc.env` (see `dvc.env.example`), the Discord env file (`DVC_BOT_ENV`) and the stream token
(`DVC_STREAM_TOKEN_FILE`), then starts `bot.mjs`; `relay.mjs` runs as its own unit. With `VC_PHONE=1` and no `VC_GATE_BOT_ID` it logs
`phone_gate_bot_unset` at start, since a lead reply to a gate order could never ring him then. Install with
`npm ci --omit=dev` from `package-lock.json`.

As `dori-phone` (the move out of the OkDori account): code, `node` and `node_modules` root-owned under
`/opt/dori-phone/<commit>`, system units `dori-phone-bridge.service` and `dori-phone-relay.service` with
`User=dori-phone`, secrets and state in `/var/lib/dori-phone` (0600), what the lead reads (`bot.log`, the route
inbox, relay notes, recordings) in a read-only shared directory and what the lead writes (`call-know.md`, say-once, a
ring-once request, `rec-left`) in another, which the bridge writes too (it removes a say-once or ring-once file once used
and counts `rec-left` down). Both folders reach the other account through an ACL, and a 0600 file masks an ACL: the bridge
creates what the lead reads 0640 (folders 0750), and a file the lead leaves for the bridge must be 0640 (`rec-left` 0660). The bridge opens those files without
following a symlink and takes a small regular file only (`lead-file.mjs`), so a link to its own secrets or a FIFO is refused.
The lead's account may restart the two units and nothing else, so every code change here is a root install.

## Tests

`bun test test/phone-bridge-handoff.test.mjs` (routing and the gate client against a fake gate) and
`test/phone-poster.test.mjs` (the spool kinds), `test/phone-bridge-reconnect.test.mjs` (the retry pace) and `test/phone-bridge-lead-file.test.mjs` (what it takes from the lead's folder).
