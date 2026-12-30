# MooDori VPN keep

MooDori works inside the owner's company network through the owner's work PC (Windows, reached over ssh), which joins
it with the Secuway SSL VPN. This keeps that VPN logged in on weekdays 08:00-19:59 KST, so the owner finds it connected
without a UAC prompt, and a dropped VPN comes back by itself.

Only MooDori runs it: it does nothing unless its own config file says `"enabled": true`, and no other Dori installs the
unit. The other Doris' behavior does not change.

## What it does

Every minute inside the window (`days`, `hours`, `timeZone`):

1. Reads the VPN state on the PC: the last line of `%USERPROFILE%\AppData\LocalLow\SecuwaySSLU21\log\sslvpn.log` that
   is a tunnel start (`Initialization Sequence Completed`) or stop (`SIGTERM`), and the number of `SecuwaySSL`
   processes. Up only when that line is a start and the tunnel process runs; else `DOWN` (or `NOLOG` without a log).
   Failed, timed-out, or empty SSH probe replies are `UNREACHABLE`, not `DOWN`. An unreachable state probe waits
   the usual interval without attempting recovery or counting a failure. The keeper logs
   `PC_UNREACHABLE` once per episode and `PC_REACHABLE` at the next usable state probe.
2. On `DOWN`, opens or reuses the CDP tunnel to the existing Edge and tries the portal without starting or restarting
   either Windows process. On `NOLOG` (initial setup), it still starts any missing processes before trying.
3. Logs in on `vpnUrl` through Edge (CDP): the account from `credsCommand`, then the MOTP code (TOTP HMAC-SHA256,
   6 digits, 30 s) from the key in `motpFile`. A secret is typed only into its own field once that field is found,
   emptied and focused, and the field must then hold that many characters; a field that is missing or not focused, a
   page script that throws, a navigation error or a CDP error stops the login before anything else is typed or sent.
   The MOTP choice is clicked only once login.jsp has loaded (`document.readyState` complete with the MOTP choice on
   the page, read every 0.5 s for up to 15 s: its onload sets the choice back to PUSH), and it must still be chosen
   right before the login button; a miss stops the login before the account is sent.
   The direct path allows eight 2 s polls for `login.jsp` (the fallback uses the original 45 polls). If the login
   page never appears, it restarts the agent once and tries again, starting Edge only if it's unavailable. The agent
   restart then looks up to 12 times, 2 s apart (each look one ssh call to the PC), at whether `SecuwayUPort` runs and
   what its local port (`127.0.0.1:34028`) answers the portal's own agent check; it ends as soon as that answer has
   `checkdriver` "1", or at a look the PC does not answer. An agent gone on two looks in a row (it crashed on start, as
   on 2026-12-11 at 09:06 and 09:11 KST) is started again through its task, three starts at most
   (`AGENT_START_AGAIN <n>`). If the
   tab still stays on the agent check page (`activexloading`, "보안프로그램 설치 중": an Edge that was open before the
   drop does not move on after the agent restart), it restarts MooDori's Edge once and tries again: it stops only the
   `msedge` processes whose `--user-data-dir` has exactly `edgeProfile` as its last folder, by pid (the owner's own Edge,
   its windows and other profiles stay) and
   starts `edgeTask` again. The Edge restart and third portal call are reserved for two consecutive missing login
   pages, as before. A different pre-submit error gets one plain retry after starting any missing processes.
   The account is never submitted twice in a
   round; a login.jsp that definitely lacks a login button sent nothing.
4. A round is judged by the connection, not by the portal page: it is a recovery when `sslvpn.log`'s last tunnel
   start or stop line is an `Initialization Sequence Completed` written at or after the round began (the log's times
   are the PC's local time, read with the PC's UTC offset) and the portal's port 443 (`vpnUrl`'s host) opens from the
   PC. Once the login button was clicked (the portal has the account) this is checked every
   5 s for 30 s, else once; a `FAIL`, `no cert` or `no otp field` after the click with no portal dialog (a wrong
   password or code answers with one) is checked for 120 s instead before any stop. A connected round whose portal flow said otherwise logs
   `RELOGIN OK connected <UTC time of the Completed line> (portal flow: FAIL)`; a bookmark page without that
   connection is a failed round (`RELOGIN OK portal, VPN still down after 30 s (<why>)`). A failed round is tried
   again at the next check (`DOWN` again), and a next check that finds the VPN up logs `UP after N failed rounds`;
   an up check ends a run of failed rounds.
