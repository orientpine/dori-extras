# Vault requests

The lead calls one operation as a non-root vault account:

```sh
sudo -n -u vault-portal -- /usr/local/bin/vault-request portal.fetch 'https://portal.example.invalid/status'
sudo -n -u vault-portal -- /usr/local/bin/vault-request portal.publish report-1 --card '<proof>'
```

The wrapper selects `/etc/dori-vault/<vault-account>.json` using its effective
UID, never an account or config path provided by the caller. `requests` maps
names to `read` or `write-outside` operations. Each has an absolute executable
and fixed argv. `{0}`, `{1}`, etc. are whole-argument slots; each requires its
own positional `args` entry with a regex (full match, even without `^`/`$`)
and a maximum character length. Empty, nonprintable and option-like arguments
are refused even if they match the regex. There is no shell expansion.

For `write-outside`, the last two CLI words must be `--card <proof>`. The
configured absolute `card_checker` command gets one JSON object on stdin with
`account`, `caller_uid`, `name`, validated `args`, and `proof`. Only exit 0
authorizes execution. Its output is always discarded and its time is limited
to 10 seconds. The wrapper does not post or approve cards. Use a proof
reference safe for command-line visibility and sudo logging, not a credential.

## Discord approval for outside writes

Generate the machine-readable line from the same positional arguments that
will be passed to the wrapper:

```sh
/usr/local/libexec/dori-vault/check-card-discord --line vault-portal portal.publish report-1
```

Have the configured card bot post the line verbatim (not in a quote or code
block), with a human-readable description of the exact recipient, content
or other effects the owner is approving. End the card with
`✅ 실행 · ⛔ 취소` (run / cancel). The line is `vault: <account> <name> <hash>`.
The hash is lowercase SHA-256 of the UTF-8 JSON array of argument strings,
in order, without separator whitespace or ASCII escaping. Post one operation
per card and never edit the card. The card producer is trusted to make the
description agree with the arguments: a hash does not let the owner spot a
misleading description. Its posting path must not let lanes replace the
description independently of the operation. Helpers must use immutable
arguments or verify the contents of any objects those arguments reference.

The lead passes the Discord **Copy Message Link** URL as `--card`, in the
form `https://discord.com/channels/<guild>/<channel>/<message>` with no query
or fragment. The checker confirms the channel and guild, allowed channel,
card author, exact line and a maximum age of 24 hours. Only the owner's
non-bot ✅ counts. Normal and Super reactions both count; the owner's ⛔
wins in either form. It refuses edited cards, ambiguous
cards, unavailable checks and errors, and has a 7-second wall-clock deadline.
It checks current Discord state; a reaction changed after the check cannot
recall a write. `caller_uid` is still audited by the wrapper, but the card
authorizes the account, name and arguments, not a caller UID. Keep sudo
access restricted to the intended lead.

Before returning success, the checker locks and appends the message ID and
SHA-256 of the full card line to the replay ledger, and syncs it to disk.
The proof is single-use even if the downstream helper fails or the result
is uncertain. Confirm the outside effect before retrying with a fresh card.
Keep one persistent ledger per vault account shared by every invocation;
do not truncate, replace or restore it from a stale copy while proofs could
still be valid.

The wrapper captures combined stdout/stderr (at most 1 MiB and 30 seconds)
and filters it before writing to stdout. A request may set its own `timeout`
(whole seconds, 1 to 3600) for helpers that legitimately run longer, such as
an upload; any other value is a `config` refusal, and requests without it keep
the 30-second bound. `redact_from` lists absolute paths
to regular, non-symlink env files. Use one `KEY=value` per line (optional
`export`, whole-line comments, and literal single/double quotes supported;
no variable expansion, escapes, inline comments, or multiline values).
Values are matched as literal bytes, along with common bearer, GitHub, Slack,
API-key and JWT shapes. Files must be readable and valid before a request can
run; drain running requests before rotating them. Direct operands referring
to a listed secret (including path aliases, `@path`, `file://` and `key=path`
forms) are refused.

