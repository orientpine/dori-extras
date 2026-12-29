# Vault MIS status (read-only)

One read request: `portal.mis.status <32-lowercase-hex query reference> <channel/message>`.
Use the usual `sudo -n -u dori-vault -- /usr/local/bin/vault-request` entry point.
The reference selects **one immutable, root-reviewed private query**; neither a company
document identifier nor filters are taken from the command line. The two-argument ABI
bundles the proposed box/window or individual-document selector into that reference.
No lookup yields a body, including if the request text asks for one. No IRIS, login
refresh, draft save or submit is registered; writes are a later phase with their own
owner-message basis.

The vault fetches the original unedited human Discord message, checks owner, guild,
allowed channel, exact per-query instruction and 15-minute freshness. Use unique
instructions describing the actual document or count window. Never change a query's
meaning in place. A sealed-config digest binds verification and reading to the same
policy bytes. No reaction, bot relay or card is accepted by this read adapter.
Each verified message ID is consumed once in the vault checker's existing locked,
fsynced replay ledger **before** the read proceeds. A busy keeper, DOWN link, sign-in
screen or unavailable list after that point requires a fresh owner message; never
reset the ledger.

## How a read touches the browser

Under the keeper's Edge lock (held from the VPN check until the tab is closed), the
read opens **its own new tab** (`PUT /json/new?about:blank` on the keeper-private
socket), navigates it to the policy `url`, waits up to 12 s for the configured list
to report its server total, reads the configured columns and closes that tab
(`/json/close/<its id>`). It never lists, attaches to, reloads or closes any other
tab, so the owner's own tabs are untouched. Freshness is this load; no
auto-refreshing tab is needed.

In a single-page app (Nexacro: one URL for every screen) the policy `menu` opens the
list after the app has loaded: the read calls the app's own navigation function, or a
frame's standard `set_formurl`, at the private property path `menu.call` with
`menu.arg`, waits for the list dataset and, only if `menu.search` is set (default
off), calls that no-argument search function of the opened form before waiting for
the list's server total. Nothing else is called: no field is typed into, no button is
pressed, and a `call` or `search` whose function name suggests a write (save, submit,
insert, update, delete, remove, approve, confirm, send, exec, register, cancel,
upload, print, and the short forms del, upd, ins, mod, aprv, appr, reqst, sign, apply)
is refused before any tab opens. `menu.arg` must also be a menu id or
form path that the app's own menu table offers at that moment, paired with the call:
`set_formurl` only with a listed form path, an app open function only with a listed
menu id; otherwise nothing is called. Limit: the name check covers only the functions the read calls. A form whose
own `onload` writes would still do so when opened, so root picks only a list form
from the menu tree (the policy and this choice are root-only).

After each call the list may still show its pre-load state (for example an empty
dataset whose total is already 0). A list counts as ready only after its own load was
observed (rows not matching the total, or no total yet) or after it visibly changed
(a new dataset object, or a different row count or total) since the call; an empty
list (0 rows, total 0) only after an observed load. A load is also observed when the
list dataset fires its Nexacro `onload` event: the read adds one handler per dataset
that only counts loads in a page-side map (its only change to the page), so a search
that refills the same object with identical rows still counts. The same holds without a menu: a
plain page whose list shows 0 rows with total 0 at the first look, with no load seen,
ends as `unavailable` rather than `count: 0`. A load too fast to observe that leaves
the list unchanged ends as `unavailable`, never as a stale answer.

`menu.call` must end in `set_formurl` or a name like open/menu/move/goto/link, and
`menu.search` in a name like search/retrieve/inquire/select/query: the same lists the
probes offer, held again on every read.

Time bound: `vault-request` runs the request through `capture()`, which SIGKILLs the
helper's process group 30 s after starting it (any output after that is an
`execution` refusal). The helper therefore takes one end time when it starts: the
read (tab open, page, menu, search, list) must finish by start + 20 s. Every wait,
the tab-open request, the CDP connect and every CDP call (enable, navigate, each page
evaluation) is clipped to that end and refused once it has passed, and the chained
steps check it between them. A read with less than 2 s left opens no tab. Past the
end only the tab close (2 s) remains, so the helper ends by about 22 s with its tab
closed and the tunnel stopped, and answers the fixed `unavailable`. Owner check, VPN
check and tunnel run before the read inside the same 20 s.

