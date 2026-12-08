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

## Vault requests

```sh
bun src/vault/main.ts call vault-portal portal.fetch 'https://portal.example.invalid/status'
bun src/vault/main.ts card-text vault-portal portal.publish report-1
bun src/vault/main.ts call vault-portal portal.publish report-1 --card '<Discord Copy Message Link>'
```

For an outside write, the trusted lead generates the card body with `card-text`
and posts it verbatim with the configured card bot: one operation per card, no
edits. The description shows the request and its operands, so only use
non-secret arguments safe for Discord and CLI visibility. Before posting, make
sure the owner can identify the exact effect from the card; use immutable
references or verify any referenced content via the operation helper. Do not
let lanes substitute the description or the generated `vault:` line. The
installed checker, not this CLI, verifies the owner's reaction and consumes the
message link. Use the same account, name and arguments for `call`. If the result
is uncertain, confirm the outside effect before retrying with a fresh approval.

`call` forwards wrapper stdout and the exit code. A wrapper refusal remains exit
2 and appears on stderr as `VAULT_REFUSED <reason>`; raw subprocess diagnostics
are not echoed. With `DORI_TOOLS_SHADOW` set to a nonempty value, either subcommand
prints a JSON argv preview to stdout, redacts operands and proof, and spawns
nothing. A shadow preview is not a card body.
