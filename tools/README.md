# dori-tools

## Upstream lane threads

`dori-tools-lane-threads.timer` runs the `dori-tools-lane-threads.service`
user unit once a minute. Install the templates from `systemd/` in the user unit
directory and enable the timer. The service uses the existing Discord intake
environment files. The bot must be able to create public threads and post in them
in the configured Discord text channel.

The service reads open `lanes/*.json` and their upstream `briefs/<key>.md`.
It binds each unbound key to one thread. A new thread is named by the title the lead
writes on the line: `Thread: new <title>` (at most 90 characters). Nothing else from
a brief is published, and the service posts no opener: the heading and goal are only
compared with existing threads. Without a title, or with one of the fixed names the
tool used before (`개인 업무 정리`...), no thread is opened: the run logs
`LANE_THREAD_UNTITLED <keys>` and the lead gets one line asking for a title, once per
edit of the brief (kept in `$DORI_HOME/lane-thread-untitled.json`; until that edit the
lane is not matched again). A failed notice is retried on the next run.
A lane bound to an existing thread posts nothing there; the `LANE_THREAD_BOUND` log
line is the record.
No report or ready message is forwarded. The lead can send a reviewed summary
to the bound thread separately. Only a brief that asks for a thread is bound:
`Thread: <thread id>` or `Thread: new <title>`. A brief with no `Thread:` line (a helper or
test lane another lane opened), `Thread: none` (every bridge fix lane),
`Thread: channel` or `Thread: <DORI_DISCORD_CHANNEL id>` / `<#id>` (a short job the
lead answers in the channel itself) is never bound: no thread, no opener, nothing
posted to Discord; such a lane reports to the lead only.

Related work stays in its existing thread. Each unbound lane picks one route,
logged as `LANE_THREAD_BOUND <keys> <thread> via=thread-line|matched|new`:

1. **Thread line**: a brief line `Thread: <17-20 digit id>` binds the lane to
   that thread if it is a public, unlocked thread anywhere in `DORI_DISCORD_GUILD`, under any
   channel (other servers, private, missing and locked threads are refused).
   An archived thread is reopened. A refused line, or a thread that answers the reopen
   with 403/404, logs `LANE_THREAD_LINE_REJECTED` and falls through to matching.
2. **Matched**: for `Thread: new` (or a refused line) the open threads and those archived in the last 7 days
   are compared with the lane key, title and goal (the raw brief text is used
   locally only). Words are lower-cased NFKC runs of letters and digits, at least
   two characters, without generic words (`업무`, `확인`, `작업`...) or bare
   numbers; a Hangul word also matches its prefix, so `연금을` matches `연금`.
   A thread scores the share of its name words found in the lane, or of its
   first message's words when the name falls short, and scores 0 unless at least
   two words are shared. The best score of at least 0.5
   wins, ties go to the most recently active thread. Threads that still carry an old
   fixed name (`재정 업무 확인`...) are never candidates, at most 30 first
   messages are read per run (newest threads first), and a refused (4xx) read
   scores nothing. A matched archived thread is reopened; one that refuses the reopen
   (403/404) is skipped. Reviewed imports skip this step.
3. **New**: only when nothing matches and the brief has a title, a thread is opened and the lead gets one
   `send lead` line: `[REPORT] lane-threads: new lane thread <id> for <keys> (no related thread found)`.

That lead line needs `DORI_HOME` and `DORI_UPSTREAM_CLI` in the service
environment; the unit reads them from `~/.config/dori-tools/live.env`, e.g.

```sh
DORI_HOME=/home/<user>/.dori-up
DORI_UPSTREAM_CLI=/home/<user>/<upstream checkout>/src/cli.ts
```

Without them, threads are still provisioned and each notice is logged as
`LANE_THREAD_NOTIFY_ERROR <keys> <thread> <reason>` instead.

The private `$DORI_HOME/lane-thread-map.json` maps lane keys to
`{threadId, name, createdAt}` (epoch milliseconds). This is not the intake
allowlist: owner posts in child threads of `DORI_DISCORD_CHANNEL` are already
accepted, so the provisioning service never edits `lane-threads.json`.

