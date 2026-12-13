# Dori wake checker (Linux systemd user timer)

Install the two units in the **checker account**, not in the lead account.
Both checkouts must have `dori wake-check`. The timer needs the checker user
manager to stay running; the target user manager and any required terminal
runtime must also be available. Use lingering if the units must work while
logged out, according to your host's policy.

1. Have an administrator provide a fixed executable such as
   `/usr/local/bin/dori-lead-wake`, not writable by the checker. Example
   for a target account with the default Dori checkout:

   ```sh
   #!/bin/sh
   set -eu
   [ "$#" -eq 1 ] && [ "$1" = wake-check ] || exit 2
   export PATH="$HOME/.bun/bin:$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin"
   export XDG_RUNTIME_DIR="/run/user/$(id -u)"
   export DBUS_SESSION_BUS_ADDRESS="unix:path=$XDG_RUNTIME_DIR/bus"
   export DORI_CONFIG="$HOME/.dori/config.json"
   exec "$HOME/.bun/bin/bun" "$HOME/.dori/extras/skills/dori-mode/scripts/src/cli.ts" wake-check
   ```

   Adjust paths and, for a named Dori instance, set its `DORI_CONFIG`,
   `DORI_ENV_FILE` and `DORI_STATE_DIR` in the target wrapper. Grant only
   the exact invocation, for example with `visudo`:
   `checker ALL=(lead) NOPASSWD: /usr/local/bin/dori-lead-wake wake-check`.
   Do not grant a shell, Bun, or unrestricted `dori` access via sudo.
2. As the checker, copy the two units and edit the service's `ExecStart`:

   ```sh
   mkdir -p ~/.config/systemd/user
   cp dori-wake-check.{service,timer} ~/.config/systemd/user/
   # In the copied service, set the checker checkout, target account and wrapper.
   systemctl --user daemon-reload
   systemctl --user enable --now dori-wake-check.timer
   ```

3. Inspect `journalctl --user -u dori-wake-check.service`. If a separate
   caller posts an alert, match only the line beginning `WAKE_GAVE_UP `.
   Disable with `systemctl --user disable --now dori-wake-check.timer`.
   For a same-account timer, omit `--account` and `--via` from `ExecStart`.

See [the command reference](../../references/scripts.md#dori-wake-check) for
the recovery window and output.
