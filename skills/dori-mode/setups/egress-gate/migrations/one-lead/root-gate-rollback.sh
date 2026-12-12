#!/bin/bash
set -euo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
umask 077
base=/var/backups/dori-gate-picks
case "${1:---dry-run}" in
  --dry-run) echo 'ROLLBACK: restore gate.py and exact prior config (including pick_clients); restart gate only; no firewall change.'; exit 0;;
  --rollback|--locked) ;;
  *) exit 2;;
esac
[[ $EUID == 0 && $# == 1 ]]
cd /
if [[ $1 != --locked ]]; then
  exec 9>/run/dori-gate-picks.lock
  flock -n 9
fi
[[ -f $base/ready && ! -e $base/restored ]]
# A later independent change is not ours to undo.
for file in /opt/dori-gate/gate.py /etc/dori-gate/config.json; do
  cmp -s "$file" "$base$file" || cmp -s "$file" "$base/new/${file##*/}" || {
    echo 'ROLLBACK REFUSED: unexpected installed bytes; private backup retained.' >&2; exit 1; }
done
for file in /opt/dori-gate/gate.py /etc/dori-gate/config.json; do
  tmp=$(mktemp "${file%/*}/.gate-restore.XXXXXXXX")
  cp --preserve=all "$base$file" "$tmp"
  mv -Tf "$tmp" "$file"
done
systemctl restart dori-gate
systemctl is-active --quiet dori-gate
touch "$base/restored"
echo 'RESTORED: original code and configuration; private backup retained.'
