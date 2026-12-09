# OkDori informational phone poster — do not deploy without a quiet window

Only these `bot.mjs` paths use the spool:

| Spool kind | Call site and authority boundary |
|---|---|
| `late_reply_notice` | The Discord handler links to a written answer after hangup when it cannot or must not ring. Ordinary in-call question replies remain text-only; an explicitly phone-marked OkDori order can ring instead. |
| `voicemail_text` | `onVoicemail` replaces the retry/last-resort path for a lead answer with a link to that answer. It does not send voicemail content or ring. |
| `call_ended_note` | `onCallEnd` leaves a link when a lead answer was not read whole. Completed playback, fake calls and the separate voicemail path do not produce this note. |
| `relay_result` | `onRelayResult` posts the outcome of a proxy call, including partial or hangup results from `phone.mjs`. It is a result, never an instruction. The existing metadata feed uses the actual returned Discord ID, including after fallback. A separately requested proxy-result callback is unchanged. |

`phone.mjs` has no direct Discord send. Its ordinary questions, owner-confirmed orders, dictations, callback requests, review/unconfirmed rows (including a pending read-back at hangup), third-party messages and QA posts all remain on `handoff()` as OkDori. That path owns reply IDs, authority classification and the owner-mark edit. In particular, a pending unconfirmed handoff at hangup is **not** the new `call_ended_note` about interrupted answer playback. No gate, allowlist, voice setting or TTS change is needed.

The poster accepts four kinds, one configured thread and one fixed permitted mention target, checks the bot identity, adds an ineligible-for-owner-proof prefix, suppresses embeds and cannot edit, attach or create an arbitrary Discord reply reference. It doesn't forward call-ID or reply-ID spool metadata to Discord; answer notices deliberately contain a link. Network/receipt failures use the existing OkDori sender after at most 3 seconds of queue wait under normal filesystem operation. Idle worker discovery is roughly one 75 ms tick; network timing is not guaranteed. If Discord commits a ZzangDori post but no receipt is visible by fallback, a duplicate informational notice is possible. Nonces cover same-bot retry, not the two independent bot identities. Don't replay the spool.

## Apply — instructions only

1. After approval, check the live `bot.mjs` still contains the t5q `PHONE_ASK`-only predicate. The supplied patch was dry-checked against `bot.mjs` SHA-256 `3eb5a652af4127ebeae391dbe9690159a676c7137e33590be0dee30dea8bd646`. If the hash changed, rebase, retest and dry-check; don't force-apply. Obtain `phone-info-v2.patch` from the lane artifact, not the superseded v1. Stage the reviewed repository revision at `%h/Documents/dori-tools` before installing the poster unit. Verify the existing ZzangDori credential file and the poster's thread permissions without printing secrets or posting.
2. Host admin: create an **otherwise empty**, root-owned parent under `/run` and two separately owned subdirectories. For persistence across host reboot, provision the same layout/ACLs at boot before either service; without it the bot safely uses OkDori. Do not reuse a directory with existing data.

   ```bash
   p=/run/dori-phone-poster
   sudo install -d -o root -g root -m 0755 "$p"
   sudo install -d -o okdori -g okdori -m 0700 "$p/requests"
   sudo install -d -o oriclaw -g oriclaw -m 0700 "$p/replies"
   sudo setfacl -m u:oriclaw:r-x,d:u:oriclaw:r-- "$p/requests"
   sudo setfacl -m u:okdori:--x,d:u:okdori:r-- "$p/replies"
   ```

   Verify using synthetic empty files: each writer can publish in its own directory; the other can read a named `0640` file but cannot create, overwrite, or replace one there. No tokens in the spool or in OkDori's config. Normal requests are deleted by the producer; the poster removes receipts after 60 seconds. On the same boot, clean stale producer requests under OkDori after a crash only with the bridge drained and stopped; never inspect bodies or replay them.

3. As `oriclaw`, install `systemd/dori-tools-phone-poster.service` into the user unit directory and place the following **non-secret** settings in `~/.config/dori-tools/phone-poster.env` (0600). Use the configured Discord owner **user ID**, not a phone number.

   ```ini
   DORI_PHONE_POST_SPOOL=/run/dori-phone-poster
   DORI_PHONE_POST_CHANNEL=<phone post channel id>
   DORI_PHONE_POST_OWNER=<configured Discord owner user ID>
   ```

   `systemctl --user daemon-reload` and `systemctl --user enable --now dori-tools-phone-poster.service`. With the empty spool the poster does only an identity GET. Check `systemctl --user is-active dori-tools-phone-poster.service`; do not generate a live test post.
