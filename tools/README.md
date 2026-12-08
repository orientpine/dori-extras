# dori-tools

Tools that run beside the upstream Dori harness (sisyphuslabs/dori-superagent), outside it. Owner decision Q741
(2026-12-04): one tools repository for the 'bundle 3' features upstream does not have, so Dori itself stays upstream.

## Boundary with Dori (three touch points only)

1. **Into Dori**: a tool hands the lead a message with the upstream harness command
   `DORI_HOME=<home> bun <upstream>/src/cli.ts send lead --text <text> --from <source>`. That is upstream's own inbox
   (`src/inbox.ts` `QueuedMessage {at, from, text}` in `$DORI_HOME/inbox/<pane>.jsonl`): delivered now when the lead is
   idle, queued for the duty loop otherwise. Tools never write Dori's state files directly.
2. **Out of Dori**: Dori sends with its own `dori send`. Tools do not import Dori code and Dori does not import tools.
3. **Approval proof**: outside writes go through the vault wrapper and its card checker (`vault/`); tools never make
   or fake an owner proof.

## Shadow mode

`DORI_TOOLS_SHADOW=<file>` makes every handoff append the exact `QueuedMessage` line it would send to `<file>` instead
of calling the harness, and turns off every Discord write (no posts, no reactions). Used to compare against the
running fork receiver before a switch.

## Discord intake

Run `bun src/discord/main.ts run` beside the upstream harness. The listener uses the bot's
Gateway and REST API; enable the Message Content intent and give the bot access to read history
and add reactions in the channels it watches. Use one receiver per state directory.

| Environment variable | Purpose |
|---|---|
| `DORI_DISCORD_TOKEN` | Bot token (required in `run`; needed in `replay` only for REST metadata lookups) |
| `DORI_DISCORD_GUILD`, `DORI_DISCORD_CHANNEL`, `DORI_DISCORD_OWNER` | Configured guild, owner channel and owner user IDs |
| `DORI_DISCORD_OWNER_WEBHOOK` | Optional trusted webhook ID, accepted only in the owner channel |
| `DORI_TOOLS_STATE` | Tool-owned directory for seen IDs, history cursors, eyes and `files/<message-id>/`; not Dori home |
| `DORI_TOOLS_LANE_THREADS` | Optional JSON file mapping thread IDs to opening times (Unix milliseconds) |
| `DORI_DISCORD_AUTO_UNEYE` | Set to `0` to keep 👀 after the bot later posts in that channel (default: remove) |
| `DORI_TRANSCRIBE_CMD` | Optional JSON argv array; the downloaded audio path is appended as a single argument and stdout becomes the message text |
| `DORI_TOOLS_SHADOW` | Queue JSONL output path instead of invoking the harness; disables all Discord REST writes and uses a separate cursor/seen database |
| `DORI_TOOLS_SHADOW_DOWNLOADS` | `1` to download in shadow (default `0`, which also skips transcription) |
| `DORI_HOME`, `DORI_UPSTREAM_CLI` | Upstream harness home and upstream `src/cli.ts` path; required for non-shadow handoff |

Recovery scans the owner channel, its active threads, listed lane threads, and previously
discovered channels. Live mode can open or look up the owner DM; shadow only scans a DM once
known. An unlisted channel outside the owner channel is discovered when the owner mentions the
bot or one of its roles, or replies to the bot. Unknown archived threads and unknown external
mention channels are not enumerated on reconnect. Own-channel threads have normal history;
other lane threads start at their opening time. Seen IDs are saved after successful handoff:
a crash between the handoff and saving the ID can redeliver that message.

Run `DORI_TOOLS_SHADOW=/path/to/output.jsonl bun src/discord/main.ts replay fixture.jsonl` to
feed one REST message object per line through the same intake without opening a Gateway.
Use a fresh `DORI_TOOLS_STATE` to replay the same IDs again. The owner channel can be replayed
offline; other channels may need REST metadata to distinguish threads and DMs. Thread handoffs
use the parent as `ch` and the actual thread ID as `thread`. Transcription failures retain the
original text and any downloaded recording.

## Layout

| dir | what |
|---|---|
| `src/inbox/` | the handoff contract (text format, live and shadow writers) |
| `src/discord/` | owner-message intake from Discord: owner channel, its threads, DMs, mentions, open-lane threads, eyes, attachments, voice, owner webhook, backfill |
| `src/cards/` | question cards with buttons and their answers |
| `src/keeper/` | lead wake/restart when the lead session is gone |
| `src/vault/` | calling `vault-request` and wiring `check-card-discord` |
