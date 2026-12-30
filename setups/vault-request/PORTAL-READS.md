# Vault IRIS and company reads (read-only, phase 2)

Two read requests on the `portal.mis.status` pattern (`MIS-STATUS.md`), through the usual
`sudo -n -u dori-vault -- /usr/local/bin/vault-request` entry point:

- `portal.iris.lookup <32-hex query reference> <channel/message>`: one IRIS project's
  period (`start`, `end`), `evaluation`, `budget` and annual-report (`report`) status, and
  `due` dates.
- `portal.company.lookup <32-hex query reference> <channel/message>`: the company board
  notice list (titles and dates), the regulation/document library looked up by title
  (titles and dates), and education status (`required_hours`, `done_hours`, `state`,
  `due`).

The reference selects **one immutable, root-reviewed private query**. No URL, selector,
search text or filter comes from the command line. Writes (draft, submit, sign, enrol,
complete a course) are out of scope and not registered.

## Owner message and ledger

`portal-owner-read` applies the MIS rule unchanged (it calls `mis-owner-read`'s
`matches`): the original, unedited, human Discord message of the owner in an allowed
channel of the policy guild, exact per-query `owner_text`, at most 15 minutes old. The
query must belong to the request that names it (`portal.iris.lookup` only reads source
`iris`; `portal.company.lookup` only `board`, `library`, `education`). The message ID is
consumed in the account's one locked, fsynced replay ledger (shared with MIS and cards)
**before** the read. A busy keeper, DOWN link, sign-in screen or unavailable page after
that needs a fresh owner message.

## How a read touches the browser

Exactly as MIS: under the keeper's Edge lock, the read opens **its own** tab
(`PUT /json/new?about:blank` on the keeper-private socket), navigates it to the source
`url` (or the query's same-origin `url`), reads the configured columns and closes that
tab. It never lists, attaches to, reloads or closes another tab. It reuses #607's
`ownTab`, `load` and `pageState`, so the sign-in refusal is the same code: a loaded
page other than the exact URL that persists for 4 polls (a short SSO hop that returns
is tolerated), a password field, any JavaScript dialog and an HTTP 401/407 on the page
end the read with `owner_auth_required` and close the tab. The read types, clicks and
submits nothing. As for MIS, a read that meets the sign-in asks the keeper once for its
company SSO login and, only on `ok`, reads once more (the requests' `timeout` is 2700 s
for that and, on demand, the waits for the VPN). Pages the SSO login does not open, such as IRIS pages that need the owner's
certificate or simple authentication, still answer `owner_auth_required` until he signs
in himself in that Edge.

Pages are either a Nexacro application (dataset plus server total, as MIS) or an HTML
table. An HTML table page is ready only when every row past its header has the configured
cell count, or the single row left is exactly the policy's `empty` line (the page's
no-results text). Any other one-cell row, such as an AJAX "loading" placeholder, keeps
the read waiting. If it never resolves, the read ends `unavailable` at the deadline,
never as an empty list. Without an `empty` line in the policy, an empty table is
always `unavailable`.

A table page shows one page of results and has no server total, so:
- list answers say `"complete": false` (first page only); Nexacro lists say `true`;
- a table-mode record lookup whose key is not on that page is `unavailable`, not
  `not_found`. Only a Nexacro list checked against its server total can answer
  `not_found`.

## Answers

Rebuilt outside the page from typed values only:

