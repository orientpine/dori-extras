# Read-only alert bridge

The lead Dori can opt in to collecting alerts from other OS accounts on the
same host. It runs with `dori freshness` (including the existing `--loop`).
`bridges: []` is the default: no reads and no bridge state on disk.

Configure only the receiving lead. See [the config example](config.alert-bridge.example.json)
for a host with a `node-dori-do` account wrapper.

The default prefix is `["sudo", "-n", "-u", "{account}"]`. The bridge
substitutes the account as a separate argument and runs `tail -c +<byte> --
<absolute file>` without a shell. Use trusted source accounts and a trusted
prefix. Scope the OS permission to these reads where possible; the bridge
doesn't grant permissions or read account configs. `stateDir` is the source's
absolute, normalized path, not a `~` expansion. If `files` is omitted, the
bridge reads `discord/inbox.jsonl` under that directory. An explicit list
replaces the default and can also select `lead-inbox.json` (legacy),
`reports.jsonl`, and `lanes/<lane>/reports.jsonl`. List only the files expected
on each source; lane journals are not discovered automatically.

Source files are newline-delimited JSON, even `lead-inbox.json`.
Rows need a `kind`, an opaque `id` or `ref`, and an ISO time (`ts`, `at`, or
`time`). Native lane reports without an explicit ID use `key@time:kind`;
activity rows and other bridged notices are ignored. Delivery and restart
recovery use the same watched lead inbox as backlog notices: `handover.inbox`,
then `DORI_DISCORD_INBOX`, then `<stateDir>/discord/inbox.jsonl`.

Each row has the standard `ts`, `id`, `kind`, and `content` fields, plus
`source`, `alertKind`, and `ref`. For example, a mail alert from `vault-mail`
uses `kind: "alert-bridge"`, a stable ID derived from `(source, ref)`, and
`content: "vault-mail: mail mail-123"`. The distinct kind keeps a bridged
dashboard order informational, rather than an owner order the backlog can
execute. The content is generated from routing metadata only; source bodies,
subjects, and other payload fields are not written to the lead inbox or log.

The first tick takes all complete rows already in the selected files. Each
subsequent tick tails from a byte cursor, rereading the last complete line to
detect replacement or truncation and leaving unfinished lines for the next
tick. Keep `<stateDir>/alert-bridge.json` on the receiving lead across
restarts: it holds cursors per file and delivered references deduplicated
across files by `(source name, ref)`. Keep source names stable. Removing the
checkpoint loses cursor and deduplication history beyond the current lead
inbox. Read failures and recovery are logged once per transition in the
freshness process; failed reads leave the cursor in place.
