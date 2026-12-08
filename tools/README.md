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

## Question cards

With `DORI_TOOLS_STATE` and `DORI_DISCORD_TOKEN` set, run:

```sh
bun src/cards/main.ts ask --channel 123 --question "Which plan?" \
  --option "Plan A" --option "Plan B" --recommended 2
```

Use the Discord channel or thread ID. Cards support one to nine numbered options;
`--recommended` is one-based and defaults to the first option. `ask` prints the
card ID and message link and saves the record under `$DORI_TOOLS_STATE/cards/`.

Run one Discord intake per state directory. Intake passes interactions to
`handleInteraction`; it accepts only the configured owner's choice on the posted
message. For text replies, intake must verify the author is the owner, use
`findCardIdByMessage(channel, repliedToMessageId)`, then call
`answerFromText(cardId, text)`. The first accepted answer wins; replies in text
close the local record without editing Discord. Both routes send an `[ANSWER …]`
line through the inbox handoff. The saved answer line remains available for
manual recovery if the handoff fails.

`DORI_TOOLS_SHADOW` forbids `ask`. For comparisons, point shadow intake at a
separate state directory seeded with the card records to compare; it records
and hands off answers without responding to or editing any Discord message.