- record: `{"fields": {...}, "as_of": "YYYY-MM-DD"}`. Dates are ISO (a "2024.04.01 ~
  2026.12.31" cell gives `start` the first date and `end` the last); states are mapped
  through the policy to `planned|active|closed|not_started|draft|submitted|pending|`
  `in_progress|returned|accepted|completed|open`; hours are numbers 0..9999 with at most
  two decimals; `title` is the row title (at most 200 characters).
- list: `{"rows": [{"title", "date"}], "count", "complete", "as_of"}`, newest first,
  at most the query's `limit` (1..20) rows; `count` is all matching rows read.

Never a document body, attachment, person, owner value, unmapped site label, other
column or page text. An unmapped state label, an unparseable value, a row with the wrong
cell count or two records with the same key fail the read with `unavailable`. A record
key with no row is `not_found` on a Nexacro source and `unavailable` on a table source. Failures print `{"error": "keeper_busy" |
"vpn_unavailable" | "owner_auth_required" | "not_found" | "unavailable"}` and exit
nonzero.

## Site policy (private, not part of the release)

`/etc/dori-vault/portal-sources.json`, root:dori-vault 0640, no password or key:

```json
{"guild": "<owner guild id>",
 "sources": {"<iris|board|library|education>": {
   "url": "<exact https URL as the address bar shows it after loading>",
   "mode": "nexacro", "dataset": ["..."], "total": ["..."],
   "mode": "table", "table": 0, "skip": 1, "cols": 4, "empty": "<the page's exact no-results line>",
   "columns": {"<field>": "<column id | column index>"},
   "key": "<column>", "owner": {"column": "<column>", "value": "<owner's own value>"},
   "mapping": {"<site state label>": "<state>"}}},
 "queries": {"<32 random hex>": {
   "request": "portal.iris.lookup | portal.company.lookup", "source": "<source>",
   "owner_text": "<the owner's exact instruction>",
   "kind": "record", "key": "<exact row key>", "fields": ["start", "end", "report"],
   "kind": "list", "limit": 10, "match": "<title text>", "from": "YYYY-MM-DD", "to": "YYYY-MM-DD",
   "url": "<optional same-origin URL, e.g. the library's search result page>"}}}
```

(Use one `mode` block per source and one `kind` block per query.) Fields allowed per
source: `iris` title/start/end/due/evaluation/budget/report; `board` and `library`
title/date; `education` title/date/due/state/required_hours/done_hours. Use unique
`owner_text` per query and never change a query's meaning in place. Both
`portal-read.ts` (its exported `plan` gate) and `portal-owner-read` refuse a query whose
source is missing or invalid **before** the owner message is consumed, so a broken policy
entry never spends a message. Do **not** put site
data, personal identifiers or real fixtures in the fork.

### Structure probe (root/vault only)

`portal-read.ts --probe <url>` runs only as the vault UID (both request allowlists put a
fixed group word first, so a lane cannot reach it). Under the same lock it opens its own
tab and loads the URL with the same sign-in refusal. For a Nexacro page it then runs
#607's masked dataset probe in a tab of its own. For an HTML page it prints per table
only the row count, header row count, column count and, per column of the first data
row, the header **length** and the value's **shape** (`empty|date|number|text`) and
length. No cell value, header text, name, document ID or URL is printed. On stdin it may
get `{labels, owner}`: per column it then also names which label key the header equals,
and per table (or Nexacro dataset) which column indexes (ids) hold the owner value in
some row, never the value itself.

## Owner root line

Run after the MIS v2.1 line (#609). `root-vault-portal-reads-v3.py` requires v2.1's
installed state: it loads the staged `root-vault-mis-status-v2-1.py` only if its sha256 is
the pinned one and then uses v2.1's own pins for the installed `keep.ts`, `vault-edge.ts`, `mis-status.ts`,
`mis-owner-read`, the card checker and the registered `portal.mis.status`. It refuses if
the new requests or files already exist. It publishes `portal-read.ts` and
`portal-owner-read`, then adds both requests to the config, keeping every existing
request. No keeper drain or restart is needed: the keeper never loads these files. It
then waits up to 3 minutes for the keeper's readiness permit and, for each source
given, probes the page (saved root-only 0600 as `probe-<source>.json` in the stage) and
writes that source's policy only after the owner picks the list and columns from the
masked shapes, types the table's no-results line, his own owner-column value (not
echoed) and the state labels, and confirms with `y`. A source whose probe fails, or for
which an answer is invalid, is reported as `<source>: policy not written` and the others
continue. Re-run that source with `--probe`. Before any write, `--install` also
re-checks that every directory it writes under is root-owned and not group- or
world-writable, as v2 does.

```sh
sudo bash -c 'set -e; c=<merged commit>; g="git -c safe.directory=* -C /home/oriclaw/.dori/extras"; d=$(mktemp -d /root/portal-v3.XXXXXX); cd "$d"; for f in setups/vault-request/{root-vault-portal-reads-v3.py,root-vault-mis-status-v2-1.py,mis-request.json,portal-request.json,portal-owner-read} skills/dori-mode/setups/moodori-vpn-keep/portal-read.ts; do $g show "$c:$f" > "${f##*/}"; done; $g show "$c:setups/vault-request/portal-reads-v3.sha256" | sha256sum -c; echo "<installer sha256>  root-vault-portal-reads-v3.py" | sha256sum -c; /usr/bin/python3 -I ./root-vault-portal-reads-v3.py --install --iris "<IRIS list URL>" --board "<board list URL>" --library "<library list URL>" --education "<education status URL>"'
```

Any subset of `--iris`, `--board`, `--library`, `--education` may be given. With none,
the installer asks for each page's URL (empty skips that source), so a pasted line carries
no site address.

### One Y with a defaults file

`--defaults <name>.json` reads a root-only JSON object staged next to the installer and
pinned by the owner line (the same loader as MIS v2.1). It keeps site data out of the
release. Keys:
- `guild`.
- `sources.<source>`: `url`; `columns` (per field, extra header labels for a table or column
  ids for a Nexacro page); `key` (column ids); `empty` (the no-results line); `mapping`;
  `owner` (owner-column candidates: header labels or column ids); `ownerOnly: true` only for
  a page that never lists other people's rows.

With no URL arguments:
1. Every source with a default `url` is probed. A table probe is given the candidate
   header labels per field: the installer's generic list headers (제목, 등록일, 이수시간…)
   plus the defaults, on the probe's stdin (never argv). It reports only which field each
   header equals, never header text. A state field needs a mapping of 1-200 character labels
   (whitespace runs collapsed, as the read does) to known states; with none left the source
   is not settled. The probe also gets the owner value MIS v2.1 wrote into
   `/etc/dori-vault/mis-status.json` (stdin, never argv or a log).
2. Each source settles on the one table (or dataset with one server total) that covers the
   most of its fields:
   - board and library need title and date;
   - the title column is the record key unless the defaults name one;
   - state labels come from the defaults, else the generic words (완료, 이수, 미이수…);
   - the owner filter is the column the probe saw holding the owner value (an `owner`
     candidate first, else the one such column that is no field column). Unless the page
     is marked `ownerOnly`, a source without one is not settled;
   - a Nexacro dataset needs rows (one that fills only after a search is not settled).
3. One summary lists every source: settled, page not recognised, probe failed, or no
   address. The installer asks once `이대로? [Y/n]`. Enter or `y` writes all settled sources
   in one write and keeps other sources and queries. Every settled line says
   `owner filter=column <c> (value hidden)` or `owner filter=no (owner-only page)`.
4. A probed source left unsettled goes field by field after Y; `n`, or nothing settled,
   goes field by field for every probed page. A source without a default address stays
   skipped and is never asked for. Re-run the
probes and policy writer alone, from the same stage (pins of the installed files are
checked): replace `--install` with `--probe`. Query references are then added by root
to `queries` as for MIS.

Rollback: remove only `portal.iris.lookup` and `portal.company.lookup` from the config as
it is now (every other key stays; `before-portal-reads/requests.json` is only the
installer's own in-run undo), remove `portal-read.ts` and `portal-owner-read`, and delete
`/etc/dori-vault/portal-sources.json` if the reads should stop entirely. MIS v2.1 is
untouched by both install and rollback; its own rollback refuses while these lookups remain.
A stop prints `portal reads v3 stopped at <start|preflight|apply|probe>: <check>`.

Each read (and each probe) has one 20 s budget from the helper's start, the same as
`mis-status.ts`: every CDP call is clipped to it, a read with under 2 s left does not open
a tab, and a probe stops scanning 3 s before the end and reports what it found. A Nexacro
page's dataset probe is #609's `probeRead` on the remaining budget. Menu navigation inside
a single-page app (#609's `menu`) is not used for these sources yet.
