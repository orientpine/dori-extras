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

## Layout

| dir | what |
|---|---|
| `src/inbox/` | the handoff contract (text format, live and shadow writers) |
| `src/discord/` | owner-message intake from Discord: owner channel, its threads, DMs, mentions, open-lane threads, eyes, attachments, voice, owner webhook, backfill |
| `src/cards/` | question cards with buttons and their answers |
| `src/keeper/` | lead wake/restart when the lead session is gone |
| `src/vault/` | calling `vault-request` and wiring `check-card-discord` |