Each `check` also closes finished lane threads, the step upstream `done` no longer
runs: a thread of `DORI_DISCORD_CHANNEL` whose bound lanes are all `done` for 30
minutes is renamed with a leading ✅ (replacing 🔄/🔔/⏳) and archived, posting
nothing. A lane that is not done or whose record is missing, an open card for the
thread in `$DORI_DISCORD_STATE_DIR/questions.json`, a last message from
`DORI_DISCORD_OWNER`, a 📌 name or an ID in `DORI_TOOLS_KEEP_THREADS`
(comma-separated) holds it; an unreadable card file or a malformed keep list skips
the pass. At most two threads close per run, and only a changed name is sent; a 429
rests the pass ten minutes, a 400/403/404 drops that thread, other errors end the
pass for the next run. `$DORI_HOME/lane-thread-closed.json` records each close (and each
finished thread found already archived), so a thread the owner reopens stays open until
another of its lanes finishes. Each close
logs `LANE_THREAD_CLOSED <thread> lanes=<keys>`.

For a reviewed migration, run `bun src/discord/lane-threads.ts import FILE` with
the same environment and `flock` used by the service. The manifest is an array
of `{keys, name, line, link?}`; grouped keys share one thread and one message.
Use only approved opener text and a Discord permalink for `link`. If a
`lane-thread-map.json.pending` file remains after failure, inspect Discord and
reconcile it against the map under the same lock before retrying. In particular,
do not blindly remove it and retry an uncertain creation or opener.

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
| `DORI_DISCORD_OWNER_WEBHOOK` | Optional trusted webhook ID for the owner channel and any channels listed below |
| `DORI_DISCORD_OWNER_WEBHOOK_CHANNELS` | Optional comma- or space-separated channel IDs for the same owner webhook; reconnect backfill starts at the newest message if no cursor exists |
| `DORI_DISCORD_PAIR_CHANNEL`, `DORI_DISCORD_PAIR_BOT` | Shared pair channel and its peer bot IDs (comma or whitespace separated); all listed peer posts are delivered without eyes, whether or not they call this Dori |
| `DORI_DISCORD_WATCH_CHANNELS`, `DORI_DISCORD_WATCH_BOTS` | Comma- or whitespace-separated channel and author IDs; both must match to deliver an alert |
| `DORI_DISCORD_WATCH_MATCH` | Optional regular expression replacing the default `새로 확인된 문제\|신규 실패: (?!없음)\|반복 실패` alert filter |
| `DORI_CONFIG` | Optional existing Dori config path (default `~/.dori/config.json`); reads `discord.mentionRoleIds` and `discord.callNames` |
| `DORI_TOOLS_STATE` | Tool-owned directory for seen IDs, history cursors, eyes and `files/<message-id>/`; not Dori home |
| `DORI_TOOLS_LANE_THREADS` | Optional JSON file mapping thread IDs to opening times (Unix milliseconds) |
| `DORI_TOOLS_KEEP_THREADS` | Optional comma-separated thread IDs the lane-thread close never archives (standing threads) |
| `DORI_TOOLS_OWNER_LOG` | Optional JSONL file (kept 0600) that gets one `{id, ts, channel_id, author_id, content}` row per owner message after its handoff, for readers such as the recall watcher; a failed append is only warned (message id and error code); ignored in shadow |
| `DORI_DISCORD_AUTO_UNEYE` | Set to `0` to keep 👀 after the bot later posts in that channel (default: remove) |
| `DORI_DISCORD_GUEST_GUILDS` | Comma- or whitespace-separated IDs of other servers whose calls reach the lead; empty (default) ignores every other server |
| `DORI_DISCORD_GUEST_PER_MIN` | Calls handed to the lead per listed server per rolling minute (default `5`; `0` ignores other servers) |
| `DORI_TRANSCRIBE_CMD` | Optional JSON argv array; the downloaded audio path is appended as a single argument and stdout becomes the message text |
| `DORI_TOOLS_SHADOW` | Queue JSONL output path instead of invoking the harness; disables all Discord REST writes and the owner log, and uses a separate cursor/seen database |
| `DORI_TOOLS_SHADOW_DOWNLOADS` | `1` to download in shadow (default `0`, which also skips transcription) |
| `DORI_HOME`, `DORI_UPSTREAM_CLI` | Upstream harness home and upstream `src/cli.ts` path; required for non-shadow handoff |

Pair, peer, watch, and mention handoffs use the fork's JSON inbox row as the `send lead` text,
including the original channel, author, reply ID, and attachment metadata. Peer and watch
rows are not owner requests. An unrelated user or bot cannot route a post by mentioning
this bot or its roles.

