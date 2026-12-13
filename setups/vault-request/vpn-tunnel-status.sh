#!/bin/bash
# A separate executable: no path from this command to keepTick or its config.
set -uo pipefail
case "$#:${1-}" in
  1:--dry-run)
    printf '%s\n' 'mode=observe-only transport=not-started tunnel=not-probed handoff=not-authorized'
    exit 0 ;;
  1:status) ;;
  *) printf '%s\n' 'usage: vpn-tunnel-status.sh status|--dry-run' >&2; exit 2 ;;
esac

# The root-provisioned profile must bind the dedicated identity and host key.
# Client options are defense in depth, not a substitute for a forced endpoint.
if ! state=$(/usr/bin/timeout -k 1 12 /usr/bin/ssh -nT \
    -F /etc/dori-vault/vpn-observe.ssh -o BatchMode=yes \
    -o StrictHostKeyChecking=yes -o ClearAllForwardings=yes \
    -o ForwardAgent=no -o ControlMaster=no -o ControlPath=none \
    -o IdentityAgent=none -o IdentitiesOnly=yes \
    vpn-observe status 2>/dev/null | /usr/bin/head -c 32 | LC_ALL=C /usr/bin/awk '
      NR == 1 { sub(/\r$/, ""); if ($0 == "UP" || $0 == "DOWN") state = $0 }
      END { if (NR == 1 && state != "") print state }
    '); then
  state=UNKNOWN
fi
case "$state" in
  UP) printf 'tunnel=UP\n'; exit 0 ;;
  DOWN) printf 'tunnel=DOWN\n'; exit 1 ;;
  *) printf 'tunnel=UNKNOWN\n'; exit 2 ;;
esac