5. After account submission, the keeper stops if the portal failed without a verified connection (`FAIL`, `no cert`,
   `no otp field` or an error after the click) or the PC becomes unreachable during verification, even if the portal
   showed a bookmark. This avoids repeated submissions when the result is unknown. A stop writes `pauseFile` (the UTC time and
   the round's `RELOGIN` line), appends one row of kind `vpn-keep-stop` to the Dori's inbox (`inbox`: `ts`, `id`,
   `reason` = only the kind of failure, `RELOGIN FAIL|no cert|no otp field|ERR|other`, never the portal's dialog text,
   `pauseFile`, `content`; never the account or a code) and logs `STOP ...`, and no
   check logs in again until someone has checked the account and removed the file. When the PC stays reachable,
   a bookmark page without the connection remains a failed round, not a stop.
   The lead's inbox monitor sees that row: the lead tells the owner in one line (the reason and that the VPN stays
   down until he checks the account), and once the owner says the account is fine, removes `pauseFile`; the next check
   logs in again. The lead does not remove it before that.
   When `pauseFile` cannot be written, the stop still holds in this keep's memory: it logs `STOP_NOT_SAVED <pauseFile>
   (<why>) ...` and logs in no more until the keep is restarted (fix the folder first, or it starts trying again); its
   inbox row says so (`pauseNotSaved`). An inbox that cannot be written logs `STOP_NOTICE_FAILED <inbox> (<why>)`.
6. Three failed rounds in a row (`maxFails`) rest 15 minutes (`restMs`), so recovery does not run every minute.
   An attempted recovery with unreachable link verification counts as a failed round without a pause file if no
   account was submitted; it logs `RELOGIN ERR PC unreachable during link verification`.

`touch <pauseFile>` pauses it; remove the file to resume. A stop writes the same file; the default
`/tmp/moodori-vpn-keep.pause` is emptied at a reboot, so set `pauseFile` outside `/tmp` (MooDori:
`~/.dori/vpn-keep.pause`) for a stop that outlasts one.

### On demand (vault keeper)

With `"onDemand": true` the keeper logs the VPN in only while work needs it, instead of keeping it up all day (the
company ends a session about 30 minutes after its login, so keeping it up meant some 24 logins a day).

- **What is a need:** an SSO request (`keeper.sso`, or a read that met the sign-in), a MIS status or portal read, and a
  live window grant (`keeper.open`). A request or a read holds for 20 minutes (`NEED_MS`), each new one from its own
  time; a grant holds until it expires or `keeper.close`.
- **While needed** it works as described above: the first check comes within a second of a new need or an SSO request, then one a minute, and
  a session the company ends is brought back. A `keeper.sso` or a read waits for the VPN login first (up to 4
  minutes), so its caller has to do nothing new.
- **When nothing needs it** the keeper does not even look at the PC and logs nothing in. It never disconnects: the session
  ends by the company's own limit, within about half an hour. So a VPN the owner connected himself is used while it is
  up and never cut.
- **Daily limit:** `maxLoginsPerDay` (16) VPN logins that sent the account, counted in `vpn-logins.json` beside
  `pauseFile` over restarts. At the limit it logs one `GIVEUP ... the daily limit` line and starts again after
  midnight (`timeZone`), or at once with a higher limit.
- The window, the pause and STOP, `maxFails` and the SSO rules stay the same. Work that drives the keeper's Edge itself
  asks first: `keeper.sso` (it answers once the VPN is up and the portal signed in), or `keeper.open` for longer work.

### Window grant (vault keeper, root only)

Root can let the vault keeper and the vault reads work outside the window for a short while:
`/etc/dori-vault/vpn-keep-grant`, a regular file owned by root and the vault group, mode 0640, holding one
expiry as epoch milliseconds. It counts only while that expiry is in the future and at most 60 minutes ahead. A
missing, expired, malformed, otherwise owned or moded file, a link or a FIFO is no grant. It is read at every check,
so removing it (or letting it expire) ends it within a minute. It widens only the window: the pause file and the
owner's STOP, `maxFails` -> `GIVEUP`, one check a minute and the MOTP-only login (no PUSH to the phone) are the same
as inside the window. The keeper never disconnects the VPN; after a grant it is simply no longer kept, and the reads
refuse again.

The vault's own grant (the owner's standing order 1580551105988005970: open while he has given a task) does the same
without a root line. `keeper.open <minutes 1-60> <1 to 3 owner Discord message links, one space apart, as one argument>` (vault request, `keeper-open.ts`)
writes `state/vpn-keep/vault-grant`, owned by dori-vault, mode 0600, one link, one expiry; calling it again extends to
the later expiry. `keeper.close` removes it at once (ZzangDori calls it when the task is done). Minutes newly opened
have no daily cap, and `state/vpn-keep/vault-grant.jsonl` keeps time, minutes, expiry and links only. Each
prints one category: `ok`, `refused` or `unavailable`. The keeper honours it exactly like root's grant (only
the window widens; a pause, STOP, maxFails and the MOTP-only login stay), once restarted on this `vault-edge.ts`.
`setups/vault-request/root-vault-keeper-open.py --install` (files in `keeper-open.sha256`) registers both requests;
`--rollback` takes them out.

### Company SSO login (vault keeper)

The owner's order (2026-12-10): the vault signs in to the company SSO by itself, as MooDori's
`kimm-cha-portal-login.js` did, and he never has to. A vault read (MIS status, portal reads) that meets the sign-in
writes `state/vpn-keep/sso-request` (a random id only) and waits; the keeper answers within about a second, under its
edge lock (on demand after the VPN login, if one is needed), with one category in `sso-result` (`ok`, `failed`, `stopped`, `vpn_unavailable`, `outside_window`,
`too_soon`, `unavailable`). Only the keeper reads the account (`credsCommand`) and the MOTP key; the read never does.
ZzangDori, driving the keeper's signed-in Edge over CDP itself, asks the same way through the argument-free vault
request `keeper.sso` (`keeper-sso.ts`, 270 s): one ask, the answer category on stdout (`timeout` when the keeper did
not answer), exit 0 only on `ok`. `setups/vault-request/root-vault-keeper-sso.py --install` (files in `keeper-sso.sha256`)
registers it and `--rollback` takes it out; MIS v2.1's keeper files must be installed, and MIS v2.1's own rollback
refuses while `keeper.sso` is registered (the install refreshes each MIS v2.1 install stage's installer to that guarded
version, keeping its snapshot; a known earlier release's stage, whose rollback cannot run on these keeper files, is
left as it is, and an unknown one refuses the install).

The login, in the keeper's own Edge: `https://sso.kimm.re.kr/sso/user/login/view` on its OTP tab (clicked only while
the code field is hidden), the account and a fresh MOTP code typed only into their own focused fields (checked by
length, never by value), the page's `loginProc()`, then `https://portal.kimm.re.kr/prt/main`. The older two-step view
(the code field after the first `loginProc()`) works too; a session that still holds ends `OK already`.

