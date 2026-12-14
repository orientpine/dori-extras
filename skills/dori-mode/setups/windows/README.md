# Native Windows installation and supervision

This setup adds installation, skill discovery, `dori serve` and Task Scheduler to the native process/session support in the preceding Windows change. It does not install systemd units, Unix shell wrappers, nftables rules or Linux resource scopes.

Herdr panes must use **pwsh 7.3 or newer**, not Windows PowerShell 5.1. Point herdr's shell setting at the installed `pwsh.exe`. Dori checks the actual pane shell and version and refuses unsupported shells with `HERDR_SHELL_UNSUPPORTED`; standard native argument passing preserves empty arguments and embedded quotes.


## Install

From a checkout of the branch you want to install:

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1 -Branch (git branch --show-current)
```

The installer checks every native command's exit code. It installs missing bun, herdr and omo dependencies, clones or updates the selected branch, installs the CLI dependencies, and creates the PowerShell launcher `dori.ps1` under `%USERPROFILE%\.dori\bin` (it needs pwsh 7.3 or newer). A `.cmd` launcher is not used: cmd.exe reads `&`, `|`, `<` and `>` in arguments as commands.

PowerShell runs `dori.ps1` only when the account's script policy allows local scripts. If it is already RemoteSigned or looser, the installer leaves it alone. Otherwise it shows the change (`Set-ExecutionPolicy -ExecutionPolicy RemoteSigned -Scope CurrentUser`) and why, and asks; it changes the policy only on a yes. On a no, or when it cannot ask (`-NonInteractive`), it changes nothing, prints that command, and finishes the install; until the policy allows it, run Dori with `pwsh -NoProfile -ExecutionPolicy Bypass -File "%USERPROFILE%\.dori\bin\dori.ps1" <arguments>`.

The `dori-mode` skill is registered with a directory junction under `%USERPROFILE%\.agents\skills`, so agents discover it outside the checkout. An existing `dori-mode` directory or working link is kept. If your agent uses another skill search directory, set `SKILLS_DIR` to that configured directory before installing:

```powershell
$env:SKILLS_DIR = Join-Path $env:USERPROFILE "my-agent\skills"
powershell -ExecutionPolicy Bypass -File .\install.ps1 -Branch (git branch --show-current)
```

`-Repo`, `-Branch` and `-DoriHome` select the repository, branch and installation root. Existing configuration is preserved. The launcher supplies its installation's `config.json`, `dori.env` and `state` only when `DORI_CONFIG`, `DORI_ENV_FILE` and `DORI_STATE_DIR`, respectively, are unset. Explicit instance overrides keep working:

```powershell
$env:DORI_CONFIG = "C:\dori-instances\work\config.json"
$env:DORI_ENV_FILE = "C:\dori-instances\work\dori.env"
$env:DORI_STATE_DIR = "C:\dori-instances\work\state"
dori lead
```

Configure the bot token and channel in the selected environment file, open the lead in herdr, and set `leadPane` in the selected configuration to its pane ID.

## Keep the loops running

```powershell
dori serve
dori serve --only watch --only dead-panes --log C:\dori-logs\serve.log
```

The log directory is prepared and checked before a child starts. Each loop's output is tagged, and a loop that exits is restarted with bounded backoff. Each loop starts with the environment of the instance `serve` selected. The host guard is not among the loops on Windows: its sampler reads load, memory and disk with Unix tools.

A Dori with its own KakaoTalk account gets one more loop, `kakao`: the KakaoTalk watcher (`setups/discord-aoe/kakao-watch.ts`, what `dori-kakao-watch.service` runs on Linux). It is there only when `DORI_KAKAO_SELF_ID` is set in the instance's `dori.env`; restart `serve` (or its task) after setting it. Install agent-messenger with `npm install -g agent-messenger` and sign the account in first ([KakaoTalk](../discord-aoe/README.md#kakaotalk)). Each KakaoTalk call runs through `kakao-watch.ts --bounded`, which holds `kakao.lock` beside the agent-messenger login (`AGENT_MESSENGER_CONFIG_DIR`, default `%USERPROFILE%\.config\agent-messenger`; opened sharing nothing in place of Unix `flock`, and inherited by the call's processes), waits 120 s for it at most (then `KAKAO_LOCK_BUSY`; a lock that stays busy raises `KAKAO_LOCK_STUCK` in the lead's inbox) and ends the call's whole process tree at its limit (`taskkill /T /F`) ([KakaoTalk](../discord-aoe/README.md#kakaotalk), Native Windows); the attestation socket, a Linux abstract socket, stays off (`KAKAO_PROOF_OFF win32`).

For logon startup:

```powershell
dori serve --install-task
```

This registers the limited-privilege task `Dori serve` with a logon trigger for the current user only (no elevation needed), `ExecutionTimeLimit=PT0S` (no execution timeout), and battery power allowed both to start it and to keep it running. The task's PowerShell runs with a hidden window, so no console stays open after logon. Its generated entry point preserves the selected configuration, environment-file and state paths. Registering it again updates that task to the currently selected instance.

Lane checkpoints (`dori checkpoint`) are refused on native Windows for now: the journal's durability flushes need handles Windows cannot flush, so the step is refused before anything is written. The cost-record lock that closing a lane takes works natively.

Hooks in `config.json` that name `dori` (for example `threadReply`) run this CLI with Bun directly on Windows, since Bun cannot start `dori.ps1`. `dori serve --install-task` refuses `--only` and `--log`: the task always runs every loop with the default log.

## Manual Windows validation

There are no automatic push or PR checks. From this repository, run the workflow by hand:

```sh
gh workflow run windows.yml -R orientpine/omo-dori-mode-experimental --ref <branch>
```

The suite executes native PowerShell quoting, process/session discovery, legacy frozen-pane handling, installer and launcher behavior, real agent skill discovery from outside the checkout, and registered Task Scheduler settings. POSIX fixtures remain in the full Linux suite.
