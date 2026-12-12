# First credential batch — staged, not an operational VPN cutover

`market.fetch <service> <spec>` accepts only fixed ECOS series and KRX
datasets. The issuer constructs every URL. It uses authenticated HTTPS GET,
does not follow redirects, admits one request per service per second across
all callers, reads at most 2 MiB, and returns less than 1 MiB of projected
JSON. It neither takes URLs nor passes upstream error bodies to callers.
ECOS specs are `table/cycle/item/end`; the historical start belongs to the
series definition. KRX specs are `dataset/endpoint/YYYYMMDD`. Z.1 does not
use a market credential and stays in the consumer.

`vpn.moodori.reconnect status` is **offline seed-file readiness**, not tunnel
status. No other argument is admitted. The current Secuway keeper controls
a Windows session using moodori's SSH identity, a debug tunnel to its Edge
profile, and a separate credentials command. Moving a seed does not grant
those authorities to the vault. Do not pass a code to the shared caller,
point the vault at a caller-controlled debug port, grant it a shell as the
Windows user, or reinterpret `kind: read` as permission to submit a login.
Leave the keeper and its original source running as before. A subsequent
change needs a restricted client-side service, an authenticated private
channel to it, and provisioned single-use owner approval for submission.
The pinned dispatcher has a 30-second process budget: use a bounded
submission and separate status, not a synchronous whole recovery.

## Review and sequencing

1. Review the handler, policy fragment, transaction and consumer patch
   together. The transaction only accepts the pinned bootstrap policy; it
   refuses drift and existing destinations. It does not change sudoers.
   Do not batch it with a gate deployment.
2. In the migration QA directory, `bash root-vault-keys-1.sh --dry-run` is
   nonprivileged. `--prefix` is non-root only: use synthetic credentials and
   ownership substituted for the executing UID. This is **not** an exercise
   of production sudo, DAC or network access.
3. If this **staging-only** scope is accepted after review, stage the reviewed
   installer under a root-private directory, verify the full reviewed SHA-256
   **there**, and execute that same copy. The program reads helper bytes once,
   verifies their embedded pins, installs those bytes, imports all three
   credentials and tests as oriclaw. The market probes must return nonempty
   results with no key in stdout/stderr; all three direct opens must fail
   with permission denied. Failure restores the prior policy and removes
   only transaction-owned files; sources remain. Preserve the trusted script
   for `bash /root/<trusted-copy> --rollback`.
4. Only after the root checks pass, apply the separately reviewed
   `keys-1-consumers.patch` in the consumer repository, as oriclaw, **not as
   root**. This includes two local-only shell files and the local brief.
   From the consumer root, verify `sha256sum -c "$bundle/keys-1-consumers.before.sha256"`
   and confirm the new `market_vault.py` and any `.pre-keys-1` backups do not exist.
   The patch uses forward ed hunks to avoid redistributing removed credential
   handling code. Use GNU patch with ed installed:
   `patch --batch -p1 --dry-run < "$bundle/keys-1-consumers.patch"` then
   `patch --batch -p1 --backup --suffix=.pre-keys-1 < "$bundle/keys-1-consumers.patch"`.
   Check both dry runs before resuming normal operation. To roll back, restore
   the five manifest files from their `.pre-keys-1` siblings, verify the same
   manifest again, and remove only the new `market_vault.py` before vault rollback.
5. **Post-step only:** after successful cutover and owner sign-off, shred and
   remove just the two oriclaw `.runtime-secrets/{ecos,krx}` copies, verify
   both names absent, and account for backup/snapshot copies separately.
   Do not erase the moodori source or disable its keeper. After shredding,
   reverting the consumer patch alone is no longer a working rollback.
