#!/bin/bash
# Owner Q850 pick 2 and lead decisions 2026-12-09 ("불필요한 제약 걸지마"): writes in the owner's own accounts need no
# owner command, owner card answers from ZzangDori's or the gate's cards count, late button answers are held for, and
# /_gate/ask has no per-minute limit. Outbound approval cards and limits.deletes_per_hour are untouched.
set -euo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
umask 077
base=/var/backups/dori-gate-unlimit-v6
live_sha=786cd1310f1ccb1b64c413112d436281cde82a912c96bfbcfb35164872e7f71f
gate_sha=c9aac19744eb6eedbd815f03d2f528e1e60234391f37c937a5e023735b813072
test_sha=b0015f32d1822f9e58afda92a8a5b0829a695f6f7e9a020de20144f488bd855e
undo_sha=2baa4993baf1185c83873468992741eff5b63ffd109afa5831dad8a04f19760c
card_bot=1555209184281100320
check() { printf '%s  %s\n' "$1" "$2" | sha256sum --check --status; }
src=$(cd -- "$(dirname -- "$0")" && pwd -P)
[[ -f $src/gate.py ]] || src=$(cd -- "$src/../.." && pwd -P)
undo=$src/root-gate-rollback-v6.sh
[[ -f $undo ]] || undo=$src/migrations/one-lead/root-gate-rollback-v6.sh
shape() {
  /usr/bin/python3 -I - /etc/dori-gate/config.json <<'PY'
import json, sys
def walk(value, path):
    if isinstance(value, dict):
        for key in value:
            walk(value[key], f"{path}.{key}" if path else key)
    elif isinstance(value, list):
        kinds = sorted({type(v).__name__ for v in value})
        print(f"SHAPE {path} list[{len(value)}] {','.join(kinds)}")
    elif isinstance(value, bool) or value is None:
        print(f"SHAPE {path} {json.dumps(value)}")
    elif isinstance(value, (int, float)):
        print(f"SHAPE {path} number {value}")
    else:
        print(f"SHAPE {path} {type(value).__name__}")
walk(json.load(open(sys.argv[1])), "")
PY
}
case "${1:---dry-run}" in
  --dry-run)
    check "$gate_sha" "$src/gate.py"; check "$test_sha" "$src/test_gate.py"; check "$undo_sha" "$undo"
    echo 'APPLY: pins OK. One backup and restart: new gate.py; owner_proof.card_bots += ZzangDori, card_wait_read_seconds 120.'
    echo 'No firewall, client, admin, token or limits edits. Verify, then rollback on any failure.'
    exit 0;;
  --shape) [[ $EUID == 0 ]]; shape; exit 0;;
  --apply) ;;
  *) exit 2;;
esac
[[ $EUID == 0 && $# == 1 ]]
cd /
shape
exec 9>/run/dori-gate-unlimit.lock
flock -n 9
[[ $(systemctl show dori-gate -p User --value) == dori-gate ]]
systemctl is-active --quiet dori-gate
check "$live_sha" /opt/dori-gate/gate.py || { echo 'REFUSE: live gate.py is not the expected #604 build; nothing changed.' >&2; exit 1; }
[[ ! -e $base ]] || { echo "REFUSE: $base already exists; nothing changed." >&2; exit 1; }
stage=$(mktemp -d /run/gate-unlimit.XXXXXXXX)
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
trap 'echo "STEP FAILED at line $LINENO" >&2' ERR
for name in gate.py test_gate.py; do install -m 644 "$src/$name" "$stage/$name"; done
install -m 700 "$undo" "$stage/rollback.sh"
check "$gate_sha" "$stage/gate.py"; check "$test_sha" "$stage/test_gate.py"; check "$undo_sha" "$stage/rollback.sh"
cfg=/etc/dori-gate/config.json
[[ ! -L $cfg && $(stat -c %u "$cfg") == 0 ]]
cp --preserve=all "$cfg" "$stage/original.json"
cp --preserve=all "$stage/original.json" "$stage/config.json"
/usr/bin/python3 -I - "$stage/config.json" "$stage/status" "$card_bot" <<'PY'
import json, pathlib, sys
from pwd import getpwuid
p, status, bot = pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2]), sys.argv[3]
c = json.loads(p.read_bytes())
proof = c["owner_proof"]
if not (isinstance(c["clients"], list) and c["admins"] and isinstance(proof, dict)
        and c["listen"]["google"] == 3129 and c["listen"]["discord"] == 3130 and str(c["owner_id"]).isdecimal()):
    raise SystemExit("Unexpected gate configuration; no live change.")