4. As `okdori`, stage the module and patch, retaining a private backup of `bot.mjs`. `phone-info-spool.mjs` is a copy of the reviewed `src/phone-poster/spool.mjs`. No phone or voice file is patched. Use the installed Node executable for `node --check` on both files. Set `Environment=VC_PHONE_POST_SPOOL=/run/dori-phone-poster` in a new `~/.config/systemd/user/dvc-bot.service.d/90-phone-info-poster.conf`; leave prior drop-ins untouched.

   ```bash
   # From oriclaw, after all preflight checks:
   node-dori-do okdori bash -lc 'set -eu; umask 077
     cd ~/.cache/dori-scratch/discord-voice-call/app
     test ! -e ../run/phone-info-before.mjs && test ! -L ../run/phone-info-before.mjs
     test ! -e phone-info-spool.mjs && test ! -L phone-info-spool.mjs
     cp -p bot.mjs ../run/phone-info-before.mjs
     install -m 600 /dev/stdin phone-info-spool.mjs' < src/phone-poster/spool.mjs
   node-dori-do okdori bash -lc 'set -eu
     cd ~/.cache/dori-scratch/discord-voice-call/app
     git apply --check -' < phone-info-v2.patch
   node-dori-do okdori bash -lc 'set -eu
     cd ~/.cache/dori-scratch/discord-voice-call/app
     git apply -
     node --check bot.mjs
     node --check phone-info-spool.mjs' < phone-info-v2.patch
   node-dori-do okdori bash -lc 'set -eu; umask 077
     dir=$HOME/.config/systemd/user/dvc-bot.service.d
     mkdir -p "$dir"
     set -C
     printf "[Service]\nEnvironment=VC_PHONE_POST_SPOOL=/run/dori-phone-poster\n" \
       >"$dir/90-phone-info-poster.conf"'
   ```

5. Agree a quiet window that drains pending calls and prevents new admissions/outbound work. The socket check alone cannot rule out ringing setup or concurrent arrivals. Require two idle samples several seconds apart and run this final guard **immediately** before the only restart. These checks use counts, not endpoint or call data. The `:18781` check is conservative: no established connection on the relay's server side; only sockets held by the bot's own service PID are allowed on the client side.

   ```bash
   node-dori-do okdori bash -lc 'set -euo pipefail
     systemctl --user daemon-reload
     pid=$(systemctl --user show dvc-bot.service -p MainPID --value)
     [[ "$pid" =~ ^[1-9][0-9]*$ ]]
     test "$(ss -Htn state established "( sport = :8796 or dport = :8796 or sport = :18781 )" | wc -l)" -eq 0
     ss -Htnp state established "( dport = :18781 )" |
       awk -v p="$pid" '\''{ n=0; while (match($0,/pid=[0-9]+/)) {
           if (substr($0,RSTART+4,RLENGTH-4)!=p) bad=1
           n++; $0=substr($0,RSTART+RLENGTH)
         } if (!n) bad=1 } END {exit bad+0}'\''
     systemctl --user restart dvc-bot.service
     systemctl --user is-active dvc-bot.service dvc-relay.service'
   ```

   On the next separately authorized organic call, verify only IDs and metadata events: OkDori handoff, accepted live ZzangDori answer, and ZzangDori informational author (or OkDori fallback). Do not replay, ring or dump message bodies. End-to-end Discord timing/ACL evidence is still a deployment gate; offline tests are not evidence of that.

## Rollback

- **Keep the no-ring fix:** stop/disable `dori-tools-phone-poster.service`; OkDori takes over after the queue deadline. For immediate direct fallback remove only `90-phone-info-poster.conf` and run the same quiet-window guarded bot restart.
- **Full code rollback:** during the same quiet window restore `../run/phone-info-before.mjs` to `bot.mjs`, remove this drop-in and use the same guard and restart. Only then remove the now-unused module. This restores the **t5q baseline**, which may ring a late reply still explicitly marked for phone, so use full rollback only with lead approval of that behavior. Do not alter or restart the relay or inbound units; do not delete existing Discord messages or replay queued jobs.

## Offline checks

```bash
bun test
# The harness verifies the two hashes, patches a temporary copy, and runs fakes:
node deploy/okdori/test-bot-preview.mjs /path/to/original/bot.mjs /path/to/phone-info-v2.patch
```
