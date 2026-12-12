# VPN handoff: observe first, one writer at a time

This change is a passive prerequisite, not a cutover. The #594 request still
reports seed staging, not tunnel state. Do not change its pinned installer.
`keep.ts` (including `--once`) is a recovery executable. Do not use an older
copy with an invented `--status` or `--dry-run` flag: it ignores unknown flags.

`bash vpn-tunnel-status.sh --dry-run` is offline. `status` is a separate,
bounded read. No keeper configuration, authenticator, login helper or browser
is involved. It reports `tunnel=UP` (0), `tunnel=DOWN` (1), or
`tunnel=UNKNOWN` (2). UP means the most recent Windows tunnel event is a
completed start and a SecuwaySSL process is running. It does not prove portal
access, that the vault can recover a drop, or that moodori can be deleted.
Do not share the raw keeper log: portal dialog text can occur after a marker.

## Provisioning boundary (not installed by this PR)

The Windows administrator must bind a **distinct** observer public key to the
fixed `vpn-observe.ps1` endpoint in the intended Windows profile. Use an
administrator-controlled script path. Require server-side refusal of any
other operation, PTY, shell, agent or port forwarding. Prove those refusals
before provisioning the client. An exact local sudo rule cannot restrict what
a copied Windows identity can do on the server. Do not import the existing
interactive key, browser profile or a whole second user's login file.

The administrator-owned `/etc/dori-vault/vpn-observe.ssh` must define only
`vpn-observe`, with fixed destination, remote account, pinned known-hosts
file, and only the dedicated vault-owned observer identity (0600). Until
provisioned, missing configuration or transport failure is UNKNOWN. Upon
review, expose only the installed, root-owned reader and fixed `status` argv
to the lead, never a generic SSH or PowerShell command.

## Separate owner-present transaction

1. Provision and verify a constrained recovery operation on the Windows
   side, separate from observation. Keep browser control local to the PC;
   a general debug port is not a fixed-purpose operation. Until then there
   is no safe vault recovery service to enable. Retain the vault approval
   boundary for submission; a read request must never become a login.
2. Start the new service **observe-only**. Preserve operator pauses, failed
   submissions and cooldowns; if the old instance's in-memory stop cannot
   be ruled out, do not restart either writer. Require fresh UP from this
   instance and independent confirmation of the intended tunnel.
3. With the owner present, fence the old writer and verify it is stopped
   before arming the new one. Never test by forcing the tunnel down. Preserve
   `DOWN`, `AGENT_RESTART`, `VPN_EDGE_RESTART`, and `RELOGIN OK` as enum-only
   notifications; do not parse `RELOGIN OK portal, VPN still down` as success.
4. On failure before fencing, leave moodori untouched. After fencing, stop
   and disarm the new writer first; restore the old unit's prior enablement
   and pause state only if no submission is outstanding. If the outcome of
   a submission is unknown, leave recovery paused for the owner. Observe a
   natural recovery before retiring moodori. Keep this out of the deletion
   gate: deleting the account also deletes the rollback target.
