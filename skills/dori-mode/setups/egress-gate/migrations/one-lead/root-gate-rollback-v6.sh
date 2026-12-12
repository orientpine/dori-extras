#!/bin/bash
# Undo root-gate-apply-v6.sh: put back the exact gate.py and config.json it replaced, restart the gate only.
set -euo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
umask 077
base=/var/backups/dori-gate-unlimit-v6
case "${1:---dry-run}" in
  --dry-run) echo 'ROLLBACK: restore gate.py and the exact prior config from the v6 backup; restart the gate only.'; exit 0;;
  --rollback|--locked) ;;
  *) exit 2;;
esac
[[ $EUID == 0 && $# == 1 ]]
cd /
if [[ $1 != --locked ]]; then
  exec 9>/run/dori-gate-unlimit.lock
  flock -n 9
fi
[[ -f $base/ready && ! -e $base/restored ]] || { echo 'ROLLBACK REFUSED: no unrestored v6 backup.' >&2; exit 1; }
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
echo 'RESTORED: original gate code and configuration; private backup retained.'
