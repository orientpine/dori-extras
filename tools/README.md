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

## Lead keeper

The keeper runs outside the harness. It reads the upstream `roles.json`, probes the registered Herdr pane or
HC terminal, and prints `KEEPER_OK` or `KEEPER_DOWN since <UTC timestamp>`. An absent lead registration is down
but not restartable: there is no runtime to reuse. An inconclusive probe reports `KEEPER_ERROR` and does not
start anything.

Run from this checkout:

```sh
DORI_HOME=/path/to/dori-home \
DORI_UPSTREAM_CLI=/path/to/upstream/src/cli.ts \
DORI_TOOLS_STATE=/path/to/keeper-state \
bun src/keeper/main.ts check --dry-run
```

Omit `--dry-run` for live checks. Either that flag or a nonempty `DORI_TOOLS_SHADOW` makes the keeper probe and
print its plan without writing state, opening a terminal, or registering a role. Use a dedicated
`DORI_TOOLS_STATE` directory for each Dori home; don't run manual live checks concurrently with the timer.

The grace period starts at the first observed down check (`KEEPER_GRACE_MIN`, default 2). Attempts are spaced by
`KEEPER_RETRY_MIN` (default 10) and capped at `KEEPER_MAX` (default 3) per outage, including failed attempts.
The keeper persists this budget in `keeper.json` across checks. It prints `KEEPER_STARTED <ref>` after upstream
`role lead <ref>` succeeds, and `KEEPER_GAVE_UP` once if the lead is still down when the budget runs out.
An observed live lead clears the outage. The keeper opens only the lead, not the duty or loop sessions.

Use the same `DORI_AGENT_CMD`, `DORI_CMD`, and `DORI_PROMPTS_DIR` overrides as the original `dori up`, if any.
Set `DORI_HERDR_SESSION` or `HC_SESSION` to select the same runtime instance when applicable. Set `KEEPER_CWD`
to the original lead's working directory for unattended recovery; otherwise the keeper uses the directory
reported by the old terminal, or its own working directory if the terminal is gone.

The files in `systemd/` are user-unit templates, not installed by this repo. Before enabling them, point
`WorkingDirectory` at your checkout and put the three required settings above in
`~/.config/dori-tools/keeper.env` as `KEY=value` lines, plus any overrides. Use absolute paths and make sure
the service's `PATH` contains Bun, the runtime binary, and the agent command (set `PATH` in that file if needed).
The timer checks every ten minutes; grace and retry thresholds are evaluated only on a check.
