#!/bin/sh
# Keeps the node tunnel's ssh (its arguments are this script's) running for dori-gate-node-tunnel.service. A tunnel that
# drops comes back after 5 s, as before. One that keeps ending within a minute (the node refuses the key, the node is
# off) was tried every 5 s, 17,280 logins a day: after 5 such ends the wait doubles, up to 5 min, and says so once. It
# never stops trying (the unit's ConnectTimeout keeps a try at a silent node well under that minute), so a repaired key or node is found within 5 min; restart the unit to try at once.
# systemd's RestartSteps is not used: its counter is not reset by a tunnel that ran well for days.
SSH=${NODE_TUNNEL_SSH:-/usr/bin/ssh}
short=0
trap 'kill "$child" 2>/dev/null; wait "$child" 2>/dev/null; exit 0' TERM INT
while :; do
  start=$(date +%s)
  "$SSH" "$@" &
  child=$!
  wait "$child"
  rc=$?
  if [ $(($(date +%s) - start)) -ge 60 ]; then short=0; else short=$((short + 1)); fi
  delay=5
  if [ "$short" -gt 5 ]; then
    [ "$short" -eq 6 ] && echo "GATE_NODE_TUNNEL_SLOW the tunnel to the node ended $short times in a row (ssh exit $rc), so Google does not work through this gate. Check that the node is on and still accepts this gate's key (/var/lib/dori-gate/node-tunnel-key). It is tried again by itself, at least every 5 minutes; restart dori-gate-node-tunnel to try at once." >&2
    n=6
    while [ "$n" -le "$short" ] && [ "$delay" -lt 300 ]; do delay=$((delay * 2)); n=$((n + 1)); done
    [ "$delay" -gt 300 ] && delay=300
  fi
  sleep "$delay" &
  child=$!
  wait "$child"
done