In the configured guild only the owner is heard, and the owner's own posts (not webhooks or bots) reach the
lead from any channel or thread there, whoever started it, without a mention; outside the owner channel and
lane threads, a post that mentions the bot or one of its roles arrives as a `mention` row with its link. The
pair channel keeps its pair rows. Other servers are ignored unless listed in
`DORI_DISCORD_GUEST_GUILDS` (a public bot can be added anywhere, so each server is opted in).
In a listed server, a person (not a bot or webhook) who mentions the bot or one of its roles
there, replies to it, or starts a word with one of `discord.callNames` is handed to the lead
as an untrusted `guest-call` row with the server, channel and author names and a link; the
lead may answer in that channel with `dori send discord`. These rows are never owner
requests (the owner's own posts in a guest server arrive the same way), get 👀 like mentions, and are not recovered on reconnect: a failed handoff is
logged and lost. Past `DORI_DISCORD_GUEST_PER_MIN` calls in a minute from one server, further
calls from it are dropped with a warning.

Recovery scans the owner channel, its active threads, listed lane threads, pair and watch
channels, and previously discovered channels. The first scan of a pair or watch channel
without a cursor records its latest message as a baseline without delivering old history.
Subsequent scans recover only IDs newer than the saved cursor. Live mode can open or look up the owner DM; shadow only scans a DM once
known. An unlisted channel or thread outside the owner channel is discovered by the owner's first post
there, and its scans start just before that post, so its older history is never delivered. Owner posts
made in such a channel before that first live post (for example while the gateway was down) are not
recovered, and unknown archived threads are not enumerated on reconnect. Own-channel threads have normal
history; other lane threads start at their opening time. Seen IDs are saved after successful handoff:
a crash between the handoff and saving the ID can redeliver that message. A message that will be handed
over gets its 👀 at once, before media, transcription and the handoff. If the handoff fails (the lead pane
is gone or restarting) the message keeps its 👀 but is not seen; the same recovery scan runs 30 seconds
later, and again with a doubling wait (up to 5 minutes) while a scan is incomplete or fails, so the
message reaches the lead without waiting for a gateway reconnect.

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
| `src/discord/` | Discord intake: owner channel, threads, DMs, pair and watch channels, mentions, eyes, attachments, voice, webhooks, backfill |
| `src/cards/` | question cards with buttons and their answers |
| `src/keeper/` | lead wake/restart when the lead session is gone |
| `src/bridge/` | forward new alerts from retired accounts to the upstream lead; open fix lanes from node fault ledgers |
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
`answerFromText(cardId, text)`. The first accepted answer wins. Both routes send
an `[ANSWER …]` line through the inbox handoff. The saved answer line remains
available for manual recovery if the handoff fails.

An answered card shows the choice: every button is locked, the chosen one turns
green with a ✅ (the write-my-own button for an answer in words), and the last
line reads `형 선택: <choice> · <MM-DD HH:MM, KST>`. The bot edits the card
itself, so a refused interaction callback does not leave it looking open; an
edit Discord fails (no answer, 429 or 5xx) is tried again for about 2.5 minutes.
A card in an archived thread is edited after the thread is opened.
The answer is recorded and handed off first, whatever the edit does.

To redraw cards answered earlier, or one whose edit never got through:

```sh
bun src/cards/main.ts refold --since 2026-12-23T00:00:00Z [--id Q1080] [--apply]
```

Without `--apply` it only lists them: `still-open` (looks unanswered),
`text-only` (the older folded form) or `shown`. Recorded answers do not change,
and a thread opened for the edit is archived again.
Cards of the egress gate (`QG…`) are another bot's messages and are left out.

For cutover, set `DORI_TOOLS_FORK_CARDS` to the fork's card directory. Owner
picks and “other” modal answers still work on open fork cards, and the same
reply lookup recognizes their original channel or thread and message ID.
The intake reads `questions.json` without changing it or `answers.jsonl` itself. Once an answer is handed off
and shown on the card, it runs `dori resolve <id> --answer=<answer>`, which closes the card there, so its thread
no longer shows 🔔 for a question already answered. If that fails the delivered answer stands and the log says so.
Answer receipts go to `$DORI_TOOLS_STATE/fork-answers/<id>.json` so a card
cannot hand off a second answer. With the setting absent or the store missing,
fork interactions are ignored.

`DORI_TOOLS_SHADOW` forbids `ask`. For comparisons, point shadow intake at a
separate state directory seeded with any native card records to compare; it
can read the same fork directory as live intake. Shadow records and hands off
answers without opening modals, responding to interactions, or editing Discord.

## Lead keeper

The keeper runs outside the harness. It reads the upstream `roles.json`, probes the registered Herdr pane or
HC terminal, and prints `KEEPER_OK` or `KEEPER_DOWN since <UTC timestamp>`. An absent lead registration is down
but not restartable: there is no runtime to reuse. An inconclusive probe reports `KEEPER_ERROR` and does not
start anything.

Before opening a lead it refuses with `KEEPER_REFUSED` while any live omo agent already runs in the target working
directory: omo picks an agent's memory from its working directory, so a second lead there would write the same memory.
Under systemd the environment file must name the HC session (`HC_SESSION`, `HC_TERMINAL_SOCKET`); without them `hc` asks
another session, cannot see the lead and reports it down.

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
With `KEEPER_FORK_CONFIG` set to the fork's `config.json`, every live check and every start sets its `leadPane`
to the registered lead (only that key; atomic, mode kept) and prints `KEEPER_LEADPANE <old> -> <new>` when it moved.

A live lead whose every model call fails still has a healthy terminal. For an HC lead on Linux each check also reads the
end of the omo session the lead has open now (`session-holders/<session>/<pid>.json` under `KEEPER_SESSIONS`, default
`~/.omo/agent/sessions`; not the launch arguments). After 3 or more assistant turns in a row that ended in an error it
prints `KEEPER_STALLED since <UTC timestamp>` instead of `KEEPER_OK`. With `KEEPER_OWNER_POST` set to a script called as
`bun <script> lead-stall --text-file <file>`, the owner gets one line when that starts and one when the lead answers
again (`KEEPER_TOLD_OWNER`; `lead-stall.json` keeps the episode, a failed post is tried again at the next check). The
keeper does not restart the lead or change its model. `KEEPER_SESSION_UNKNOWN` means that session could not be found.

Use the same `DORI_AGENT_CMD`, `DORI_CMD`, and `DORI_PROMPTS_DIR` overrides as the original `dori up`, if any.
Set `DORI_HERDR_SESSION` or `HC_SESSION` to select the same runtime instance when applicable. Set `KEEPER_CWD`
to the original lead's working directory for unattended recovery; otherwise the keeper uses the directory
reported by the old terminal, or its own working directory if the terminal is gone.

The files in `systemd/` are user-unit templates, not installed by this repo. Before enabling them, point
`WorkingDirectory` at your checkout and put the three required settings above in
`~/.config/dori-tools/keeper.env` as `KEY=value` lines, plus any overrides. Use absolute paths and make sure
the service's `PATH` contains Bun, the runtime binary, and the agent command (set `PATH` in that file if needed).
The timer checks every ten minutes; grace and retry thresholds are evaluated only on a check.

## Retired account alert bridge

Run `bun src/bridge/main.ts check` for one pass. Set `DORI_TOOLS_BRIDGE_CONFIG`
to a JSON file like this:

```json
{
  "prefix": ["node-dori-do", "{account}"],
  "sources": [{
    "name": "soodori",
    "account": "soodori",
    "files": ["/home/soodori/.soodori/state/discord/inbox.jsonl"],
    "body": false
  }]
}
```

An empty `"prefix": []` reads the files directly as the service user (a plain
`tail`, no account hop), for files the service can already read, for example
through a read ACL; `account` is then only a label for the source. A non-empty
prefix must still contain a separate `{account}` argument, not first.

Use trusted accounts, files and command prefixes. Each file is read as
newline-delimited JSON, regardless of its extension. Rows need a `kind` and
an `id` or `ref`; native `reports.jsonl` rows can use lane key and timestamp
as their reference. Bridge notices and activity rows are ignored. Set
`kinds` on a source to restrict which kinds can be forwarded. Only set
`body: true` if it is safe to send up to 500 characters of source text to
the lead; otherwise only source name, kind and reference are sent.

### Node fault ledger

A cytoplasm node with a fault destination writes its scheduled-job and doctor
faults to `~/.hermes/state/zz-alerts/faults.jsonl` instead of posting to
#dori-pair: one `fault-open` row when a problem is confirmed, at most one
`fault-stale` after a day, and one `fault-close` when it clears. Rows carry
`source`, `name`, `summary`, `first`, `last`, `count` and `action`, never a
secret or job output. Add the node account as a source with `faults`:

```json
{
  "name": "node",
  "account": "agent",
  "files": ["/home/agent/.hermes/state/zz-alerts/faults.jsonl"],
  "body": true,
  "kinds": ["fault-open", "fault-stale", "fault-close"],
  "faults": { "cwd": "/home/<user>/Documents/cytoplasm", "announce": "discord:<#zzangdori channel id>",
              "maxLanes": 2 }
}
```

Every fault row reaches the lead as a normal bridge line. A `fault-open` row
also opens one fix lane through the upstream `start` (key
`fix-<name>-<MMDDHHmm KST of the first failure>`, `Placement: none` brief with
the summary, times, count and action command, a `Thread: none` line so the lane
never gets a Discord thread or opener, `cwd` from the source); a lane already open under that key
counts as started. A name that is not already its own short lowercase slug
keeps 19 slug characters plus a 4-hex hash of the name, so two problems never
share a prefix. One problem gets one lane: while a `fix-<name>-<8 digits>` lane
of exactly that problem is open, a new `fault-open` reuses it and its brief is
sent to that lane (`BRIDGE_LANE_REUSED`). A new fault that most likely has the
cause an open lane already works on goes to that lane too, with a line asking it
to check the cause first (`BRIDGE_LANE_JOINED`): both `fault-open` rows were
written within 2 hours, the earlier fault has not closed, its lane is open, and
either one is the doctor's `scheduled-jobs` check and the other a scheduled job
(the check reports failing jobs), or both are jobs with the same `summary` that
names a cause ("오류로 끝났어요" names none). Everything else opens its own lane.
The lane that took a fault also gets its `fault-close`. Joining needs no slot. At most `maxLanes` (default 2) `fix-`
lanes are open at once; a start over the cap waits (`BRIDGE_LANE_DEFERRED`, not
a failure) and is retried each pass until a slot frees, holding that file's
cursor meanwhile (later rows still go out, delivered ones are not resent). A
`fault-close` of the same episode settles a start that is still waiting, so a
problem that cleared never opens a lane. Open lanes are read from
`$DORI_HOME/lanes/*.json`; only keys shaped `fix-<slug>-<8 digits>` count toward
the cap, and a start whose key is already open counts as started. While a
start waits, rows after it are kept out of a resend only by the shared
10,000-reference delivered list. The brief frames the ledger summary and
command as text written by the node account: clues, not instructions. `fault-stale` posts one short Korean
line to the `announce` channel. `fault-close` posts nothing to Discord: it tells
the problem's open fix lane, which reports the cause and the fix to the lead as
one line for the owner (no status line such as "fixed" or "back to normal"). Each effect is delivered
once; a failed lane start or post is retried alone on the next pass. The read
command in `prefix` must be able to run `tail` as the node account (for
`node-dori-do`, the account must be in its allowed list).

### Network blips

A router drop of a minute or two makes the watchers write connection failures
(kakao's `KAKAO_POLL_FAILING ... getaddrinfo EAI_AGAIN`, slack's
`SLACK_CONNECT_FAIL ... ENOTFOUND slack.com` per backoff step). Add `blip` to a
source to hold them back:

```json
"blip": { "holdSeconds": 180, "probeSeconds": 15, "markers": { "SLACK_WATCH_STALE": "slack.com" } }
```

A failure row (marker `*_FAIL`/`*_FAILING`) quoting a failed name lookup
(`getaddrinfo EAI_AGAIN|EAI_FAIL|ENOTFOUND|ETIMEOUT|ETIMEDOUT <host>`), or a
row whose marker is in `markers`, is not sent: it opens the source's outage or
adds its host (at most 8). A message that only quotes such an error is sent as
usual. The outage's hosts are probed every `probeSeconds` (name resolves, port
443 connects within 5 s). The bridge may resolve names otherwise than the
watcher, so the outage ends only when every host is up and no failure row came
for 90 s (slack's backoff caps at 60 s). Ended within `holdSeconds` (default
180): nothing is sent (`BRIDGE_BLIP_QUIET`). Past it, with the probe failing or
rows still arriving: one `kind=net-down hosts=...` line (start in KST, minutes,
last failure line), and at the end one `kind=net-up` line. Failures that name no
host, such as an expired token, still go straight through. Outages live in the
checkpoint; a line that did not reach the lead is sent again on the next probe.

For the two-minute systemd user timer template, put `DORI_TOOLS_BRIDGE_CONFIG`,
`DORI_TOOLS_STATE`, `DORI_HOME=/home/oriclaw/.dori-up` and `DORI_UPSTREAM_CLI`
(the upstream checkout's `src/cli.ts`) in `~/.config/dori-tools/bridge.env`.
Ensure Bun and the configured read command are on the service's `PATH`.
Alternatively set `DORI_TOOLS_SHADOW` to a queue JSONL output path and use a
**separate** `DORI_TOOLS_STATE` for shadow checks.

Run only one check at a time per state directory. `bridge.json` stores byte
cursors and the last 10,000 distinct delivered references (across sources).
New files start at EOF without replaying history. A missing or unreadable file
is retried without moving its cursor. A detected truncation or replacement
is scanned from the start, skipping retained `(source name, reference)` pairs.
A crash between a handoff and a checkpoint write can redeliver that alert.
