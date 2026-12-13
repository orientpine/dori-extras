#!/bin/bash
set -euo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
umask 077
qa=/home/oriclaw/.dori/qa/dori-one-lead-migrate
src=$qa/gate-client-src/skills/dori-mode/setups/egress-gate
base=/var/backups/dori-gate-picks
gate_sha=546b7cf7a62f99c47ed99277017fcae109417e2b1d031ff45be4c4ecb332ebd1
test_sha=1d7deb93d09bbcd7ff3cd0cdab872296b1d4cf6e1900ef0173022ab38f135dd2
ctl_sha=1aebac59669c4d67a648c31eb01a55c871ef30cc34d3d31f478fa0e6dcc80bd0
undo_sha=1d7835ea83561b6b08a8328001fa9d58456cadf1def4e9a0b53ad93f4181e093
check() { printf '%s  %s\n' "$1" "$2" | sha256sum --check --status; }
case "${1:---dry-run}" in
  --dry-run)
    check "$gate_sha" "$src/gate.py"; check "$test_sha" "$src/test_gate.py"
    check "$ctl_sha" "$src/gatectl.py"
    check "$undo_sha" "$src/migrations/one-lead/root-gate-rollback.sh"
    echo 'APPLY: candidate pins OK; real apply requires identical payloads from local merged main.'
    echo 'One backup and restart: enable intake_picks and pick_clients=[1001]; admit 1001 alongside 1005 to clients.'
    echo 'No admin, token-client or firewall edits. Check both clients, proofless write rejection, pick route and receipts; rollback on failure.'
    exit 0;;
  --apply) ;;
  *) exit 2;;