Refusals print a single reason on stderr and exit 2: `unknown`, `argument`,
`config`, `secret`, `card`, `execution`, or `audit`. Otherwise the wrapper
returns the helper's exit status. It appends one JSON line per call to
`/var/log/dori-vault/<vault-account>/requests.jsonl` with UTC time, caller UID
(sudo's `SUDO_UID`, or the vault UID for direct calls), allow-listed name
(`-` if not resolved), and exit status. It never logs arguments or proof.
Failure to open a private audit file prevents execution. An append failure
suppresses the response but cannot undo a side effect already made by a helper.
On SIGINT, SIGTERM or SIGHUP the wrapper stops the active helper or checker
group, records `outcome: "interrupted"`, and exits with `128 + signal`.
A checker timeout stops its process group and refuses the request.

## Installation notes (for the host administrator)

- Provision a dedicated vault account. Keep credential directories and files
  accessible only to that account and root (e.g. modes `0700` and `0600`).
- Install `vault-request` at `/usr/local/bin/vault-request` as `root:root`
  mode `0755`. Provision `/etc/dori-vault` as `root:root` mode `0755` and the
  account JSON as `root:root` mode `0644`. Configure only audited helpers and
  checkers kept in root-controlled paths. The example operation helpers are
  placeholders and are not shipped by this setup.
- Create `/var/log/dori-vault` and its `<vault-account>` subdirectory as
  `root:root` mode `0755`. Pre-create `requests.jsonl` owned by the vault account
  with mode `0600`. Use the same ownership and mode when rotating it.
- Validate the sudoers drop-in with `visudo`. Substitute the two account names
  in this single-rule template. Remove any broader sudo rules that give
  the lead access to the vault UID or root; adding this rule alone does not
  narrow an existing `NOPASSWD: ALL`.

```sudoers
<lead-account> ALL=(<vault-account>) NOPASSWD: NOSETENV: /usr/local/bin/vault-request
```

For the Discord checker, run these lines as root from `setups/vault-request`,
after provisioning the vault account and wrapper as above:

```sh
account=vault-portal
group=$(id -gn "$account")
state=/var/lib/dori-vault/$account
install -d -o root -g root -m 0755 /usr/local/libexec/dori-vault /var/lib/dori-vault
install -o root -g root -m 0755 check-card-discord /usr/local/libexec/dori-vault/
install -d -o root -g "$group" -m 0750 "$state"
for file in discord.env discord-replay.log; do
    # Do not reset an existing ledger when reinstalling.
    if [ ! -e "$state/$file" ]; then
        install -o "$account" -g "$group" -m 0600 /dev/null "$state/$file"
    fi
done
```

Use a private group for the vault account. Populate `discord.env` through
your secret-provisioning process (one `DISCORD_BOT_TOKEN=value` assignment,
comments and literal quotes allowed; do not source the file). Give the
reader bot access to view the channel and read its message history, including
message content; it needs no posting permissions for this checker. Set
`card_checker` and the `discord_card` section in the root-owned account
JSON as in `config.example.json` and replace the sample IDs. The reader
bot token need not be the card bot token. Keep secret files on `redact_from`
and never make the config, executables, credential or ledger paths writable
by the lead or lanes.

**Trust boundary:** The wrapper runs reviewed operation-specific helpers; it
does not sandbox them. Do not allow general-purpose executables, interpreters,
user-controlled code/config, file readers, or pass-through HTTP clients. A
helper must enforce endpoint and redirect policy, avoid unapproved side
effects, and never return secrets, including transformed or fragmented
credentials. The wrapper's output filter and direct-path check are backstops,
not substitutes for that review.

## KakaoTalk (dori-kakao)

The KakaoTalk session stays in the watcher account `dori-kakao`; the lead reaches it only through this wrapper,
with exactly the commands OkDori's `sudo -u dori-kakao /opt/dori-kakao/bin/kakao` line reaches and no count limits:

| kakao (OkDori) | request | basis |
|---|---|---|
| `chat list --all` | `kakao.rooms` (120 s; an `ask_rooms` chat's last message is blanked) | none |
| `message list <chat> -n N` | `kakao.read` / `kakao.read-asked` (120 s) | none / owner card for a room in `ask_rooms` |
| `member list <chat>` | `kakao.members` / `kakao.members-asked` | none / owner card for a room in `ask_rooms` |
| `message mark-read <chat> <log>` | `kakao.mark-read` / `kakao.mark-read-asked` | none / owner card for a room in `ask_rooms` |
| `whoami` | `kakao.whoami` | none |
| `message send` | `kakao.reply <alias> <sha256>` | owner card, owner reply, or `kakao:<chat>/<log>` name-call |
| `message upload-tar` | `kakao.send-file <alias> <sha256>.<ext> <name>` (600 s; sent as `<name>`, same extension) | owner card, owner reply, or name-call |
| `chat leave` | `kakao.leave <alias>` | owner card |

Sends and leaves name a room by alias from the root-owned allow-list `/etc/dori-kakao/reply-rooms.json`
(`rooms` alias -> chat id and class `standing|confirm`, `confirm_authors`, `ask_rooms`); empty, every send is
refused. A name-call is a message in that same room at most 30 minutes old that the watcher's proof socket
(`SO_PEERCRED` = `dori-kakao`) reports with `mentions_self`; each one is spent once. An owner reply
(`reply:<message id>`) is the owner's ok-type Discord reply, at most 30 minutes old, to the lead bot's unedited
confirm posted before it in the confirm channel (`owner_reply` in `dori-kakao.json`), itself at most 30 minutes
old. The confirm's first line is `<alias> 에 이렇게 보낼게: <summary>` and its last line is the body's full
sha256 as inline code (a sent file's confirm also has a `파일: <name>` line); the lead writes that text, so the owner approves the lead's summary while the hash binds
the exact body. The reply is read under one 8-second deadline; the reply and the confirm it answers are spent
together in the vault's card ledger, only when every read finished in time, so one confirm authorizes one send.
⛔ on either message or any other answer refuses it. Cards and owner replies are read by
`kakao-card-check`, which `kakao-vault` runs as `dori-vault` through one fixed sudo rule
(`dori-kakao ALL=(dori-vault) NOPASSWD: NOSETENV: /usr/local/libexec/dori-vault/kakao-card-check`): it uses the
vault's own card bot (`discord_card` of `dori-vault.json`), its token never leaves `/var/lib/dori-vault`, and
`dori-kakao` gets back only ok or a refusal code, and the check never spends anything after kakao-vault's own
deadline. With no card bot in `dori-vault.json` and `--install --gate-bot-approval <the owner's message id>`, the
install makes the gate's own bot (`owner_proof` of `/etc/dori-gate/config.json`, 1561048071851213013) the vault's: root copies its
token to `/var/lib/dori-vault/keys/card/discord.env` (`dori-vault` 0600) and writes `discord_card` with no card
channel. Owner replies are read with it; owner cards stay refused until a card channel, one the gate never posts
in, and something that posts vault cards exist. A gate card cannot count as a vault card (no allowed channel, and
gate card titles carry no line breaks), and a vault card is never a gate basis (the gate acts only on cards it
recorded itself). Rollback removes that `discord_card`, if unchanged, and the token copy. Without that approval, cards and owner
replies stay refused. A vault card bot whose owner is not `DORI_DISCORD_OWNER` stops the install. `--test-send`
spends its basis in the same card ledger. A `confirm` room or a name-call by a `confirm_authors` id (the spouse
rule) takes the owner card or the owner reply, never a name-call. A refused `kakao.reply` or `kakao.send-file`
check removes the named draft or file. Every request naming a chat passes the
`ask_rooms` gate; its `-asked` form takes an owner card. The body goes to
`/var/lib/dori-kakao-drafts/<sha256>.txt` and a file to `/var/lib/dori-kakao-outbox/<sha256>.<ext>` (both
`dori-kakao:<lead group> 1730`, written mode 0644), never in argv; `kakao-vault` checks the hash, sends, and
removes it. `kakao-vault` logs alias, sha256 prefix, size, evidence kind and result to
`/var/log/dori-vault/dori-kakao/reply.jsonl`, never a body, chat id or link. `root-vault-kakao-reply.py` installs
it all with root pressing only Y (the Discord settings are the vault card bot's; owner-self is the room KakaoTalk calls
나와의 채팅; `--rooms` adds the rest later) after the shape and parity check, including this `vault-request` (per-request bounds, in parentheses
above) and, last, the watcher on the same tree so it reports `mentions_self`: it restarts only
`dori-kakao-watch`, checks the installed proof code on a fake name-call and the live socket, and puts the old
tree back on any failure. An install that does not verify rolls itself back. The watcher tree's digest is the stage member `dori-mode-src.tree`, checked by the owner line's sha256 list like
every other member; the installer compares the extracted tree with it, so no committed pin can go stale after a
squash merge. Before anything changes it checks the live `kakao-watch.ts`: the
release before, this tree's, or t5q's new-room patch when this tree carries it (fork PR #616); anything else is
refused, so a redeploy never drops a newer live patch. The watcher's log is read from its start if it was rotated
during the restart, and any Discord token copy an earlier round left in `dori-kakao`'s reach is removed. `--rooms`
fills the rest of the allow-list (D-K1): with a root-only `kakao-rooms-defaults.json` in its stage (the rooms OkDori
answered in, taken from OkDori's records by the lane and shipped only inside the root line's tar) it merges into the
installed list: every installed room keeps its alias and class, hand-picked ask-only rooms stay, and only
chats not listed yet are added (owner-self, those rooms as `standing`, the 1:1 rooms by KakaoTalk's own type
(`DirectChat`, `OD`) as owner-ask-only). It shows what it adds and refuses a proposal that would drop or change
an installed entry; one Y accepts it; n asks room by room. An alias is the room name romanized (가족방 -> `gajokbang`), with a
short hash suffix on a clash, so the lead can name a room without reading the list. `--rooms-rollback` puts back
the list from before the first `--rooms` after the last install (an install clears an older backup). The install's rollback removes both drop-ins and `kakao-card-check`,
restores the earlier watcher tree, and the earlier wrapper only if this install swapped it; okdori's own line is
left for a later step.

## Root runs (root.run)

`root.run` lets the vault account run one owner-approved script as root, once, with no stored password and no
standing root access for the lead:

```sh
sudo -n -u dori-vault -- /usr/local/bin/vault-request root.run <script path> <sha256> <card message id>
```

First an egress-gate ask card (`/_gate/ask`, with a `go` option) is posted. The gate allows no line breaks, so its
text is one paragraph of at most 300 characters: first, in plain words for the owner, what the script does, which
step it is for, what changes, what happens if he says no and how to undo it; then
`ROOT-RUN path=<absolute path> sha256=<64 lowercase hex>`, exactly once; anything after it is optional. The owner
presses `go`. The gate leaves the `ROOT-RUN` part off the card he sees, so the plain words are required. The vault's one sudoers
rule (`dori-vault ALL=(root) NOPASSWD: /usr/local/libexec/dori-vault/root-run-exec`) reaches `root-run-exec`, which
authorizes from the gate's own records under `/var/lib/dori-gate`, never from its caller: exactly one press on that
card, the owner's, meaning `go`, at most 30 minutes old, and the card text the gate stored names exactly that path
and the full sha (a release-ask card has no `ROOT-RUN` line and is refused). The card is spent in
`/var/lib/dori-vault-root-run/consumed` and synced to disk (the marker, then its directories) before the script
starts, so a host crash during a run cannot let the card run again and a failed run needs a new card; a claim that
cannot be synced refuses the run and the card stays spent.

The script must be a regular file (not a symlink) of at most 4 MiB under `/home/oriclaw/.dori-up/qa/` or
`/home/oriclaw/.dori/qa/` and match the sha when read. The executor runs a root-owned 0700 copy of those bytes with
`bash`, from `/`, with a clean environment and umask 077, for at most 30 minutes, keeping 64 KiB of output; it prints
that output and `ROOT-RUN-RC <rc>`. The request's own bound is 1900 seconds, so the executor's limit always fires
first. The run ends when the script exits: anything it left in its process group is killed then, so hand a
long-lived service to systemd instead of backgrounding it. A timeout reports 124. SIGINT, SIGTERM or SIGHUP (the
wrapper's cancellation, relayed by sudo) kill the script's group, remove the copy and report `128 + signal`; a cancel
that arrives before the script starts is refused and leaves the card unspent. Each run is appended to
`/var/lib/dori-vault-root-run/runs.jsonl` (time, card, sha256, rc), and the executor has the gate write the outcome on
the card (`/_gate/ask-result`: ❗ and the exit code when it failed, never the script's output); if the gate cannot, the
run's own result stands and stderr says so.

**Trust boundary:** the sha pins only the script file. Anything it reads or sources at run time from the lane trees
is not pinned and runs as root, so a root-run script must be self-contained. The gate account `dori-gate` writes the
records the executor trusts, so whoever controls that account and can make a vault request can run as root; the owner
accepted that (Q910). The card text is what the owner reads before pressing, so it must describe the script truly.

`root-vault-root-run.py --install`, run once by root from a fresh 0700 stage under `/root` holding `root-run-exec`
and `root-run-request.json` as pinned in `root-run.sha256`, publishes the executor, checks the sudoers drop-in
`/etc/sudoers.d/dori-vault-root-run` with `visudo` before it goes live and the whole policy after, registers
`root.run` in `/etc/dori-vault/dori-vault.json` and creates the executor's ledger. `--rollback` removes the drop-in
first, then the request and the executor; it keeps the ledger so a reinstall cannot replay a spent card.

## Tests

```sh
cd setups/vault-request
python3 -B -m unittest discover -v
```

The tests use synthetic keys, isolated directories, local helpers and
a loopback fake Discord server; no sudo, installation, external network
or real credentials are needed.