bots = [str(b) for b in proof.get("card_bots", [])]
proof["card_bots"] = bots + [bot] * (bot not in bots)
proof["card_wait_read_seconds"] = 120
p.write_text(json.dumps(c, indent=2, ensure_ascii=False) + "\n")
admin = 0 if 0 in c["admins"] else c["admins"][0]
status.write_text(f'{int(admin)} {getpwuid(admin).pw_gid} {int(c["listen"]["google"])}\n')
deletes = (c.get("limits") or {}).get("deletes_per_hour")
print(f"CONFIG owner_proof.card_bots={len(proof['card_bots'])} card_wait_read_seconds=120 limits.deletes_per_hour kept={deletes}")
PY
read -r admin gid port <"$stage/status"
mkdir -m 700 "$base"
partial=1
mkdir -p "$base/etc/dori-gate" "$base/opt/dori-gate" "$base/new"
cp --preserve=all "$cfg" "$base$cfg"
cp --preserve=all /opt/dori-gate/gate.py "$base/opt/dori-gate/gate.py"
install -m 700 "$stage/rollback.sh" "$base/rollback.sh"
cp --preserve=all "$stage/config.json" "$base/new/config.json"
install -m 644 "$stage/gate.py" "$base/new/gate.py"
cmp -s "$cfg" "$stage/original.json" || { echo 'REFUSE: config changed since staging; nothing changed.' >&2; exit 1; }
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
  exec {feed}< <(exec journalctl -q --no-pager -n 1 -f -o cat "_SYSTEMD_INVOCATION_ID=$invocation" MESSAGE=GATE_GATEWAY_READY)
  follower=$!
  trap 'kill "$follower" 2>/dev/null || :; wait "$follower" 2>/dev/null || :' EXIT
  IFS= read -r -t 30 -u "$feed" entry && [[ $entry == GATE_GATEWAY_READY ]]
)
setpriv --reuid="$admin" --regid="$gid" --clear-groups /usr/bin/python3 -I /opt/dori-gate/gatectl.py --port "$port" status >/dev/null 2>&1
# Outbound stays refused on the running gate: answered by the gate itself, before any upstream.
setpriv --reuid=yoodori --regid="$(id -g yoodori)" --init-groups --no-new-privs \
  /usr/bin/curl -q --noproxy '*' --silent --show-error --max-time 15 -X POST -H 'Content-Type: application/json' \
  --data-binary '{}' --write-out '\n%{http_code}' \
  "http://127.0.0.1:$port/gmail.googleapis.com/gmail/v1/users/me/messages/send" |
  /usr/bin/python3 -I -c 'import json,sys; b,s=sys.stdin.read().rsplit("\n",1); sys.exit(int(s!="403" or json.loads(b).get("error")!="mail-send-not-here"))'
mkdir "$stage/fixture"
install -m 644 /opt/dori-gate/gate.py "$stage/fixture/gate.py"
install -m 644 "$stage/test_gate.py" "$stage/fixture/test_gate.py"
rm "$stage/original.json" "$stage/config.json" "$stage/status"
chmod 711 "$stage" "$stage/fixture"
unshare --net /bin/bash -ec '
  ip link set lo up
  exec setpriv --reuid=nobody --regid="$(id -g nobody)" --clear-groups --no-new-privs \
    /usr/bin/python3 -IB "$1/test_gate.py" \
      GateTests.test_a_write_in_the_owners_accounts_needs_no_owner_command \
      GateTests.test_outbound_writes_still_park_on_their_card_without_an_owner_command \
      GateTests.test_a_card_bots_answer_message_from_the_owners_interaction_is_owner_basis \
      GateTests.test_any_owner_answer_on_a_card_is_recorded_and_only_its_text_needs_the_unedited_card \
      GateTests.test_a_cited_open_card_is_held_until_the_owners_answer_arrives \
      GateTests.test_another_card_bots_open_card_is_refused_at_once_asking_for_its_follow_up \
      GateTests.test_a_held_citation_that_gets_no_answer_leaves_nothing_waiting \
      GateTests.test_writes_never_wait_on_an_open_card_and_read_waits_are_capped \
      GateTests.test_a_clients_restore_needs_no_owner_command \
      GateTests.test_an_ask_card_an_older_gate_left_uncertain_is_answered_once_after_the_upgrade \
      GateTests.test_unrelated_outbound_writes_without_a_basis_get_their_own_threads \
      GateTests.test_a_batch_without_a_basis_merges_no_waiting_card \
      GateTests.test_a_press_after_the_cards_proof_window_is_not_delivered \
      GateTests.test_a_late_or_lost_owner_press_on_a_gate_card_is_still_the_answer \
      GateTests.test_gate_owned_ask_end_to_end GateTests.test_intake_pick_basis
' fixture "$stage/fixture" >"$stage/fixture.log" 2>&1 || {
  grep -E '^(FAIL|ERROR|Ran|FAILED|OK)' "$stage/fixture.log" >&2; false; }
systemctl is-active --quiet dori-gate
[[ $(systemctl show -p InvocationID --value dori-gate) == "$invocation" ]]
armed=0
echo "VERIFIED: gateway ready, gatectl OK, outbound mail refused, fixture checks passed. Backup: $base"