Safety, as for the VPN login: no SSO login while paused or stopped, outside the window (or grant), with the VPN down,
or within 2 minutes of the last one. Once the account went, an ending without a dialog (an error page, a missed
hand-off) is judged by the portal main page reopened once: its greeting means the session is set and the login is
`OK`. A failure once the account was submitted (no greeting either), a lockout, a captcha or any other dialog stops
the keeper at once: the pause file and one inbox row naming only the category (`SSO FAIL`, `SSO FAIL
locked`, `SSO FAIL captcha`, `SSO FAIL dialog`, ...), and no login of either kind until a human removes the pause
file. A failure before the account went counts; `maxFails` of them in a row stop it the same way. Nothing retries on
its own: each login answers one read's request.

Log lines (`~/.dori/vpn-keep.log`): `VPN_KEEP_ON ...` at start, `DOWN` / `NOLOG`, `EDGE_THROTTLED`, `AGENT_RESTART`, `AGENT_START_AGAIN <n>`, `VPN_EDGE_RESTART`,
`RELOGIN_DIRECT OK|FAIL` (result of the direct path; `OK` requires a verified tunnel), `PC_UNREACHABLE` / `PC_REACHABLE`,
`RELOGIN OK|OK connected ...|OK portal, VPN still down ...|FAIL|no cert|no otp field|ERR ...`, `RELOGIN_DIAG dialogs=<n> frames=<login.jsp|flag3_cert|bookmark|about:blank|other joined by +, or none> page=<s> account=<s> cert=<s> code=<s> end=<s>` (one line per VPN login that did not end OK: seconds from its start to each step, `-` when not reached; never a dialog's text or a URL), `STOP the account was sent and the VPN did not come up; no login until <pauseFile> is removed`, `STOP_NOT_SAVED <pauseFile> (<why>): ... no login until this keep is restarted`, `GIVEUP after 3 fails, resting 15 min`, `UP after N failed rounds`, `ERR ...`, `SSO_LOGIN OK|OK already|FAIL|FAIL locked|FAIL captcha|FAIL dialog|no login page|ERR ...`, `STOP the SSO login failed; no login until <pauseFile> is removed`. `VPN_KEEP_OFF` (exit 0)
when off, `VPN_KEEP_CONFIG_BAD` (exit 2) for an enabled config with a missing or wrong value. Neither the account nor
the MOTP key or code is ever printed.

## Config

`~/.dori/vpn-keep.json` (`DORI_VPN_KEEP_CONFIG`, in the environment or `dori.env`, names another file), mode 0600.
It is read again before every check, so a change or `"enabled": false` takes effect at the next check (after a
running 15 minute rest). See `config.example.json`. The company
VPN address, the PC's address and the account's source live only here, never in the repository.

| Key | Meaning | Default |
|---|---|---|
| `enabled` | must be `true`, else off | - |
| `pcSsh` | ssh destination of the owner's PC (key login, `BatchMode`) | required |
| `vpnUrl` | the VPN portal's login page | required |
| `credsCommand` | argv whose stdout is the VPN id, a newline, the password | required |
| `motpFile` | JSON `{"secret": "<hex>"}` with the MOTP key (`~/` allowed) | required |
| `secuwayTask`, `edgeTask` | scheduled task names on the PC | `moodori-secuway`, `moodori-edge` |
| `edgeProfile` | folder name of MooDori's Edge `--user-data-dir`; only that Edge is restarted | `moodori-edge` |
| `edgePort`, `cdpPort` | Edge's debugging port on the PC, local tunnel port | `9222`, `9224` |
| `days`, `hours`, `timeZone` | window: weekdays (0 = Sunday), `[from, to)` hours | `[1..5]`, `[8, 20]`, `Asia/Seoul` |
| `onDemand`, `maxLoginsPerDay` | `true`: log in only while work needs the VPN, at most this many times a day (vault keeper only) | off, `16` |
| `intervalMs`, `maxFails`, `restMs` | check interval, failed rounds before resting, rest | `60000`, `3`, `900000` |
| `pauseFile` | pause while this file exists (`~/` allowed) | `/tmp/moodori-vpn-keep.pause` |
| `inbox` | the Dori's inbox a stop appends its `vpn-keep-stop` row to (`~/` allowed) | `DORI_DISCORD_INBOX`, else `<DORI_STATE_DIR or ~/.dori/state>/discord/inbox.jsonl` |

Secrets stay in their files: `motpFile` (mode 0600) and wherever `credsCommand` reads the account. Neither is copied
into the config, the log or the repository.

## Install on the owner's PC (once, as the owner, in an elevated PowerShell)

The agent must run elevated: started with normal rights it either exits (`0x800710E4`) or shows the owner a UAC
prompt. A scheduled task with the highest run level starts it elevated without a prompt. Both tasks run in the owner's
interactive session, so the VPN and the browser are the owner's.

```powershell
$user = "$env:USERDOMAIN\$env:USERNAME"
$agent = (Get-ChildItem 'C:\Program Files*' -Recurse -Filter SecuwayUPort.exe -ErrorAction SilentlyContinue | Select-Object -First 1).FullName
$p = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Highest
$s = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit 0
Register-ScheduledTask -TaskName moodori-secuway -Action (New-ScheduledTaskAction -Execute $agent -Argument '"secuwizu21:1"') -Principal $p -Settings $s -Force

$edge = "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe"
$pl = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
$noThrottle = '--disable-background-timer-throttling --disable-renderer-backgrounding --disable-backgrounding-occluded-windows --disable-features=IntensiveWakeUpThrottling,CalculateNativeWinOcclusion'
Register-ScheduledTask -TaskName moodori-edge -Action (New-ScheduledTaskAction -Execute $edge -Argument "--remote-debugging-port=9222 --user-data-dir=`"$env:LOCALAPPDATA\moodori-edge`" $noThrottle") -Principal $pl -Settings $s -Force
```

MooDori's Edge must run with `$noThrottle` (keep.ts `EDGE_NO_THROTTLE`). Without it, once that Edge's window is
minimized, covered or on a locked screen, Edge throttles the portal page's timers: the agent check page
(`activexloading.jsp`) retries its agent check with a 1 s `setTimeout`, so it stalls and never reaches `login.jsp`.
The direct path then fails and only an Edge restart (a new, visible window) logs in again, at the cost of the
portal SSO (2026-12-11 01:21Z: `visibilityState` hidden, one agent request in 35 s). The keep logs `EDGE_THROTTLED`
once per run when a direct login finds no login page and MooDori's Edge lacks any of these flags. An existing task gets
them without re-registering (they apply from the next Edge start):

```powershell
$t = Get-ScheduledTask moodori-edge; $a = $t.Actions[0]
if ($a.Arguments -notmatch 'disable-background-timer-throttling') {
  $a.Arguments = $a.Arguments -replace '^(.*?)( https?://\S+)?$', '$1 --disable-background-timer-throttling --disable-renderer-backgrounding --disable-backgrounding-occluded-windows --disable-features=IntensiveWakeUpThrottling,CalculateNativeWinOcclusion$2'
  Set-ScheduledTask -TaskName moodori-edge -Action $a
}
```

Run again, it changes nothing. If the task already has its own `--disable-features=...`, merge the two lists into one
switch by hand: Edge keeps only the last copy of a switch. Back the task up first
(`Export-ScheduledTask moodori-edge > moodori-edge.task-backup.xml`; roll back with
`Register-ScheduledTask -TaskName moodori-edge -Xml (Get-Content moodori-edge.task-backup.xml -Raw) -Force`).
The keeper's tab is the only tab of its window, so Edge's own Sleeping tabs (background tabs only) does not reach it.

Check: `Start-ScheduledTask -TaskName moodori-secuway` brings up `SecuwayUPort` with no UAC prompt;
`(Get-ScheduledTask moodori-secuway).Principal.RunLevel` is `Highest`. Over ssh (`pcSsh`, the owner's account by key)
MooDori only starts these tasks (`Start-ScheduledTask`) and stops `SecuwayUPort`; the ssh session needs no elevation.

## Install on MooDori's host (as MooDori)

```sh
install -m 600 /dev/null ~/.dori/vpn-keep.json   # then fill it from config.example.json
bun ~/.dori/extras/skills/dori-mode/setups/moodori-vpn-keep/keep.ts --once   # one check; prints VPN_KEEP_ON and what it did
systemctl --user stop moodori-vpn-keep 2>/dev/null   # a transient unit of the same name (systemd-run) must go first
cp ~/.dori/extras/skills/dori-mode/setups/moodori-vpn-keep/systemd/moodori-vpn-keep.service ~/.config/systemd/user/
systemctl --user daemon-reload && systemctl --user enable --now moodori-vpn-keep
tail -f ~/.dori/vpn-keep.log
```

Roll back: `systemctl --user disable --now moodori-vpn-keep` (or set `"enabled": false`: at its next check the
running keep prints `VPN_KEEP_OFF`, exits 0 and the unit stays stopped).

## Known limits

- Test results for the direct path use a fake portal; actual reconnect timing depends on the client
  and portal. Compare `DOWN` to the verified `RELOGIN OK` timestamp, grouped by `RELOGIN_DIRECT OK` vs fallback.
- The company portal's own SSO login is not renewed; only the VPN is.