The read never types, fills a form or submits, and its only click is one on the work portal's own MIS
launch link (below). These end the read with the fixed code
`owner_auth_required` and close the tab: a fully loaded page other than the exact list
URL that persists for four polls (about 1 s; a transient SSO hop that returns to the
list is tolerated), a password field, any JavaScript dialog (session-expired or
sign-in prompt) and an HTTP 401/407 on the page. The policy `url` should be
redirect-free when signed in; the installer's probe confirms that, because it loads
the same URL with the same rule. The owner message is still consumed before the read
starts (ledger unchanged), so a read that ends here needs a fresh owner message.

The read itself never signs in. MIS opened directly has no session of its own: the work
portal gives it one when it launches MIS (MooDori's card-1124 record, 2026-11-27). So on
`owner_auth_required` the read, in a tab of its own, opens the portal main page (the
keeper's SSO session) and clicks its `통합지급신청서` link once, as MooDori did; that opens
a new window through MIS's SSO hand-off (`passni5/sso/ssoLogin.jsp` to `nxui/kimmis/`).
Once that window reaches the MIS app, every window the read opened is closed and it
reads once more, on a fresh 20 s budget. Edge's targets are listed only to find that
window; the owner's tabs are never attached to or closed. If the portal page itself asks
for a sign-in (nothing clicked), the read first asks the keeper once for its company SSO
login (moodori-vpn-keep README, "Company SSO login") through `state/vpn-keep/sso-request`,
waits up to 100 s, and only on `ok` launches. At most one click per read; a sign-in
again, no MIS window within the budget, or any other answer stays
`owner_auth_required`. The read never sees the account. The request's vault-request
`timeout` is 1800 s: on demand the waits for the VPN (240 s, twice when it was just cut), one read, the launch, the keeper's wait (240 s), the launch and one read more. A list whose row count does not equal its server total
within the wait is `unavailable`.

Returns only `{status,date}` (status and row business date) or `{count,date}`
(observation date UTC), never a row, person, document ID, owner message, helper
error text or browser session. Failures print `{"error": "keeper_busy" |
"vpn_unavailable" | "owner_auth_required" | "unavailable"}` and exit nonzero.

## Site policy (private, not part of the release)

`/etc/dori-vault/mis-status.json`, root:dori-vault 0640. It contains no password or
key. Keys: `guild` (owner guild ID), `url` (exact HTTPS list URL as the address bar
shows it after loading), `dataset` and `total` (arrays of property names from the
Nexacro application to the list dataset and to its server-reported total),
`ownerColumn`, `ownerValue`, `idColumn`, `stateColumn`, `dateColumn`, `mapping`
(site state label to draft/pending/in_progress/completed/returned/withdrawn),
`menu` (optional, see above: `{"call": [...property path], "arg": "menu id or form
path", "search": [...property path]}`), `queries` (map keyed by random references). For `kind:"document"`, set `key` to the
exact request ID and `owner_text` to the expected owner instruction. For
`kind:"count"`, use `status` and inclusive `from`/`to` ISO business dates instead of
`key`. Counts apply to the configured list only; describe its scope and dates in
`owner_text`. Phase 1's `target` and `stamp` keys are gone.

Bind only to a **complete, unfiltered owner list for the approved scope**. `total`
must be the independent server-reported total, not the rendered page length, and
should be unset until the list has loaded. Do **not** put site data, personal
identifiers or real fixtures in the fork.

### Structure probe (root/vault only)

`mis-status.ts --menu-tree <url>` and `mis-status.ts --probe <url> [<call> <arg> [<search>]]` run
only as the vault UID (the request allowlist admits only a 32-hex reference first, so
a lane cannot reach them). Under the same lock each opens its own tab and loads the
URL with the same sign-in refusal.

`--menu-tree` prints the app's menu: the rows (5000 at most) of tables that have a menu or program id, a
label (column named like `MENU_NM`/`MNU_NAME`/`PGM_NM`) and another form column with unique ids,
keeping only rows whose form value names a Nexacro form (labels are UI names), and the property paths that can open a form: frames with
`set_formurl` and app functions named like open/menu/move/goto/link (write-named ones
dropped). Root picks the list's row and how to open it from this output.

`--probe`, given the chosen `<call>` (dot-joined path) and `<arg>`, first opens that
form the same way the read will and, given `<search>`, calls that search as soon as
the opened form has it, then prints only:
dataset property paths with row counts; column IDs with declared type and size and
the **type and length** of the first row's value; grid-to-dataset bindings; paths of
integer properties that equal a dataset's row count (`rows_of`, never the value);
paths of search-like functions (search/retrieve/inquire/select/query, write-named ones
dropped) for the optional `menu.search`.

Both probes stop scanning 3 s before the read's end time and return what they found:
a page without a recognisable menu table gives an empty menu tree (the installer then
keeps the page itself as the list), and a list that is still empty gives its
structure with 0 rows.
Property names that are not identifiers or contain five or more digits are dropped,
and the output is rebuilt outside the page from those shapes only. No cell value,
name, document ID or URL is printed.

**MIS app URL: `https://mis.kimm.re.kr/nxui/kimmis/indexQ.jsp`** (2026-12-10). With the session the
portal's launch sets, `index.jsp` raises "잘못된 접근 경로입니다." and leaves MIS for the portal, so its
probe always ends `owner_auth_required`. `indexQ.jsp` loads the app with that session in any tab of
our own, but its menu tables are empty: its program table (`gds_pgm`: `PGM_ID`, `PGM_NM`,
`LINK_PATH`) lists the forms, and the app opens one only from its own `target` parameter. So for an
`indexQ.jsp` URL the installer picks the program (the defaults' `menu.form`, also as
`mis.<form>`, else `menu.label`, else the owner's confirmed pick) and uses
`indexQ.jsp?target=<form>` as the list URL with no menu call; the read loads that URL and nothing
else. Other URLs keep the menu path above.

## Owner root line

The installer `root-vault-mis-status-v2-1.py` (replaces v2, which was never installed)
does everything in one line: install, restart the keeper, run the menu-tree probe
(saved root-only 0600 as `mis-menu-tree.json`), let the owner filter the menu by label,
pick the list's row and the opening call and confirm it with `y` (a frame's
`set_formurl` gets the row's form path, an app open function its menu id), probe the
opened form (`mis-probe.json`, 0600) and let the owner pick the search call the list
needs (empty = none, the default). With a search, the structure probe runs again with
it (`mis-probe-search.json`), so a list that fills only after its search can be
configured. Then the installer writes the policy after the owner picks the dataset,
total and four columns from the printed column map, types his own owner-column value (not
echoed) and the state labels, and confirms with `y`. Answering nothing at the menu prompt keeps the page itself as the list. Existing `guild` and `queries`
are kept. Run it on a weekday inside the keep window while the VPN is up; otherwise
it stops after installing and prints the `--probe` line to run later.

```sh
sudo bash -c 'set -e; c=<merged commit>; g="git -c safe.directory=* -C /home/oriclaw/.dori/extras"; d=$(mktemp -d /root/mis-v2-1.XXXXXX); cd "$d"; for f in setups/vault-request/{root-vault-mis-status-v2-1.py,mis-request.json,mis-owner-read} skills/dori-mode/setups/moodori-vpn-keep/{keep.ts,vault-edge.ts,mis-status.ts}; do $g show "$c:$f" > "${f##*/}"; done; $g show "$c:setups/vault-request/mis-status-v2-1.sha256" | sha256sum -c; echo "<installer sha256>  root-vault-mis-status-v2-1.py" | sha256sum -c; /usr/bin/python3 -I ./root-vault-mis-status-v2-1.py --install --url "<exact MIS app or list URL>"'
```

What it checks and does, in order:

1. Root, a fresh 0700 stage under `/root`, vault UID 994 with home 0700, its keeper
   state dir `state/vpn-keep` owned by the vault uid with mode 0700, or 0750 with group
   dori-vault (the vault user's own group, not gid 994 on ori0a83) or `oriclaw` (as both
   vault-keeper lines make it, `install -d -o dori-vault -g oriclaw -m 0750`, for the stop rows
   the lead reads; the group is looked up by name and a missing one is refused); no special
   bits; never chmodded or repaired. The exact 0700 home is what keeps that group out. These
   storage checks run before the pause marker is written, for `--install` and `--rollback`
   alike; and the
   staged payloads against the SHA-256 pins embedded in the installer (all before any
   change). Order: the combined owner line of 2026-12-09 runs **first** and re-pins the
   keeper to #605 (merge d0be5c89); this installer never does that jump itself. It
   requires exactly that keeper (`keep.ts` sha256 `1c9f0184863b...`, whole
   `/opt/dori-vault-keeper/src` tree digest `2e1bca2c...` as computed by the combined
   line's `release.py`) and refuses the old #597 keeper with "run the combined owner
   line first". It also requires the card checker pinned, `portal.mis.status` not yet
   registered and none of the new helpers present.
2. Drain: refuses if the keeper's `pauseFile` exists (a STOP is never cleared). Writes
   its own marker there, waits two intervals, and requires the running keeper's last
   journal event to be idle (`VPN_KEEP_ON`, `RELOGIN OK`, `UP after`, `GIVEUP`, `SSO_LOGIN OK`);
   otherwise it stops with "keeper is not idle ... re-run later". The marker is removed
   on every outcome while it still holds the installer's bytes, so a refused or failed
   run never leaves the keeper paused and can simply be re-run.
3. Snapshot `keep.ts` and the request config to `before-mis-status/` in the stage,
   publish `keep.ts`, `vault-edge.ts`, `mis-status.ts`, `mis-owner-read`, then add the
   request, preserving every existing name.
4. Restart the unit; require a new invocation logging `VPN_KEEP_ON` with no `ERR`,
   `STOP` or lock failure, and no TCP listener left on the old CDP port. On failure it
   restores the snapshot, restarts the previous keeper and reports both outcomes:
   `install failed: <why>; files restored; previous keeper restart: ok` or
   `... FAILED (<why>); run: systemctl restart dori-vault-vpn-keep.service`.
5. Wait up to 3 minutes for the keeper's readiness permit, then run the menu-tree
   probe, the menu choice, the structure probe on the chosen form (both probes as the
   vault user, saved 0600) and the policy writer.

A stop prints the step and the check, never a value:
`mis-status v2.1 stopped at <arguments|preflight|pause|drain|apply|remove|restart|probe>: <check>`,
e.g. `... stopped at preflight: vault state dir must be owned by dori-vault with mode 0700, or
0750 with group dori-vault or oriclaw`. An unexpected OSError or JSON parse error shows its type and at
most the first 80 characters of its message; any other shows its type only.

### One Y with a defaults file

`--install --url U --defaults <name>.json` (and the same on `--probe`) reads a root-only
JSON object staged next to the installer and pinned by the owner line. It keeps site data
out of the release. Keys:
- `menu`: `{form, label, search?}`. `search` is a dot path, used only if the opened form
  offers that call (then the list is probed again after it).
- `columns`: per role (`ownerColumn`, `idColumn`, `stateColumn`, `dateColumn`) a list of
  candidate column ids.
- `mapping`: site state label to state.
- `guild`.
- `ownerValue` (optional): the owner's value in the owner column. The installer passes it
  to the list probe on stdin (never argv). The probe answers only which column ids hold it
  in some row, never the value or a row.

After the menu-tree probe and the list probe, the installer settles each of these, or
gives up when any is missing or ambiguous:
- the one menu row (form path first, else label) and the one call that opens it,
- the one dataset that has rows and in which every role finds its own candidate id (four
  distinct columns). A list still empty after opening is never settled, since it may fill
  only after a search. An owner candidate holding the staged value wins; the one column
  holding it counts only when no candidate is present.
- that dataset's one server total,
- the mapping and the guild (an existing policy's guild wins).

It prints that summary (no list value) and asks once `이대로? [Y/n]`. Enter or `y` writes
the policy. The owner column is the candidate the probe found holding `ownerValue` (or the
one column that holds it). When the value was found there, nothing else is typed. When it
was not, or none is staged, the owner value is the one typed answer (hidden). `n`, or anything unsettled, falls back to the field-by-field prompts
below, unchanged.

Re-run the probe and policy writer alone (pins of the installed files are checked):
`/usr/bin/python3 -I ./root-vault-mis-status-v2-1.py --probe --url "https://mis.kimm.re.kr/nxui/kimmis/indexQ.jsp"`
from the same stage. After installation the first operator check should select the
owner's specified external-activity application in private; do not paste the real
ID/result into the PR.

Rollback: `/usr/bin/python3 -I ./root-vault-mis-status-v2-1.py --rollback` from the install's
stage. Same pause marker and drain as the install, then `remove()`, then a verified restart
on #605. It refuses while portal reads v3's
lookups are registered (roll portal v3 back first), when an installed file is no longer
this release's (a later keeper change is never reverted) or the stage snapshot is not the
#605 `keep.ts`, all before its first write; removes only `portal.mis.status` from
the config as it is now, so every key another line added after the install stays;
restores `before-mis-status/keep.ts` and removes `vault-edge.ts`, `mis-status.ts` and
`mis-owner-read`, putting all of it back if one of those writes fails; delete
`/etc/dori-vault/mis-status.json` if the
read should stop entirely. The saved `before-mis-status/requests.json` is only the
installer's own in-run undo. Preserve all pause/approval state; never undo or restart
someone else's transaction.