esac
[[ $EUID == 0 && $# == 1 ]]
cd /
exec 9>/run/dori-gate-picks.lock
flock -n 9
[[ $(id -u oriclaw) == 1001 && $(id -u yoodori) == 1005 && $(systemctl show dori-gate -p User --value) == dori-gate ]]
systemctl is-active --quiet dori-gate
check 4a278db9410344228afcf705e2e8c608a59257def3edcd35e5fb1ed15b61e48d /opt/dori-gate/gate.py
check "$ctl_sha" /opt/dori-gate/gatectl.py
stage=$(mktemp -d /run/gate-picks.XXXXXXXX)
armed=0
partial=0
finish() {
  rc=$?
  trap - EXIT HUP INT TERM
  if ((armed)); then
    echo 'VERIFY FAILED: rolling back.' >&2
    /bin/bash "$base/rollback.sh" --locked || echo "ROLLBACK FAILED: inspect $base." >&2
    rc=1
  elif ((partial)); then
    rm -rf -- "$base"
  fi
  rm -rf -- "$stage"
  exit "$rc"
}
trap finish EXIT
trap 'exit 1' HUP INT TERM
# Root never executes or hashes twice-opened lane-owned code. Read once AS the lane, verify the private copies.
as_lane=(setpriv --reuid=oriclaw --regid="$(id -g oriclaw)" --init-groups --no-new-privs)
merged=/home/oriclaw/.dori/src
merge_commit=$("${as_lane[@]}" /usr/bin/git -C "$merged" rev-parse --verify 'refs/heads/main^{commit}')
stage_file() {
  "${as_lane[@]}" /usr/bin/git -C "$merged" cat-file blob "$merge_commit:skills/dori-mode/setups/egress-gate/$1" >"$stage/$2"
  check "$3" "$stage/$2"
}
stage_file gate.py gate.py "$gate_sha"
stage_file gatectl.py gatectl.py "$ctl_sha"
cmp -s "$stage/gatectl.py" /opt/dori-gate/gatectl.py
stage_file test_gate.py test_gate.py "$test_sha"
stage_file migrations/one-lead/root-gate-rollback.sh rollback.sh "$undo_sha"
# The separately reviewed full-client grant must itself be on main, not merely the gate payloads from #591.
stage_file migrations/one-lead/root-gate-apply-v4.sh apply.sh "$(sha256sum -- "$0" | cut -d' ' -f1)"
cfg=/etc/dori-gate/config.json
[[ ! -L $cfg && $(stat -c %u "$cfg") == 0 ]]
cp --preserve=all "$cfg" "$stage/original.json"
cp --preserve=all "$stage/original.json" "$stage/config.json"
/usr/bin/python3 -I - "$stage/config.json" "$stage/status" <<'PY'
import json, os, pathlib, sys
from pwd import getpwnam, getpwuid
p, status = map(pathlib.Path, sys.argv[1:])
c = json.loads(p.read_bytes())
proof = c["owner_proof"]
def require(ok):
    if not ok:
        raise SystemExit("Unsafe or unexpected gate configuration; no live change.")
require(isinstance(c["clients"], list) and all(type(u) is int for u in c["clients"]) and 1005 in c["clients"])
require(proof.get("pick_clients", []) in ([], [1001]))
# Step C owns both keys and requires them to be absent when it starts. Never reset an existing grant.
require("workspace_mcp" not in c and "mcp" not in c.get("grants", {}))
require(c["listen"]["google"] == 3129 and c["listen"]["discord"] == 3130 and c["admins"])
require(proof.get("card_answers", True) is not False and proof.get("card_answer_words", [1]))
require(c.get("discord_api_base", "https://discord.com/api/v10") == "https://discord.com/api/v10")
require(proof.get("gateway_url", "wss://gateway.discord.gg/?v=10&encoding=json")
        == "wss://gateway.discord.gg/?v=10&encoding=json")
state = pathlib.Path(c["state"])
require(state.is_absolute() and state.is_dir())
token = pathlib.Path(proof["token_file"])
require(token.is_absolute() and token.is_file())
protected = [state, state/"card-receipts.jsonl", token, pathlib.Path("/etc/dori-gate/config.json"),
             pathlib.Path("/opt/dori-gate/gate.py"), pathlib.Path("/opt/dori-gate/gatectl.py")]
# Check effective access (including ACLs and replaceable parents), not just mode bits.
pid = os.fork()
if not pid:
    account = getpwnam("oriclaw")
    os.initgroups(account.pw_name, account.pw_gid)
    os.setgid(account.pw_gid); os.setuid(account.pw_uid)
    os._exit(int(any(os.access(x, os.W_OK) for f in protected for x in (f, *f.parents))))
require(os.waitpid(pid, 0)[1] == 0)
require(all(not x.is_symlink() for f in protected for x in (f, *f.parents)))
custodians = {0, getpwnam("dori-gate").pw_uid}
require(all(x.stat().st_uid in custodians for f in protected for x in (f, *f.parents) if x.exists()))
proof["intake_picks"] = True
proof["pick_clients"] = [1001]
if 1001 not in c["clients"]:
    c["clients"].append(1001)
p.write_text(json.dumps(c, indent=2, ensure_ascii=False) + "\n")
admin = 0 if 0 in c["admins"] else c["admins"][0]
status.write_text(f'{int(admin)} {getpwuid(admin).pw_gid} {int(c["listen"]["google"])}\n')
PY
read -r admin gid port <"$stage/status"
# Never put configuration or secrets in the publicly traversable fixture directory.
mkdir -m 700 "$base" # existing backup is never overwritten
partial=1
mkdir "$base/etc" "$base/opt" "$base/new"
cp -a /etc/dori-gate "$base/etc/"
cp -a /opt/dori-gate "$base/opt/"
install -m 700 "$stage/rollback.sh" "$base/rollback.sh"
cp -a "$stage/config.json" "$base/new/config.json"
install -m 644 "$stage/gate.py" "$base/new/gate.py"
cmp -s "$cfg" "$base$cfg"
cmp -s "$cfg" "$stage/original.json" || { echo 'Config changed since staging; no live changes made.' >&2; exit 1; }
touch "$base/ready"
armed=1
partial=0
for file in /opt/dori-gate/gate.py "$cfg"; do
  tmp=$(mktemp "${file%/*}/.gate-apply.XXXXXXXX")
  cp --preserve=all "$base/new/${file##*/}" "$tmp"
  mv -Tf "$tmp" "$file"
done
systemctl restart dori-gate
invocation=$(systemctl show -p InvocationID --value dori-gate)
[[ $invocation =~ ^[a-f0-9]{32}$ ]]
(
  # Replay the latest matching entry if READY already happened, otherwise follow this invocation.
  exec {feed}< <(exec journalctl -q --no-pager -n 1 -f -o cat "_SYSTEMD_INVOCATION_ID=$invocation" MESSAGE=GATE_GATEWAY_READY)
  follower=$!
  trap 'kill "$follower" 2>/dev/null || :; wait "$follower" 2>/dev/null || :' EXIT
  IFS= read -r -t 30 -u "$feed" entry && [[ $entry == GATE_GATEWAY_READY ]]
)
setpriv --reuid="$admin" --regid="$gid" --clear-groups /usr/bin/python3 -I /opt/dori-gate/gatectl.py --port "$port" status >/dev/null 2>&1
/usr/bin/python3 -I -c 'import json,sys; c=json.load(open(sys.argv[1])); sys.exit(int("workspace_mcp" in c or "mcp" in c.get("grants", {})))' "$cfg"
# Verify the running router, not just the on-disk config. An MCP GET cannot invoke a tool.
setpriv --reuid=yoodori --regid="$(id -g yoodori)" --init-groups --no-new-privs \
  /usr/bin/curl -q --noproxy '*' --silent --show-error --max-time 5 --write-out '\n%{http_code}' \
  "http://127.0.0.1:$port/gmailmcp.googleapis.com/mcp/v1" |
  /usr/bin/python3 -I -c 'import json,sys; b,s=sys.stdin.read().rsplit("\n",1); sys.exit(int(s!="403" or json.loads(b)!={"error":"google-host-denied"}))'
probe() {
  setpriv --reuid="$1" --regid="$(id -g "$1")" --init-groups --no-new-privs \
    /usr/bin/curl -q --noproxy '*' --silent --show-error --max-time 15 \
    -X "$2" --write-out '\n%{http_code}' "$3" |
    /usr/bin/python3 -I -c 'import json, sys; body, status = sys.stdin.read().rsplit("\n", 1)
sys.exit(0 if status == sys.argv[1] and json.loads(body) == json.loads(sys.argv[2]) else 1)' "$4" "$5"
}
# An expired id cannot emit a callback; the denial proves the request reached the pick verifier.
probe oriclaw POST 'http://127.0.0.1:3130/_gate/fork-picks/1' 403 '{"error":"card-pick-expired"}'
for account in oriclaw yoodori; do
  # Request only the response type, not IDs, titles, event contents or mail.
  probe "$account" GET "http://127.0.0.1:$port/www.googleapis.com/calendar/v3/users/me/calendarList?maxResults=1&fields=kind" 200 '{"kind":"calendar#calendarList"}'
  probe "$account" POST "http://127.0.0.1:$port/www.googleapis.com/calendar/v3/calendars/primary/events" 403 '{"error":"owner-message-required"}'
done
mkdir "$stage/fixture"
install -m 644 /opt/dori-gate/gate.py "$stage/fixture/gate.py"
install -m 644 "$stage/test_gate.py" "$stage/fixture/test_gate.py"
rm "$stage/original.json" "$stage/config.json" "$stage/status"
chmod 711 "$stage" "$stage/fixture"
unshare --net /bin/bash -ec '
  ip link set lo up
  exec setpriv --reuid=nobody --regid="$(id -g nobody)" --clear-groups --no-new-privs \
    /usr/bin/python3 -IB "$1/test_gate.py" GateTests.test_intake_pick_basis \
      GateTests.test_the_gateway_session_identifies_and_records_each_tap GateTests.test_calendar_insert_from_legacy_owner_card_receipt \
      GateTests.test_pick_waits_share_dispatch_and_bound_parked_connections \
      GateTests.test_full_client_cutover_retains_reads_but_not_write_authority
' fixture "$stage/fixture" >/dev/null 2>&1
systemctl is-active --quiet dori-gate
[[ $(systemctl show -p InvocationID --value dori-gate) == "$invocation" ]]
armed=0
echo "VERIFIED: gateway ready, gatectl and receipts OK, 1001 pick route OK, both client reads passed and proofless writes refused. Backup: $base"
