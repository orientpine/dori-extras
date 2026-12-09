#!/bin/bash
# Run by the dvc-bot user unit (Restart=on-failure, started by start.sh). Secrets are loaded here so they
# never sit on a command line or in the unit's properties.
set -eu
A=$(cd "$(dirname "$0")" && pwd)
while IFS== read -r k v; do case $k in [A-Z]*) [ -n "${!k:-}" ] || export "$k=$v";; esac; done < "$A/dvc.env"  # this install's hosts and paths
set -a; . "$DVC_BOT_ENV"; set +a
if [ "${VC_PHONE:-0}" = 1 ]; then VC_PHONE_TOKEN=$(cat "$DVC_STREAM_TOKEN_FILE"); export VC_PHONE_TOKEN; fi
cd "$A"
exec "${VC_NODE:-node}" bot.mjs
