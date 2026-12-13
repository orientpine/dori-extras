# Fixed endpoint, installed by the Windows administrator for a dedicated key.
# Never interpret the request as PowerShell. No raw log lines leave the PC.
$ErrorActionPreference = 'Stop'
if ($env:SSH_ORIGINAL_COMMAND -cne 'status') { exit 2 }
try {
    $path = Join-Path $env:USERPROFILE 'AppData\LocalLow\SecuwaySSLU21\log\sslvpn.log'
    $last = Select-String -LiteralPath $path -Pattern 'Initialization Sequence Completed|SIGTERM' |
        Select-Object -Last 1
    if (-not $last) { throw 'unknown' }
    $running = @(Get-Process | Where-Object { $_.ProcessName -eq 'SecuwaySSL' }).Count
    if ($last.Line -match 'Initialization Sequence Completed' -and $last.Line -notmatch 'SIGTERM' -and $running -gt 0) {
        'UP'
    } else {
        'DOWN'
    }
} catch { 'UNKNOWN' }
